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
   * other check reads `independent` or `stats` directly. Check 7 uses it as
   * the independent half of a cross-check against production's
   * `stats.filesParsedDepth1`, NOT (as it once did) to infer whether the store
   * was `--full`-loaded — see that check's doc comment for why the inference
   * was wrong in three directions.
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
 * numerator = `stats.anomalyCounts['schema-mismatch']`, denominator = either
 * `independent.depth1JsonParsedLines` or `independent.jsonParsedLines`, chosen
 * by `parsedNested` below. Must be `< 0.001` (spec:347's "< 0.1%").
 *
 * THE MODE SIGNAL. The numerator's population depends on how deep production
 * parsed — a default scan evaluates the schema against depth-1 files only,
 * `--full` against every depth — so the denominator has to cover whichever
 * population the numerator actually does. `parsedNested = stats.filesParsed -
 * stats.filesParsedDepth1` answers that: both sides are LIFETIME store counts
 * (`files.parsed` is never reset — store/db.ts's `markFileParsed` says so
 * deliberately), so their difference answers "has anything below depth 1 EVER
 * been parsed into this store" across a MIXED-MODE run history.
 *
 * That is what the OLD guard (`stats.filesParsed > depth1FileCount`) could not
 * do, and why `ateam-cim.32`/`.36` exist. It compared a lifetime store count
 * to a current-disk walk, so it (a) ABSTAINED FOREVER after one `--full` scan
 * — and spec:266 MANDATES `--full` for M0's report, so that was the common
 * case; (b) fired on files merely DELETED from disk, for the same
 * lifetime-vs-current reason; and (c) stayed SILENT when a default scan had
 * nested files present, leaving an all-depth denominator under a depth-1
 * numerator — a rate biased LOW, the direction that HIDES a real rejection
 * problem (spec:347). Both sides of `parsedNested` are lifetime, so they move
 * together and none of the three applies.
 *
 *   - `parsedNested === 0` — nothing below depth 1 has ever been parsed, so
 *     the numerator is depth-1-scoped. Denominator =
 *     `independent.depth1JsonParsedLines`, its depth-1-scoped sibling.
 *   - `parsedNested > 0` — the numerator spans all depths. Denominator =
 *     `independent.jsonParsedLines`, all-depth. This case ABSTAINED under the
 *     old guard; it is now computable, which is the point of the replacement.
 *
 * WHAT `parsedNested` DOES NOT SURVIVE, stated here rather than left for the
 * cross-check to imply: a `--source` change into the same store. Depth is a
 * pure function of path only for a FIXED root, and `upsertFile` rewrites
 * `files.depth` while leaving `parsed` sticky, so re-inventorying the same
 * paths under a different root moves rows out of `filesParsedDepth1` without
 * touching `filesParsed` — `parsedNested` flips 0 -> N with no `--full` scan
 * anywhere in the history. `CorpusStats.filesParsedDepth1` states the same
 * precondition in the same words; do not weaken either to "regardless of run
 * history".
 *
 * THE CROSS-CHECK, AND WHY IT RUNS BEFORE THE BRANCH. `depth1FileCount`
 * (`countDepth1Files`, verify's own shallow filesystem walk) is NOT deleted:
 * it and `stats.filesParsedDepth1` are two computations of one quantity, one
 * from PRODUCTION's store and one from VERIFY's own walk, sharing no code —
 * which is the whole reason this module exists (spec:337,
 * `verify-independent.ts`'s module doc). They should agree within check 1a's
 * ±1% race tolerance (`checkFindAgreementFiles` above).
 *
 * It runs UNCONDITIONALLY, above the branch, and the ordering is the point.
 * Guarding only the `parsedNested === 0` arm would put the check where it is
 * nearly tautological and omit it from the arm where the failure actually
 * lands: a `--source` change MOVES a store from the first arm to the second
 * (see above), so scoping the cross-check to the first arm lets the corruption
 * it exists to catch escape it by construction. The real corpus makes that
 * concrete — roughly three quarters of files sit below depth 1, and spec:266
 * mandates `--full` for M0's report, so M0's evidence runs exclusively through
 * `parsedNested > 0`. A guard that cannot fire in the only configuration that
 * produces evidence is not a guard.
 *
 * Disagreement is reported as `indeterminate`, never by silently picking a
 * side: trusting production's self-report over the independent walk would be a
 * strict REDUCTION in this harness's independence. Two causes are named in the
 * message because they warrant different responses — a different `--source`
 * (`ateam-cim.27`) makes the populations incomparable, while a `--since`-
 * limited scan legitimately leaves depth-1 files inventoried but unparsed
 * (`corpus/normalize.ts`'s `shouldParse` gates parsing at every depth), which
 * is not corruption but still leaves a denominator this check cannot vouch for.
 */
function checkSchemaRejectionRate(ctx: CheckContext): CheckOutcome {
  const depth1Reference = ctx.stats.filesParsedDepth1
  const depth1Observed = ctx.depth1FileCount
  const depth1Diff = Math.abs(depth1Observed - depth1Reference)
  if (depth1Diff > depth1Reference * 0.01) {
    return indeterminate(
      `production's depth-1 parsed-file count (${String(depth1Reference)}) and verify's independent depth-1 file ` +
        `count (${String(depth1Observed)}) disagree by ${String(depth1Diff)}, outside the ±1% race tolerance — so ` +
        `the schema-mismatch numerator's population cannot be matched to a denominator. Either the store was loaded ` +
        `from a different --source between scans (ateam-cim.27), or a --since-limited scan left depth-1 files ` +
        `inventoried but unparsed`,
      'agreement between stats.filesParsedDepth1 and the independent depth-1 file count',
    )
  }

  const parsedNested = ctx.stats.filesParsed - ctx.stats.filesParsedDepth1
  // AN IMPOSSIBLE STATE THE TYPE SYSTEM PERMITS. From a real store
  // `filesParsedDepth1` is a strict SQL subset of `filesParsed` (`parsed = 1
  // AND depth = 1` vs `parsed = 1`), so this difference is non-negative by
  // construction. But this module never reads the store — it reads a piped
  // JSON payload, and `StatsBody` validates the two fields INDEPENDENTLY as
  // non-negative ints with nothing relating them, so a hand-forged or
  // corrupted snapshot can carry a depth-1 count exceeding its own total.
  // Without this guard such a payload falls silently into the `> 0`
  // else-branch and gets graded against the all-depth denominator. Abstaining
  // is the same posture the rest of this check takes: a number whose
  // population cannot be vouched for is worse than no number.
  if (parsedNested < 0) {
    return indeterminate(
      `the snapshot is internally incoherent: filesParsedDepth1 (${String(ctx.stats.filesParsedDepth1)}) exceeds ` +
        `filesParsed (${String(ctx.stats.filesParsed)}), which no real store can produce — the depth-1 count is a ` +
        `subset of the total. No denominator can be chosen from a payload that contradicts itself`,
      'a coherent snapshot where filesParsedDepth1 <= filesParsed',
    )
  }

  const numerator = ctx.stats.anomalyCounts['schema-mismatch']
  const denominator =
    parsedNested === 0 ? ctx.independent.depth1JsonParsedLines : ctx.independent.jsonParsedLines
  if (denominator === 0) {
    return indeterminate(
      'the independent pass parsed zero JSON lines in the relevant population; a rejection rate has no denominator',
      parsedNested === 0 ? 'depth1JsonParsedLines' : 'jsonParsedLines',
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
    // Two causes, because the fence cannot separate them and a diagnosis that
    // named only the first would send someone hunting a store bug that is not
    // there (`ateam-cim.27`). An operator who scans one root, then a different
    // `--source` into the same DB, gets an ADVANCED fence and CHANGED row
    // counts — identical symptoms to broken idempotency, different cause and
    // different fix.
    likelyCause:
      'broken idempotency (spec:348), or you scanned a different --source between the two snapshots (ateam-cim.27)',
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
 * Populates `VerifyReport.invalidity` from the preconditions named in
 * `RunInvalidityReason`'s doc comment. Order in the returned array follows
 * `RunInvalidityReason`'s own declaration order — arbitrary, but stable, so
 * two runs over the same inputs produce byte-identical `invalidity` arrays
 * (this module's contribution to the "no clock" byte-comparability property
 * `VerifyDeps`'s doc comment describes). Emission order, fixed:
 *
 *   1. `partial-store` — snapshot A
 *   2. `partial-store` — snapshot B
 *   3. `snapshots-not-distinct-runs`
 *   4. `stats-from-scan-trailing-render` — snapshot A
 *   5. `stats-from-scan-trailing-render` — snapshot B
 *   6. `corpus-mutated-during-run`
 *   7. `empty-corpus`
 *
 * Steps 4 and 5 share a `reason`, so their relative order is what keeps the
 * array byte-stable when BOTH snapshots came from a trailing render; A before
 * B, and each `detail` names which snapshot it is about. Steps 1 and 2 have
 * the same property for the same reason.
 *
 * `partial-store` is emitted FIRST, and that is a readability decision rather
 * than an arbitrary one: a renderer surfaces this array in order, and when a
 * store is partial it is the CAUSE of whatever else appears below it — a
 * truncated load is exactly what makes two snapshots fail to be distinct runs
 * or a count check disagree. Leading with a downstream symptom would recreate,
 * at run level, the misdirection `ateam-2y8` is about at check level.
 *
 * Reader-version mismatch is handled entirely by the caller (`runVerify`
 * returns early on it, before this function is even reached, because it also
 * means NO check can run at all) — this function only ever sees an already-
 * admitted primary snapshot, so it does not re-check that condition. Note that
 * a snapshot B failing admission for ANY reason (including a version mismatch)
 * arrives here as `undefined`, and `double-scan-identity` already reports that
 * distinction per-check — so the B clause below is about a snapshot that was
 * ADMITTED and is nonetheless the wrong artifact.
 */
function computeInvalidity(
  stats: AdmittedStats,
  statsB: AdmittedStats | undefined,
  independent: VerifyIndependentResult,
): readonly RunInvalidity[] {
  const invalidity: RunInvalidity[] = []

  // `ateam-2y8`. Both snapshots are checked, not just A: check 8 compares the
  // two, so a partial B voids the comparison exactly as a partial A voids the
  // rest. Reported as two entries rather than one merged finding because they
  // are two different artifacts an operator has to re-produce separately, and
  // the details name which is which.
  //
  // `> 0`, never `=== 1`: the count is diagnostic (how many crashes), the
  // CONDITION is existence. See `CorpusStats.unfinishedScanRuns`.
  if (stats.unfinishedScanRuns > 0) {
    invalidity.push({
      reason: 'partial-store',
      detail:
        `snapshot A: ${String(stats.unfinishedScanRuns)} scan run(s) started and never finished, so these ` +
        `numbers describe a truncated load (${String(stats.filesParsed)} of ${String(stats.filesSeen)} files parsed) — ` +
        'every check below is computed over a partial corpus and its diagnosis would misattribute a scan crash to a code defect',
    })
  }

  if (statsB !== undefined && statsB.unfinishedScanRuns > 0) {
    invalidity.push({
      reason: 'partial-store',
      detail:
        `snapshot B: ${String(statsB.unfinishedScanRuns)} scan run(s) started and never finished, so these ` +
        `numbers describe a truncated load (${String(statsB.filesParsed)} of ${String(statsB.filesSeen)} files parsed) — ` +
        'the double-scan identity check cannot compare against a partial store',
    })
  }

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
        "snapshot A: anomalyMeasured['unexpected-depth'] is true, meaning this snapshot came from a scan's " +
        'trailing summary render rather than a standalone `corpus stats` invocation',
    })
  }

  // Snapshot B gets snapshot A's provenance policy, which it did not have
  // before (`ateam-cim.31`). A B produced by a scan's trailing render admits
  // cleanly — admission checks versions, not `anomalyMeasured` — so without
  // this clause `invalidity` came back empty and check 8 could report a green
  // double-scan identity over exactly the artifact the reason exists to
  // reject. Check 8's whole job is comparing two snapshots; B earns the same
  // policing A gets.
  if (statsB?.anomalyMeasured['unexpected-depth'] === true) {
    invalidity.push({
      reason: 'stats-from-scan-trailing-render',
      detail:
        "snapshot B: anomalyMeasured['unexpected-depth'] is true, meaning this snapshot came from a scan's " +
        'trailing summary render rather than a standalone `corpus stats` invocation',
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

  // KEYED OFF THE INDEPENDENT WALK, NEVER `stats.filesSeen`, and the
  // difference is the whole design. Six checks report `pass` on an empty
  // corpus because every `0 === 0` is a legitimate exact match — the
  // arithmetic is right and the PROVENANCE is what is wrong, so this belongs
  // at run level with the other input properties rather than as six per-check
  // abstentions. But a stats snapshot merely CLAIMING zero against a real
  // corpus is a different thing: that must FAIL check 1a as the miscount it
  // is, not invalidate a run that read 2,759 files. Only verify's own walk
  // finding nothing means nothing was read.
  if (independent.filesSeen === 0) {
    invalidity.push({
      reason: 'empty-corpus',
      detail:
        "the independent walk saw zero '*.jsonl' files under the corpus root — six checks would otherwise " +
        'report a vacuous pass (0 === 0) over a run that read no data',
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
