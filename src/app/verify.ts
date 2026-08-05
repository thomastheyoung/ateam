import {
  CHECK_SPECS,
  type CheckId,
  type CheckOutcome,
  type Measurement,
  type RunInvalidity,
  type VerifyDeps,
  type VerifyReport,
} from './verify-types.ts'
import { runVerifyIndependent, type VerifyIndependentResult } from './verify-independent.ts'
import {
  admitStatsInput,
  type AdmittedStats,
  type StatsInputResult,
  type StatsPayload,
} from './verify-stats-input.ts'

/**
 * `runVerify`: the ten reconciliation checks, and the harness that runs all
 * of them over one independent pass and one (or two) admitted `corpus stats
 * --json` snapshots.
 *
 * Read `docs/specs/m0-corpus-seed-fingerprint.md:333-354` (the check table)
 * and `:413-453` (success criteria) before touching this file — everything
 * below is a transcription of one row of that table, or of the plumbing that
 * feeds all ten rows the same two inputs. This module is the ONLY W3a
 * deliverable; `verify-types.ts`, `verify-independent.ts`, and
 * `verify-stats-input.ts` are Wave 2's, already reviewed and closed
 * (`ateam-cim.17/18/19`), and this file composes them rather than
 * reimplementing anything they already do.
 *
 * FAIL-COMPLETE, NOT FAIL-FAST. The spec's own framing is that the PATTERN of
 * which checks failed is the diagnosis — "a wrong depth rule fails 1, 2 and 3
 * together" (bd issue ateam-cim.20). A harness that stopped at the first
 * failing check would destroy exactly the signal it exists to produce. So
 * every one of the ten `CHECK_FNS` always runs, and no check's outcome is
 * allowed to change another's — the only thing that gets to short-circuit
 * *interpretation* (not execution) is run-level `invalidity`, which is
 * reported separately and is expected to be read by a human BEFORE the
 * per-check table, never folded into it.
 *
 * NEVER THROW FOR A CHECK FAILURE. A `CheckOutcome` of `'fail'` or
 * `'indeterminate'` is how this module reports "the corpus disagrees" or "I
 * could not tell" — both are ordinary, expected outputs of a harness whose
 * entire job is to go looking for exactly that. `FatalError` (via
 * `invariant`, imported nowhere in this file because nothing here needs it)
 * remains reserved for genuine I/O problems the way it is everywhere else in
 * this codebase (`domain/errors.ts`'s two-zone policy) — this module raises
 * none itself, and does not catch or suppress one raised by its dependencies
 * (`deps.listDir` etc. propagate uncaught, same as `runVerifyIndependent`'s
 * own contract).
 */

// ---------------------------------------------------------------------------
// CheckFn — the registry's function shape
// ---------------------------------------------------------------------------

/**
 * The shared context every check reads from. Built ONCE per `runVerify` call
 * and threaded to all ten checks — `independent` in particular is expensive
 * (a full corpus walk and parse), and running it once and sharing the result
 * is what "share it across every check that needs it" (task instructions)
 * means in code, not merely in intent.
 *
 * `statsB` is `AdmittedStats | undefined` independently of whether
 * `deps.statsJsonB` was supplied — see `admitSecondSnapshot` below for why a
 * present-but-unparseable second snapshot collapses to the same `undefined`
 * a genuinely absent one does, from every check's point of view except
 * `double-scan-identity` itself, which reports the distinction.
 */
interface CheckContext {
  readonly independent: VerifyIndependentResult
  readonly stats: AdmittedStats
  readonly statsB: AdmittedStats | undefined
  /**
   * The raw stage-2 admission result for the SECOND snapshot, kept alongside
   * the narrowed `statsB` so `double-scan-identity` can distinguish "no
   * second snapshot was given" from "a second snapshot was given but failed
   * admission" in its `indeterminate`/`fail` message. Every other check only
   * ever reads `statsB`.
   */
  readonly statsBInput: StatsInputResult | undefined
  /**
   * The independently-counted depth-1 FILE count — see `countDepth1Files`'s
   * doc comment. Only `schema-rejection-rate` (check 7) reads this; every
   * other check reads `independent` or `stats` directly.
   */
  readonly depth1FileCount: number
}

type CheckFn = (ctx: CheckContext) => CheckOutcome

// ---------------------------------------------------------------------------
// Small measurement/outcome builders, shared across checks
// ---------------------------------------------------------------------------

function passExact(observed: number, reference: number): CheckOutcome {
  return { status: 'pass', measurement: { kind: 'exact', observed, reference } }
}

function failExact(
  observed: number,
  reference: number,
  diagnosis: string,
  likelyCause: string,
): CheckOutcome {
  return {
    status: 'fail',
    measurement: { kind: 'exact', observed, reference },
    diagnosis,
    likelyCause,
  }
}

function checkExact(
  observed: number,
  reference: number,
  diagnosis: string,
  likelyCause: string,
): CheckOutcome {
  return observed === reference
    ? passExact(observed, reference)
    : failExact(observed, reference, diagnosis, likelyCause)
}

function indeterminate(reason: string, missing: string): CheckOutcome {
  return { status: 'indeterminate', reason, missing }
}

// ---------------------------------------------------------------------------
// Check 1a — find-agreement-files (independent, RACE tolerance)
// ---------------------------------------------------------------------------

/**
 * `filesSeen` (independent walk) vs `filesSeen` (stats), within ±1%.
 *
 * A RACE tolerance, not a correctness one — `CheckId`'s own doc comment on
 * this split is explicit that the corpus is live, so a session file can be
 * written between the moment `corpus stats` ran and the moment `corpus
 * verify`'s independent pass walked the same tree. ±1% absorbs that drift
 * without masking a real miscount; it is not "close enough" in the sense of
 * imprecise measurement, both sides count exactly, they just may count a
 * corpus that changed underneath them.
 */
function checkFindAgreementFiles(ctx: CheckContext): CheckOutcome {
  const observed = ctx.independent.filesSeen
  const reference = ctx.stats.filesSeen
  const toleranceFraction = 0.01
  const diff = Math.abs(observed - reference)
  const allowed = reference * toleranceFraction
  const measurement: Measurement = { kind: 'relative', observed, reference, toleranceFraction }

  if (diff <= allowed) {
    return { status: 'pass', measurement }
  }
  return {
    status: 'fail',
    measurement,
    diagnosis: `independent walk saw ${String(observed)} files, stats reported ${String(reference)} (diff ${String(diff)}, allowed ${allowed.toFixed(2)})`,
    likelyCause: 'missed files, or a wrong glob/walk depth (spec:341)',
  }
}

// ---------------------------------------------------------------------------
// Check 1b — find-agreement-sessions (self-assert, EXACT)
// ---------------------------------------------------------------------------

/**
 * `sessions === filesParsed`, EXACT, no tolerance.
 *
 * This is a `self-assert`, not an `independent` check (see `CHECK_SPECS`):
 * both numbers come from `corpus stats --json`, so this does not control for
 * a shared production bug. What it DOES catch is a broken invariant WITHIN
 * production's own data: `sessions.file_id` is UNIQUE and `markFileParsed`
 * shares the transaction that inserts a session row (per the bd issue
 * description), so a parsed file that failed to produce exactly one session
 * row — or produced more than one — means that invariant broke, and no race
 * with a live corpus can explain it away the way check 1a's tolerance does.
 */
function checkFindAgreementSessions(ctx: CheckContext): CheckOutcome {
  return checkExact(
    ctx.stats.sessions,
    ctx.stats.filesParsed,
    `sessions (${String(ctx.stats.sessions)}) !== filesParsed (${String(ctx.stats.filesParsed)})`,
    'a parsed file did not produce exactly one session row — the file_id UNIQUE / markFileParsed transaction invariant broke',
  )
}

// ---------------------------------------------------------------------------
// Check 1c — find-agreement-projects (independent, EXACT)
// ---------------------------------------------------------------------------

/**
 * `projects` (independent) vs `projects` (stats), EXACT — no tolerance,
 * unlike check 1a. `CheckId`'s doc comment argues this precisely: a session
 * file can be written mid-race, but a project DIRECTORY does not spring into
 * existence at any rate a ±1% files tolerance would need to absorb, and
 * ±1% of a corpus with ~40 projects is ±0.4 — a tolerance whose strictness
 * varies with corpus size is a coincidence, not a real allowance.
 */
function checkFindAgreementProjects(ctx: CheckContext): CheckOutcome {
  return checkExact(
    ctx.independent.projects,
    ctx.stats.projects,
    `independent walk saw ${String(ctx.independent.projects)} project directories, stats reported ${String(ctx.stats.projects)}`,
    'missed or extra project directories — a directory containing a .jsonl file was not counted, or one with zero .jsonl files was',
  )
}

// ---------------------------------------------------------------------------
// Check 2 — human-rate-band (independent)
// ---------------------------------------------------------------------------

const HUMAN_RATE_BAND_LO = 0.02
const HUMAN_RATE_BAND_HI = 0.08

/**
 * `depth1HumanPromptUuids.size / depth1UserRecords`, computed ENTIRELY from
 * verify's own numbers — never read from `corpus stats --json`'s
 * `humanPromptRateDepth1` — and checked against the pre-committed [2%, 8%]
 * band (spec:342).
 *
 * The denominator is ALWAYS depth-1, by construction: `depth1UserRecords`
 * only ever counts depth-1 user records (see `verify-independent.ts`'s own
 * depth-guard comment), so there is no way for this check to accidentally
 * compute the all-depth rate the spec's "1.15% of all-depth" warning
 * (spec:352) describes.
 *
 * `depth1UserRecords === 0` returns `indeterminate`, never a division by
 * zero and never a `0` that a reader could mistake for "confirmed zero human
 * prompts" — `0/0` is `NaN` in JS, which would otherwise silently fail the
 * band check with a diagnosis that names no real number.
 */
function checkHumanRateBand(ctx: CheckContext): CheckOutcome {
  const { depth1UserRecords, depth1HumanPromptUuids } = ctx.independent
  if (depth1UserRecords === 0) {
    return indeterminate(
      'no depth-1 user records were observed by the independent pass; a rate has no denominator',
      'depth1UserRecords',
    )
  }

  const value = depth1HumanPromptUuids.size / depth1UserRecords
  const measurement: Measurement = {
    kind: 'band',
    value,
    lo: HUMAN_RATE_BAND_LO,
    hi: HUMAN_RATE_BAND_HI,
  }

  if (value >= HUMAN_RATE_BAND_LO && value <= HUMAN_RATE_BAND_HI) {
    return { status: 'pass', measurement }
  }
  return {
    status: 'fail',
    measurement,
    diagnosis: `independently-computed human rate ${(value * 100).toFixed(2)}% is outside [${String(HUMAN_RATE_BAND_LO * 100)}%, ${String(HUMAN_RATE_BAND_HI * 100)}%]`,
    likelyCause:
      value > HUMAN_RATE_BAND_HI
        ? 'the filter is over-matching — likely filtering on type==="user" alone (the 27x overcount, spec:342)'
        : 'the filter is under-matching, or the denominator includes non-depth-1 records',
  }
}

// ---------------------------------------------------------------------------
// Check 3 — independent-filter (independent, the partition)
// ---------------------------------------------------------------------------

/**
 * `depth1HumanPromptUuids.size` (independent) vs `humanPrompts` (stats).
 *
 * THE PARTITION NOTE, read this before changing anything below. A bare count
 * comparison passes on offsetting errors — one record spuriously included,
 * another wrongly excluded, net count unchanged — which is precisely the
 * silent-agreement case this check exists to catch (spec:343,
 * `SetDifferenceMeasurement`'s own doc comment). But verify only receives
 * `corpus stats --json`'s AGGREGATE `humanPrompts`, never production's uuid
 * list — the piped JSON does not carry it, and pulling it would mean a new
 * call into the store's query layer, exactly what spec:337 forbids. So a true
 * set difference is NOT computable from this module's inputs alone.
 *
 * What this check does instead, and says plainly: on a count disagreement, it
 * reports a `setDifference` measurement carrying verify's OWN uuids (all of
 * them, as `onlyInIndependent`, since "only in independent" is the only side
 * of the difference this module can actually enumerate) with both counts, and
 * a `diagnosis` stating the limitation outright — never dresses a count
 * comparison up as a set comparison. See this task's beads follow-up (filed
 * below `runVerify`'s doc comment) for the fix: an optional depth-1
 * human-prompt uuid digest on `corpus stats --json` would let this become a
 * genuine set diff.
 */
function checkIndependentFilter(ctx: CheckContext): CheckOutcome {
  const countA = ctx.independent.depth1HumanPromptUuids.size
  const countB = ctx.stats.humanPrompts

  if (countA === countB) {
    return passExact(countA, countB)
  }

  // NOT a `setDifference`, deliberately, and this is the second time the
  // honest shape here has been non-obvious.
  //
  // `setDifference` carries `missingFromB` (which records A has and B lacks)
  // beside `missingFromBCount`. Verify has no per-uuid list from production —
  // only the aggregate `humanPrompts` — so there is nothing to put in those
  // arrays. An earlier version filled `missingFromB` with verify's ENTIRE
  // uuid set and set `missingFromBCount` to `countA - countB`, two unrelated
  // quantities, and the renderer faithfully printed the result: "missingFromB
  // 0" above a list of two uuids, "missingFromA 3: [(none)]", and "(+3 more,
  // elided)" when nothing had been elided. Three contradictory claims in one
  // line, in the evidence artifact for the check spec:343 cares most about.
  //
  // The defect was not arithmetic. It was claiming a measurement shape whose
  // contract we cannot satisfy, then inventing values to fill it. A count
  // disagreement with no per-record attribution IS an `exact` measurement —
  // two numbers that must match and did not — and the diagnosis below is
  // where the missing attribution gets explained. `setDifference` stays
  // reserved for when `ateam-cim.30`'s uuid digest exists and this can be a
  // real diff; until then, using it would make the harness's own output the
  // first thing in M0 that cannot be trusted.
  return {
    status: 'fail',
    measurement: { kind: 'exact', observed: countA, reference: countB },
    diagnosis:
      `independent filter found ${String(countA)} depth-1 human-prompt uuids, stats reported ${String(countB)} humanPrompts. ` +
      `this is a COUNT comparison, not a set difference: production sends only the aggregate over the ` +
      `corpus-stats pipe, so the disagreement cannot be attributed to specific records, and offsetting ` +
      `errors (one missed plus one spurious) would cancel and pass. See ateam-cim.30 for the depth-1 ` +
      `human-prompt uuid digest that would make this a real diff.`,
    likelyCause:
      'a Zod .default() silently rewriting a field, or a schema rejection reclassifying a human prompt as malformed before the filter saw it (spec:343)',
  }
}

// ---------------------------------------------------------------------------
// Check 4 — token-sums (independent, integer-exact, four fields separately)
// ---------------------------------------------------------------------------

/**
 * Independent four-way token sums vs the sum over stats `byModel[].usage`,
 * INTEGER-EXACT, each of the four fields compared SEPARATELY (spec:344) —
 * never collapsed into one "total tokens" figure, so a check that disagrees
 * on `cacheRead` alone (the field most likely to be wrong, per
 * `domain/tokens.ts`'s 350x-observed-ratio comment) is reported as
 * disagreeing on `cacheRead`, not as a generic mismatch.
 */
function checkTokenSums(ctx: CheckContext): CheckOutcome {
  const observed = ctx.independent.tokenSums
  const reference = ctx.stats.byModel.reduce(
    (acc, m) => ({
      input: acc.input + m.usage.input,
      output: acc.output + m.usage.output,
      cacheCreation: acc.cacheCreation + m.usage.cacheCreation,
      cacheRead: acc.cacheRead + m.usage.cacheRead,
    }),
    { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
  )

  const fields: readonly (keyof typeof observed)[] = [
    'input',
    'output',
    'cacheCreation',
    'cacheRead',
  ]
  const disagreements = fields.filter((field) => observed[field] !== reference[field])

  // The four-way sum has no natural single `Measurement` shape (it is four
  // exact comparisons, not one), so `input` — the field spec:346's
  // cache-read-ratio check treats as the "cheap" denominator — stands in as
  // the measurement's headline pair while `diagnosis`/fields carry the real,
  // per-field detail. This mirrors `token-sums`'s own doc comment in
  // `verify-types.ts`: the failure this check reports is which field(s)
  // disagreed, not a single aggregate number.
  const measurement: Measurement = {
    kind: 'exact',
    observed: observed.input + observed.output + observed.cacheCreation + observed.cacheRead,
    reference: reference.input + reference.output + reference.cacheCreation + reference.cacheRead,
  }

  if (disagreements.length === 0) {
    return { status: 'pass', measurement }
  }

  const detail = disagreements
    .map(
      (field) =>
        `${field}: independent=${String(observed[field])}, stats=${String(reference[field])}`,
    )
    .join('; ')
  return {
    status: 'fail',
    measurement,
    diagnosis: `field(s) disagreed: ${detail}`,
    likelyCause: 'missed files, double-counting on rescan, or a dropped column (spec:344)',
  }
}

// ---------------------------------------------------------------------------
// Check 5 — branch-liveness (self-assert)
// ---------------------------------------------------------------------------

/**
 * Three conjuncts, all self-asserted against `corpus stats --json`'s
 * `branchStats`:
 *
 *   1. `abandonedPrompts > 0` — a degenerate tree walk reads exactly 0 across
 *      any real corpus of size (spec:345: "rewinds demonstrably exist in
 *      three weeks of heavy use").
 *   2. `sessionsWithBranches > 0` — the companion signal; an abandoned-prompt
 *      count with no branching sessions behind it would itself be suspicious,
 *      though the spec table names only the first conjunct explicitly.
 *   3. `finalPathPrompts + abandonedPrompts === totalUserRecords`, EXACT —
 *      the partition identity: every user record is on the final path or was
 *      abandoned, with no third bucket and no double-counting.
 *
 * All three must hold for `pass`; a failure names which one(s) did not.
 */
function checkBranchLiveness(ctx: CheckContext): CheckOutcome {
  const { branchStats, totalUserRecords } = ctx.stats
  const { abandonedPrompts, sessionsWithBranches, finalPathPrompts } = branchStats
  const partitionSum = finalPathPrompts + abandonedPrompts

  const measurement: Measurement = {
    kind: 'threshold',
    value: abandonedPrompts,
    bound: 0,
    comparator: '>',
  }

  const failures: string[] = []
  if (!(abandonedPrompts > 0)) {
    failures.push(`abandonedPrompts (${String(abandonedPrompts)}) is not > 0`)
  }
  if (!(sessionsWithBranches > 0)) {
    failures.push(`sessionsWithBranches (${String(sessionsWithBranches)}) is not > 0`)
  }
  if (partitionSum !== totalUserRecords) {
    failures.push(
      `finalPathPrompts + abandonedPrompts (${String(partitionSum)}) !== totalUserRecords (${String(totalUserRecords)})`,
    )
  }

  if (failures.length === 0) {
    return { status: 'pass', measurement }
  }
  return {
    status: 'fail',
    measurement,
    diagnosis: failures.join('; '),
    likelyCause:
      'a degenerate tree walk treating files as flat lists (zero/near-zero abandonedPrompts), or a broken partition — a prompt counted twice or in neither bucket (spec:345)',
  }
}

// ---------------------------------------------------------------------------
// Check 6 — cache-read-ratio (reported, never gated)
// ---------------------------------------------------------------------------

/**
 * `cacheRead : input`, computed from stats' `byModel[].usage` sums.
 *
 * `kind: 'reported'` — NOT gated, per `CHECK_SPECS`'s own labelling and
 * spec:346's framing ("no tolerance and no reference value to compute
 * independently, so there is nothing to fail against except a single number
 * already in `corpus stats --json`"). This check's outcome is therefore
 * ALWAYS `pass`, carrying the computed ratio as its measurement — there is no
 * threshold for it to fail, by design, not by omission. A human reads the
 * ratio off the report and judges it against the corpus-wide expectation
 * (`domain/tokens.ts`: "cache reads exceed raw input by roughly 350x");
 * automating that judgment into a pass/fail here would manufacture a
 * threshold the spec never gave this check.
 */
function checkCacheReadRatio(ctx: CheckContext): CheckOutcome {
  const totals = ctx.stats.byModel.reduce(
    (acc, m) => ({
      input: acc.input + m.usage.input,
      cacheRead: acc.cacheRead + m.usage.cacheRead,
    }),
    { input: 0, cacheRead: 0 },
  )
  const measurement: Measurement = {
    kind: 'threshold',
    value: totals.cacheRead,
    bound: totals.input,
    comparator: '>',
  }
  return { status: 'pass', measurement }
}

// ---------------------------------------------------------------------------
// Check 7 — schema-rejection-rate (mixed: independent denominator, stats numerator)
// ---------------------------------------------------------------------------

const SCHEMA_REJECTION_RATE_BOUND = 0.001

/**
 * numerator = `stats.anomalyCounts['schema-mismatch']`, denominator =
 * INDEPENDENT `jsonParsedLines`. Must be `< 0.001` (spec:347's "< 0.1%").
 *
 * THE `--full` GUARD, AND WHY IT IS BEING REPLACED. The numerator's
 * population depends on how deep production parsed — a default scan evaluates
 * the schema against depth-1 files only, `--full` against every depth — while
 * `jsonParsedLines` is all-depth regardless. So the two sides silently cover
 * different populations depending on how the ORIGINAL scan was invoked, and
 * the piped stats JSON carried no signal to tell them apart.
 *
 * The signal used below infers `--full` from a SIDE EFFECT: `stats.filesParsed
 * > depth1FileCount`, where `depth1FileCount` is verify's own shallow walk
 * (see `countDepth1Files`). It is wrong in both directions, which is why
 * ateam-cim.32/.36 exist and why wave 2 replaces it:
 *
 *   - It ABSTAINS FOREVER after one `--full` scan. `stats.filesParsed` is a
 *     LIFETIME count (`files.parsed` is never reset — store/db.ts's
 *     `markFileParsed` says so deliberately), so once a `--full` run has set
 *     the flag on nested files, every later default-mode scan still reports
 *     the inflated number. spec:266 MANDATES a `--full` scan for M0's report,
 *     so this is the common case, not the corner.
 *   - It fires on DELETED FILES too. `depth1FileCount` is a count of what is
 *     on disk NOW; deleting depth-1 files makes a lifetime `filesParsed`
 *     exceed it with no `--full` scan anywhere in the store's history.
 *   - It stays SILENT when a default scan has nested files present, leaving
 *     an all-depth denominator under a depth-1 numerator — a rate biased LOW,
 *     the direction that HIDES a real rejection problem (spec:347).
 *
 * The replacement asks a question the store can actually answer: not "which
 * mode was the last scan?" (a store's contents are the union of every run's
 * mode) but "has anything below depth 1 EVER been parsed into this store?" —
 * `stats.filesParsed - stats.filesParsedDepth1`, both lifetime counts, paired
 * with `independent.depth1JsonParsedLines` when that difference is zero. Both
 * fields exist as of this commit; the wiring is wave 2's.
 *
 * Until then this check keeps the old guard and its `indeterminate` verdict:
 * "cannot check" is still the honest answer when the denominator's population
 * cannot be vouched for, and a wrong number dressed as a right one would be
 * worse than an abstention.
 */
function checkSchemaRejectionRate(ctx: CheckContext): CheckOutcome {
  if (ctx.stats.filesParsed > ctx.depth1FileCount) {
    return indeterminate(
      `stats.filesParsed (${String(ctx.stats.filesParsed)}) exceeds the independently-counted depth-1 file count ` +
        `(${String(ctx.depth1FileCount)}) — the store was likely loaded with --full, so production's schema-mismatch ` +
        `count spans depths verify's depth-1-scoped denominator does not cover`,
      "a depth-1-scoped jsonParsedLines denominator comparable to the numerator's population",
    )
  }

  const numerator = ctx.stats.anomalyCounts['schema-mismatch']
  const denominator = ctx.independent.jsonParsedLines
  if (denominator === 0) {
    return indeterminate(
      'the independent pass parsed zero JSON lines; a rejection rate has no denominator',
      'jsonParsedLines',
    )
  }

  const rate = numerator / denominator
  const measurement: Measurement = {
    kind: 'threshold',
    value: rate,
    bound: SCHEMA_REJECTION_RATE_BOUND,
    comparator: '<',
  }

  if (rate < SCHEMA_REJECTION_RATE_BOUND) {
    return { status: 'pass', measurement }
  }
  return {
    status: 'fail',
    measurement,
    diagnosis: `schema-rejection rate ${(rate * 100).toFixed(4)}% (${String(numerator)}/${String(denominator)}) is not < ${String(SCHEMA_REJECTION_RATE_BOUND * 100)}%`,
    likelyCause:
      'good records vanishing into the malformed bin — the 27x error in reverse (spec:347, spec:350)',
  }
}

// ---------------------------------------------------------------------------
// Check 8 — double-scan-identity (self-assert, requires two snapshots)
// ---------------------------------------------------------------------------

/**
 * Requires BOTH `deps.statsJson` and `deps.statsJsonB` to be present and
 * admitted. Fences FIRST on `B.lastScanRunId > A.lastScanRunId`, strictly
 * increasing — per `CorpusStats.lastScanRunId`'s own doc comment
 * (`store/types.ts`), two dumps of ONE unchanged database trivially agree and
 * prove nothing about idempotency; the fence is what proves a rescan actually
 * happened in between. Only once the fence holds does this check compare the
 * two payloads' non-fence fields for row-count identity.
 *
 * `indeterminate` when `statsB` is absent (no second snapshot was piped in at
 * all) or failed admission on its own. `fail` — a genuine RunInvalidity, not
 * merely this check failing — when both snapshots share a `lastScanRunId`:
 * see `runVerify`'s invalidity computation for why that case additionally
 * populates `report.invalidity` rather than staying a per-check concern.
 */
function checkDoubleScanIdentity(ctx: CheckContext): CheckOutcome {
  if (ctx.statsB === undefined) {
    if (ctx.statsBInput !== undefined && !ctx.statsBInput.ok) {
      return indeterminate(
        `a second snapshot was supplied but failed admission (${ctx.statsBInput.kind})`,
        'a second corpus stats --json snapshot admitted the same way the first one was',
      )
    }
    return indeterminate(
      'double-scan-identity requires two corpus stats --json snapshots; only one was supplied',
      'a second corpus stats --json snapshot, from a later scan run',
    )
  }

  const a = ctx.stats
  const b = ctx.statsB

  if (!(
    b.lastScanRunId !== null &&
    a.lastScanRunId !== null &&
    b.lastScanRunId > a.lastScanRunId
  )) {
    // Fenced as a RunInvalidity by `runVerify` (see `computeInvalidity`), so
    // this check reports the same fact in `CheckOutcome` form for the
    // per-check table, rather than silently going quiet while the run-level
    // finding carries the whole story.
    return {
      status: 'fail',
      measurement: {
        kind: 'exact',
        observed: b.lastScanRunId ?? -1,
        reference: (a.lastScanRunId ?? -1) + 1,
      },
      diagnosis: `snapshot B's lastScanRunId (${String(b.lastScanRunId)}) is not strictly greater than snapshot A's (${String(a.lastScanRunId)}) — two dumps of one scan state`,
      likelyCause: 'both snapshots were taken without an intervening corpus scan',
    }
  }

  // Compare the non-fence, non-timestamp fields for identity. Timestamps
  // (`lastScanFinishedAt`) are excluded deliberately — they are EXPECTED to
  // differ between two distinct scan runs and comparing them would make this
  // check fail on the one field that is SUPPOSED to change.
  const NUMERIC_IDENTITY_FIELDS = [
    'filesSeen',
    'filesParsed',
    'sessions',
    'projects',
    'totalUserRecords',
    'humanPrompts',
  ] as const satisfies readonly (keyof StatsPayload)[]
  const disagreements = NUMERIC_IDENTITY_FIELDS.filter((field) => a[field] !== b[field])

  const measurement: Measurement = {
    kind: 'exact',
    observed: b.sessions,
    reference: a.sessions,
  }

  if (disagreements.length === 0) {
    return { status: 'pass', measurement }
  }
  const detail = disagreements
    .map((field) => `${field}: A=${String(a[field])}, B=${String(b[field])}`)
    .join('; ')
  return {
    status: 'fail',
    measurement,
    diagnosis: `row counts disagree between two scan runs of an unchanged corpus: ${detail}`,
    likelyCause: 'broken idempotency (spec:348)',
  }
}

// ---------------------------------------------------------------------------
// CHECK_FNS — the closed registry
// ---------------------------------------------------------------------------

/**
 * One entry per `CheckId`, closed with `satisfies Record<CheckId, CheckFn>`.
 * `runVerify` iterates `CHECK_SPECS` (never a hand-rolled second list) and
 * looks up each id here — a `CheckId` with no entry is `TS2741` AT THIS
 * OBJECT LITERAL, naming the missing key, the same idiom `stats.ts`'s
 * `ALL_ANOMALY_KINDS` witness and `verify-types.ts`'s own `CHECK_SPECS`
 * witness both use one level up (proving every `CheckId` appears in
 * `CHECK_SPECS`); this is the analogous proof that every `CheckId` that
 * appears in `CHECK_SPECS` also has a runnable implementation.
 */
const CHECK_FNS = {
  'find-agreement-files': checkFindAgreementFiles,
  'find-agreement-sessions': checkFindAgreementSessions,
  'find-agreement-projects': checkFindAgreementProjects,
  'human-rate-band': checkHumanRateBand,
  'independent-filter': checkIndependentFilter,
  'token-sums': checkTokenSums,
  'branch-liveness': checkBranchLiveness,
  'cache-read-ratio': checkCacheReadRatio,
  'schema-rejection-rate': checkSchemaRejectionRate,
  'double-scan-identity': checkDoubleScanIdentity,
} satisfies Record<CheckId, CheckFn>

// ---------------------------------------------------------------------------
// Depth-1 file count — a small, LOCAL independent computation for check 7
// ---------------------------------------------------------------------------

/**
 * Counts `.jsonl` files directly inside a project directory (depth 1:
 * `<root>/<project>/<session>.jsonl`), independently of
 * `runVerifyIndependent` — which does not expose this number at all, since
 * nothing else needed it (`VerifyIndependentResult` carries `filesSeen`,
 * every depth, and per-record depth-1 stats, but no depth-1 FILE count).
 *
 * Deliberately shallow: two `deps.listDir` calls per project (root, then each
 * project directory), never recursing into a session's `subagents/`
 * directory. This is cheap — O(projects), not O(files) — and reads no file
 * contents, unlike the independent pass proper. It exists solely to give
 * check 7 (`schema-rejection-rate`) the `--full` detection signal the task
 * instructions specify: `filesParsed > <depth-1 file count>`.
 */
function countDepth1Files(deps: Pick<VerifyDeps, 'listDir'>, root: string): number {
  let count = 0
  for (const projectEntry of deps.listDir(root)) {
    if (!projectEntry.isDirectory) continue
    const projectPath = root.endsWith('/')
      ? `${root}${projectEntry.name}`
      : `${root}/${projectEntry.name}`
    for (const fileEntry of deps.listDir(projectPath)) {
      if (fileEntry.isFile && fileEntry.name.endsWith('.jsonl')) count += 1
    }
  }
  return count
}

// ---------------------------------------------------------------------------
// Run-invalidity computation
// ---------------------------------------------------------------------------

/**
 * Populates `VerifyReport.invalidity` from the four preconditions named in
 * `RunInvalidityReason`'s doc comment. Order in the returned array follows
 * `RunInvalidityReason`'s own declaration order — arbitrary, but stable, so
 * two runs over the same inputs produce byte-identical `invalidity` arrays
 * (this module's contribution to the "no clock" byte-comparability property
 * `VerifyDeps`'s doc comment describes).
 *
 * Reader-version mismatch is handled entirely by the caller (`runVerify`
 * returns early on it, before this function is even reached, because it also
 * means NO check can run at all) — this function only ever sees an already-
 * admitted primary snapshot, so it does not re-check that condition.
 */
function computeInvalidity(
  stats: AdmittedStats,
  statsB: AdmittedStats | undefined,
  independent: VerifyIndependentResult,
): readonly RunInvalidity[] {
  const invalidity: RunInvalidity[] = []

  if (statsB !== undefined) {
    const distinctRuns =
      stats.lastScanRunId !== null &&
      statsB.lastScanRunId !== null &&
      statsB.lastScanRunId > stats.lastScanRunId
    if (!distinctRuns) {
      invalidity.push({
        reason: 'snapshots-not-distinct-runs',
        detail: `snapshot A lastScanRunId=${String(stats.lastScanRunId)}, snapshot B lastScanRunId=${String(statsB.lastScanRunId)} — B is not strictly greater than A`,
      })
    }
  }

  if (stats.anomalyMeasured['unexpected-depth']) {
    invalidity.push({
      reason: 'stats-from-scan-trailing-render',
      detail:
        "anomalyMeasured['unexpected-depth'] is true, meaning this snapshot came from a scan's trailing " +
        'summary render rather than a standalone `corpus stats` invocation',
    })
  }

  if (independent.mutatedFiles.length > 0) {
    const sample = independent.mutatedFiles
      .slice(0, 5)
      .map((f) => f.path)
      .join(', ')
    invalidity.push({
      reason: 'corpus-mutated-during-run',
      detail: `${String(independent.mutatedFiles.length)} file(s) changed size or mtime during the independent pass: ${sample}${independent.mutatedFiles.length > 5 ? ', ...' : ''}`,
    })
  }

  return invalidity
}

// ---------------------------------------------------------------------------
// runVerify
// ---------------------------------------------------------------------------

/**
 * All ten `CheckId`s, indeterminate, for the admission-failure early return.
 * Built from `CHECK_SPECS` (never a hand-rolled second list) so a check added
 * to that tuple is automatically covered here too.
 */
function allIndeterminate(reason: string, missing: string): Record<CheckId, CheckOutcome> {
  const result = {} as Record<CheckId, CheckOutcome>
  for (const spec of CHECK_SPECS) {
    result[spec.id] = indeterminate(reason, missing)
  }
  return result
}

/**
 * Runs all ten reconciliation checks over `deps` and returns the full report.
 *
 * ADMISSION GATES FIRST. `deps.statsJson` is admitted via `admitStatsInput`
 * before anything else runs. An admission failure — `unparseable`,
 * `invalid-body`, or `version-mismatch` — means NO check can run at all: with
 * no valid `AdmittedStats` there is no reference value for even a single
 * check to compare against, so this function returns immediately with
 * `invalidity` populated and all ten checks `indeterminate`. This never
 * throws — `admitStatsInput`'s whole contract (see its own module doc
 * comment) is to turn a malformed payload into a diagnosable value, and
 * `runVerify` honours that by doing the same at its own boundary.
 *
 * The independent pass (`runVerifyIndependent`) runs exactly once, after
 * admission succeeds, and its result is threaded to every check via
 * `CheckContext` — see that interface's doc comment for why sharing it
 * matters (it is the expensive half of this function's work).
 *
 * The optional SECOND snapshot (`deps.statsJsonB`) is admitted the same way,
 * but its failure is not fatal to the run the way the first snapshot's is —
 * only `double-scan-identity` (check 8) needs it, and every other check
 * proceeds normally without it. See `checkDoubleScanIdentity` for how it
 * reports an absent or failed-admission second snapshot.
 */
export function runVerify(deps: VerifyDeps): VerifyReport {
  const primary = admitStatsInput(deps.statsJson, deps.readerVersion, deps.ratesVersion)

  if (!primary.ok) {
    let reason: string
    let invalidity: readonly RunInvalidity[]

    if (primary.kind === 'version-mismatch') {
      reason = `reader version mismatch: expected ${primary.expectedReaderVersion}, got ${primary.actualReaderVersion}`
      invalidity = [
        {
          reason: 'reader-version-mismatch',
          detail: `expected reader ${primary.expectedReaderVersion} (rates ${primary.expectedRatesVersion}), got reader ${primary.actualReaderVersion} (rates ${primary.actualRatesVersion})`,
        },
      ]
    } else {
      reason = `primary stats snapshot failed admission (${primary.kind}): ${primary.detail}`
      invalidity = []
    }

    return {
      readerVersion: deps.readerVersion,
      ratesVersion: deps.ratesVersion,
      invalidity,
      checks: allIndeterminate(reason, 'a valid, version-matched corpus stats --json snapshot'),
    }
  }

  const stats = primary.stats

  const statsBInput: StatsInputResult | undefined =
    deps.statsJsonB === undefined
      ? undefined
      : admitStatsInput(deps.statsJsonB, deps.readerVersion, deps.ratesVersion)
  const statsB = statsBInput?.ok === true ? statsBInput.stats : undefined

  const independent = runVerifyIndependent(deps, deps.root)
  const depth1FileCount = countDepth1Files(deps, deps.root)

  const invalidity = computeInvalidity(stats, statsB, independent)

  const ctx: CheckContext = { independent, stats, statsB, statsBInput, depth1FileCount }

  const checks = {} as Record<CheckId, CheckOutcome>
  for (const spec of CHECK_SPECS) {
    checks[spec.id] = CHECK_FNS[spec.id](ctx)
  }

  return {
    readerVersion: deps.readerVersion,
    ratesVersion: deps.ratesVersion,
    invalidity,
    checks,
  }
}
