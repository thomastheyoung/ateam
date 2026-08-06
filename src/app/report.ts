import { EXIT_CHECK_FAILED, EXIT_OK, FatalError, type LabelSetId } from '../domain/index.ts'
import type { LabelApi } from '../store/types.ts'
import { buildLabelReport, computeFeedbackRateBand, type LabelReport } from '../label/agreement.ts'
import {
  crossCheckSampleAgainstStore,
  parseFeedbackRateBandRecord,
  type FeedbackRateBandRecord,
} from './machine-pass.ts'
import { parseSampleArtifact } from '../label/sample.ts'
import { promptSha256 } from '../corpus/text.ts'

/**
 * `label report` — wires criterion 4's read path (ateam-cim.46) and its
 * precedence enforcement (ateam-cim.45) as ONE change. The two ship together
 * deliberately: `label report` loading the band record at all is what
 * ateam-cim.45's design calls "the right seam" — an existence check anywhere
 * else (e.g. `label review`) is satisfiable in the wrong way (a band written
 * and never committed, or committed in the SAME commit as the labels), and
 * the STRICT PRECEDENCE property the standing rule requires
 * (`docs/protocols/report-scoring.md:104`) can only be expressed once this
 * command is already loading the band to call `buildLabelReport`
 * (`label/agreement.ts:236-241`) in the first place. Landing ateam-cim.46
 * alone and running it even once would establish a baseline reading of the
 * gate that ateam-cim.45's later check might then contradict.
 *
 * FOUR CHECKS, IN ORDER, each independently named so a failure names exactly
 * which invariant broke:
 *
 *   1. Band absent -> `FatalError('io-failure')` citing "criterion 4 step 3"
 *      by name (spec:441's own numbering).
 *   2. Arithmetic drift: recompute sigma/lower/upper from the STORED `p` via
 *      `computeFeedbackRateBand` itself (never a reimplementation) and
 *      compare all four floats with EXACT `===`. See `checkArithmeticDrift`'s
 *      doc comment for why no epsilon is admissible here.
 *   3. Sample identity: `record.provenance.labelSetId` must equal the label
 *      set being reported, and — when `--in` is supplied — the RAW bytes'
 *      sha256 must equal `record.provenance.sampleSha256`, plus a full item
 *      cross-check via `crossCheckSampleAgainstStore` (lifted from
 *      `machine-pass.ts`, not copied). `--in` is OPTIONAL; its absence
 *      reports INDETERMINATE, never a silent skip.
 *   4. Precedence: `checkBandPrecedence` — the band's commit must strictly
 *      predate the first hand label.
 *
 * HAZARD B — PARTIAL SETS. `computeFeedbackRateBand` pins its denominator at
 * 200 regardless of how many items were actually machine-classified or how
 * many hand labels exist so far (`label/agreement.ts:58`'s own doc comment).
 * An operator running `label report` mid-labeling — which they will, since
 * nothing about this command implies "only run this once the set is full" —
 * gets a band sized for n=200 compared against a partial human count, roughly
 * sqrt(200/n) times too narrow for whatever n they actually have. A run at
 * 40/200 is a band ~2.2x too narrow: a mid-labeling "OUT OF BAND" would be an
 * artifact of sample size, not a signal. `runLabelReport` detects this
 * (`humanBalance.total < record.provenance.n`) and marks the outcome
 * `partial: true`; `renderLabelReport` REPLACES the within-band verdict with
 * an explicit PARTIAL notice in text — never lets it sit beside the verdict
 * as a mere warning, which a skimming reader would read past exactly the way
 * `verify-render.ts`'s invalidity-suppression ruling argues a table under a
 * banner gets read past.
 */

/**
 * Injected timestamp for the git commit that introduced the committed band
 * file, richer than `string | null` (ateam-cim.45's original proposal).
 *
 * `null` cannot carry WHY the look failed — only THAT it failed — and the
 * INDETERMINATE rendering plus the exit-3 verdict both need the reason to be
 * an operator-legible string, not a guess reconstructed from context. Follows
 * the `MachinePassResult`/`RunReviewSessionResult` house shape: a
 * discriminated union over a literal tag, never an optional field standing in
 * for two different states.
 */
export type BandCommitTimestamp =
  | { readonly status: 'known'; readonly at: string }
  | { readonly status: 'unavailable'; readonly reason: string }

export interface ReportDeps {
  readonly labels: LabelApi
  /**
   * The git-derived commit timestamp for the committed band file, and
   * whether the working tree agrees with what was committed — both computed
   * by `src/cli/label-report.ts` (HAZARD A: `git log --diff-filter=A`, never
   * `git log -1`; see that module's doc comment) and injected here so this
   * module needs no git, no subprocess, and no filesystem to be unit-tested.
   */
  readonly bandCommitTimestamp: BandCommitTimestamp
}

export interface ReportOptions {
  readonly labelSetId: LabelSetId
  /**
   * The band record's raw JSON bytes AS READ from
   * `docs/protocols/criterion-4-band.json`, or `null` when the file did not
   * exist (`src/cli/label-report.ts` catches ENOENT and passes `null` rather
   * than throwing itself — Check 1's `FatalError`, citing criterion 4 step 3
   * by name, belongs to THIS module, not the I/O layer, so it is testable
   * without a filesystem).
   */
  readonly bandJson: string | null
  /**
   * The raw `--in` bytes AS READ, verbatim — never re-serialized, for the
   * identical reason `MachinePassOptions.sampleBytes`'s doc comment gives:
   * hashing a re-emitted form would agree with our own serializer by
   * construction and stop detecting the drift this check exists to catch.
   * `undefined` when `--in` was not supplied — OPTIONAL, per ateam-cim.46's
   * design (the sha256 lives only in the committed band, so the store cannot
   * vouch for it, but requiring a path be remembered across a multi-day
   * labeling task is the cim.43 failure mode).
   */
  readonly sampleBytes: string | undefined
}

/** One check's verdict — reused across bands, sample identity, and precedence renderings. */
export type CheckVerdict = 'ok' | 'violated' | 'indeterminate'

/**
 * Result of comparing the band's commit timestamp against the earliest human
 * label, per ateam-cim.45's check 4.
 *
 * A discriminated union carrying the timestamps or the reason, not a bare
 * `CheckVerdict` — a reader of a VIOLATED or OK verdict needs to see BOTH
 * timestamps to audit the claim by hand, and a reader of INDETERMINATE needs
 * to see WHY, exactly as `BandCommitTimestamp`'s own doc comment argues for
 * the injected value one layer down.
 */
export type BandPrecedence =
  | { readonly status: 'ok'; readonly commitAt: string; readonly earliestLabeledAt: string }
  | {
      readonly status: 'violated'
      readonly commitAt: string
      readonly earliestLabeledAt: string
    }
  | { readonly status: 'indeterminate'; readonly reason: string }

/**
 * Pure comparison: does the band's commit STRICTLY predate the first hand
 * label?
 *
 * COMPARE BY EPOCH, via `Date.parse`, NEVER LEXICOGRAPHICALLY. `git log
 * --format=%cI` carries a UTC OFFSET (`2026-08-05T09:00:00+02:00`) while
 * `labeledAt` is `toISOString()` ZULU (`2026-08-05T08:00:00.000Z`) — a string
 * compare across differing offsets gives wrong answers even when the instants
 * it compares are unambiguous (09:00+02:00 IS 07:00Z, strictly BEFORE
 * 08:00Z, but the raw strings compare the other way).
 *
 * STRICT `<`. Equality is 'violated', never 'ok' — the standing rule
 * (`report-scoring.md:104`) says the threshold's commit must PREDATE the
 * measurement, and a band committed in the same instant as the first label
 * is not evidence it existed beforehand.
 *
 * ZERO HUMAN ROWS -> 'indeterminate', never 'ok'. Emitting 'ok' from an empty
 * comparison is the "measurement shape the data cannot fill" defect this
 * codebase has hit before (phase-3.2's census) — an empty label set trivially
 * satisfies "every label was after the commit" and would read as a clean
 * pass for a report that measured nothing.
 *
 * NaN commit timestamp -> 'indeterminate': git handed back something that
 * does not parse as a date, which is "could not look", not "clean" — same
 * principle as `privacy-guard.mjs:263-264`. NaN `labeledAt` -> `FatalError`:
 * every `labeledAt` in the store was written by `runReview`
 * (`label/review.ts`) or `runMachinePass`, both of which stamp
 * `new Date().toISOString()`, so an unparseable one is OUR data broken, not
 * an external system's uncertainty.
 */
export function checkBandPrecedence(
  committedAt: BandCommitTimestamp,
  humanLabeledAtValues: readonly string[],
): BandPrecedence {
  if (committedAt.status === 'unavailable') {
    return { status: 'indeterminate', reason: committedAt.reason }
  }

  if (humanLabeledAtValues.length === 0) {
    return {
      status: 'indeterminate',
      reason:
        'no human-labeled rows exist yet — there is nothing to compare the band commit against',
    }
  }

  const commitEpoch = Date.parse(committedAt.at)
  if (Number.isNaN(commitEpoch)) {
    return {
      status: 'indeterminate',
      reason: `git reported an unparseable commit timestamp: ${JSON.stringify(committedAt.at)}`,
    }
  }

  // Math.min over a mapped array, NOT the first row — human rows arrive in
  // whatever order LabelApi.labels() returns them, unsorted by labeledAt, and
  // taking rows[0] would silently pick the wrong row the moment the store's
  // return order ever changes.
  let earliestEpoch = Number.POSITIVE_INFINITY
  let earliestLabeledAt = ''
  for (const labeledAt of humanLabeledAtValues) {
    const epoch = Date.parse(labeledAt)
    if (Number.isNaN(epoch)) {
      throw new FatalError(
        'invariant-violation',
        `human label row has an unparseable labeledAt: ${JSON.stringify(labeledAt)} — this is our own data, written by runReview or runMachinePass, and must always be a valid ISO timestamp`,
      )
    }
    if (epoch < earliestEpoch) {
      earliestEpoch = epoch
      earliestLabeledAt = labeledAt
    }
  }

  if (commitEpoch < earliestEpoch) {
    return { status: 'ok', commitAt: committedAt.at, earliestLabeledAt }
  }
  return { status: 'violated', commitAt: committedAt.at, earliestLabeledAt }
}

/** Check 2's per-field mismatch: which of sigma/lower/upper/p disagreed, and by how much. */
export interface ArithmeticDrift {
  readonly field: 'p' | 'sigma' | 'lower' | 'upper'
  readonly stored: number
  readonly recomputed: number
}

/**
 * Check 2: recompute sigma/lower/upper from the STORED `p` and assert exact
 * equality against what is stored.
 *
 * EXACT FLOAT EQUALITY, NO EPSILON — this is the one place in this module
 * where "add a tolerance for float noise" is the WRONG instinct, and it is
 * deliberate rather than an oversight. VERIFIED EMPIRICALLY (ateam-cim.46's
 * design comment) across 10,001 values of p spanning [0, 1]:
 * serialize -> parse -> recompute produced ZERO mismatches. `Math.sqrt` is
 * exactly specified by IEEE-754 (unlike `Math.pow`/`Math.exp`, which are not),
 * and a JSON round-trip of a `number` is a BIJECTION — the same 64-bit double
 * comes back out. So a genuine, unmodified band record recomputes IDENTICALLY
 * every time, and any epsilon wide enough to avoid false positives on real
 * data is, by construction, wide enough to also swallow the exact class of
 * drift this gate exists to catch: a `1e-12` nudge to `upper` is CAUGHT by
 * `===` and MISSED by a `1e-9` epsilon. There is no width of epsilon that
 * both tolerates nothing and tolerates float noise, because there IS no float
 * noise here to tolerate.
 *
 * Recomputes by calling `computeFeedbackRateBand` ITSELF, never a
 * reimplementation — contrast `0001_init.sql:193-195`, where recomputing from
 * live corpus text would be VACUOUS (the same text re-hashed always agrees
 * with itself). Here `p` is FROZEN in the same committed record as
 * sigma/lower/upper, so recomputing from it is a real, non-vacuous drift
 * check: a record whose sigma/lower/upper were computed from a DIFFERENT p
 * than the one stored (a hand edit, a bug in a future serializer) is exactly
 * what this catches.
 */
export function checkArithmeticDrift(band: FeedbackRateBandRecord['band']): ArithmeticDrift | null {
  const recomputed = computeFeedbackRateBand({
    observedFeedbackRate: band.p,
    // n/seed/model/promptHash are inert filler for MachineRunParams's other
    // fields — computeFeedbackRateBand only reads .observedFeedbackRate at
    // runtime (agreement.ts:58-68), same reasoning as runMachinePass's own
    // call site (machine-pass.ts).
    n: 0,
    seed: 0,
    model: '',
    promptHash: '',
  })

  // UNREACHABLE BY CONSTRUCTION, kept as defense-in-depth rather than deleted
  // — same posture as machine-pass.ts's toLabelerRows guard. `recomputed` is
  // built from `observedFeedbackRate: band.p`, and computeFeedbackRateBand
  // sets `p: params.observedFeedbackRate` verbatim (agreement.ts:59,67), so
  // `recomputed.p === band.p` always holds; there is no input to this
  // function that can make this branch fire. It stays because the four
  // fields read identically at every OTHER call site in this function, and a
  // future refactor of computeFeedbackRateBand that stopped echoing p back
  // verbatim should trip this check rather than silently skip it.
  if (band.p !== recomputed.p) return { field: 'p', stored: band.p, recomputed: recomputed.p }
  if (band.sigma !== recomputed.sigma) {
    return { field: 'sigma', stored: band.sigma, recomputed: recomputed.sigma }
  }
  if (band.lower !== recomputed.lower) {
    return { field: 'lower', stored: band.lower, recomputed: recomputed.lower }
  }
  if (band.upper !== recomputed.upper) {
    return { field: 'upper', stored: band.upper, recomputed: recomputed.upper }
  }
  return null
}

/** Check 3's verdict on `--in`'s sample identity against the committed band's provenance. */
export type SampleIdentityCheck =
  { readonly status: 'ok' } | { readonly status: 'indeterminate'; readonly reason: string }

/**
 * Check 3, the `--in`-dependent half: sha256 of the RAW `--in` bytes vs
 * `provenance.sampleSha256`, plus the full item cross-check via
 * `crossCheckSampleAgainstStore` (lifted from `machine-pass.ts`, not
 * duplicated — see that function's doc comment for why a second copy would
 * be a second place for the two checks to silently drift apart).
 *
 * `--in` ABSENT -> `indeterminate`, NEVER a silent skip. Same principle as
 * `privacy-guard.mjs:263-264`: "could not look" is not "clean", and a report
 * that quietly omitted this check when `--in` was missing would let an
 * operator read `EXIT_OK` as "the sample was verified" when nothing was
 * verified at all.
 *
 * HASHES THE BYTES EXACTLY AS READ, never a re-serialization — `--in` altered
 * by whitespace only must still be caught, and re-serializing before hashing
 * would silently normalize that difference away and agree by construction.
 */
function checkSampleIdentity(
  labels: LabelApi,
  labelSetId: LabelSetId,
  provenance: FeedbackRateBandRecord['provenance'],
  sampleBytes: string | undefined,
): SampleIdentityCheck {
  if (sampleBytes === undefined) {
    return {
      status: 'indeterminate',
      reason:
        '--in was not supplied — the committed sampleSha256 could not be verified against the actual sample bytes',
    }
  }

  const actualSha256 = promptSha256(sampleBytes)
  if (actualSha256 !== provenance.sampleSha256) {
    throw new FatalError(
      'invariant-violation',
      `--in sha256 mismatch: file has ${actualSha256}, committed band record has ${provenance.sampleSha256} — the file handed to --in is not the sample this band was computed against`,
    )
  }

  const artifact = parseSampleArtifact(sampleBytes)
  const frozenItems = labels.sampleItems(labelSetId)
  // Reused, not copied — see crossCheckSampleAgainstStore's doc comment
  // (machine-pass.ts) for why a second implementation of this exact check
  // would be the "two storage sites for one value" defect one layer up.
  crossCheckSampleAgainstStore(artifact.items, frozenItems)

  return { status: 'ok' }
}

/**
 * The full outcome of one `label report` invocation — the shape
 * `renderLabelReport` and the CLI's exit-code mapping both consume.
 *
 * A DISCRIMINATED UNION on `verdict`, not a bag of optional fields, for the
 * same reason every other house result type in this codebase is (
 * `MachinePassResult`, `RunReviewSessionResult`): "print the within-band
 * verdict" must be a compile error on the `precedence-violated` arm, because
 * there is no verdict to trust there once precedence has failed.
 */
export type LabelReportOutcome =
  | {
      readonly verdict: 'ok'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: Extract<BandPrecedence, { status: 'ok' }>
      readonly partial: false
    }
  | {
      readonly verdict: 'partial'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: Extract<BandPrecedence, { status: 'ok' }>
      readonly provenanceN: number
    }
  | {
      readonly verdict: 'out-of-band'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: Extract<BandPrecedence, { status: 'ok' }>
      readonly partial: false
    }
  | {
      readonly verdict: 'precedence-violated'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: Extract<BandPrecedence, { status: 'violated' }>
    }
  | {
      readonly verdict: 'precedence-indeterminate'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: Extract<BandPrecedence, { status: 'indeterminate' }>
    }
  | {
      readonly verdict: 'sample-not-verified'
      readonly labelSetId: LabelSetId
      readonly report: LabelReport
      readonly precedence: BandPrecedence
      readonly reason: string
    }

/**
 * Runs `label report`: loads the committed band, runs all four checks, builds
 * the underlying `LabelReport` via `buildLabelReport`, and returns a single
 * `LabelReportOutcome` the CLI maps to an exit code and hands to
 * `renderLabelReport`.
 *
 * CHECK ORDER MATTERS. Check 1 (band absent) and Check 2 (arithmetic drift)
 * both throw `FatalError` — there is no report to build at all if the band
 * file is missing or lying about its own arithmetic, so both run BEFORE
 * `buildLabelReport` is ever called. Check 3 (sample identity) and Check 4
 * (precedence) both produce a VERDICT rather than throwing (aside from a
 * genuine mismatch, which is a real invariant violation, not merely
 * "unverifiable") — `--in` absent and precedence indeterminate are expected,
 * survivable outcomes an operator will see constantly during a multi-day
 * labeling task, not bugs.
 *
 * `machineLabeler` is derived from `record.provenance.runner.modelRequested`
 * as `machine:${modelRequested}` — the exact vocabulary `toLabelerRows`
 * (`machine-pass.ts`) would have written, HAD `runMachinePass` ever called
 * `labels.upsertLabel` for machine rows. It does not (ateam-06m owns that
 * backfill), so `buildLabelReport`'s `agreement` will read `comparedCount: 0`
 * for every real run today — not a bug in THIS function, but a fact worth
 * naming explicitly in the rendering rather than leaving to a bare "kappa
 * 0.00", which `renderLabelReport`'s doc comment explains reads as "the
 * machine disagreed with everything" when the true story is "no machine rows
 * exist to compare against."
 */
export function runLabelReport(deps: ReportDeps, options: ReportOptions): LabelReportOutcome {
  // CHECK 1 — band absent.
  if (options.bandJson === null) {
    throw new FatalError(
      'io-failure',
      'criterion 4 step 3 requires the feedback-rate band to be computed and committed to ' +
        'docs/protocols/criterion-4-band.json before the first hand label — no band file was found. ' +
        'Run `label machine-pass` and commit the band it writes before running `label report`.',
    )
  }

  const record = parseFeedbackRateBandRecord(options.bandJson)

  // CHECK 2 — arithmetic drift.
  const drift = checkArithmeticDrift(record.band)
  if (drift !== null) {
    throw new FatalError(
      'invariant-violation',
      `criterion-4 band record's ${drift.field} does not match its own recomputation from the stored p ` +
        `(${String(record.band.p)}): stored ${String(drift.stored)}, recomputed ${String(drift.recomputed)} — ` +
        'the committed band has drifted from what computeFeedbackRateBand would produce for its own p',
    )
  }

  // CHECK 3 — labelSetId identity (always enforced), then sample bytes when --in was given.
  if (record.provenance.labelSetId !== options.labelSetId) {
    throw new FatalError(
      'invariant-violation',
      `criterion-4 band record was computed for label set ${String(record.provenance.labelSetId)}, ` +
        `but label report was invoked with --label-set ${String(options.labelSetId)} — ` +
        "a band computed against a different sample is not this measurement's pre-commitment",
    )
  }

  const sampleIdentity = checkSampleIdentity(
    deps.labels,
    options.labelSetId,
    record.provenance,
    options.sampleBytes,
  )

  const machineLabeler = `machine:${record.provenance.runner.modelRequested}` as const

  const report = buildLabelReport(deps.labels, options.labelSetId, record.band, machineLabeler)

  // CHECK 4 — precedence.
  const humanLabeledAtValues = deps.labels
    .labels(options.labelSetId, 'human')
    .map((row) => row.labeledAt)
  const precedence = checkBandPrecedence(deps.bandCommitTimestamp, humanLabeledAtValues)

  // VERDICT PRIORITY, and the ordering here is the whole point of the gate.
  //
  // `precedence-violated` OUTRANKS `sample-not-verified`, and that is not a
  // stylistic preference. `--in` is OPTIONAL by design (see
  // `ReportOptions.sampleBytes`), so the operator omitting it is the EXPECTED
  // invocation across a multi-day labeling task, not the exception. With the
  // opposite order, the most likely real-world run of this command reports
  // "SAMPLE NOT VERIFIED" and never once prints the words "precedence" or
  // "VIOLATED" — silently withholding the single determinate failure this
  // whole module exists to surface, in favour of a notice about a different
  // check entirely.
  //
  // The two findings are not even the same KIND. A violated precedence is
  // "we looked, and the gate failed": git-provable, unambiguous, and the
  // exact condition report-scoring.md:104's standing rule is written to
  // catch. An unverified sample is "we could not look." Reporting the second
  // while holding the first inverts this module's own cited principle
  // (`privacy-guard.mjs:263-264`) — and it inverts `verify-render.ts`'s
  // suppression ruling too, which suppresses WEAKER information under a
  // STRONGER finding, never the reverse.
  //
  // `precedence-indeterminate` stays BELOW `sample-not-verified`: both are
  // "could not look", and the sample one is directly actionable in a way the
  // git one is not — the operator fixes it by passing `--in`.
  if (precedence.status === 'violated') {
    return { verdict: 'precedence-violated', labelSetId: options.labelSetId, report, precedence }
  }
  if (sampleIdentity.status === 'indeterminate') {
    return {
      verdict: 'sample-not-verified',
      labelSetId: options.labelSetId,
      report,
      precedence,
      reason: sampleIdentity.reason,
    }
  }
  if (precedence.status === 'indeterminate') {
    return {
      verdict: 'precedence-indeterminate',
      labelSetId: options.labelSetId,
      report,
      precedence,
    }
  }

  // HAZARD B — partial sets. computeFeedbackRateBand's denominator is FIXED
  // at 200 regardless of provenance.n or the current human count
  // (agreement.ts:58's doc comment) — see this module's top-of-file comment
  // for the full argument. A within-band or out-of-band verdict is only
  // meaningful once the human set is as large as the band was sized for.
  if (report.humanBalance.total < record.provenance.n) {
    return {
      verdict: 'partial',
      labelSetId: options.labelSetId,
      report,
      precedence,
      provenanceN: record.provenance.n,
    }
  }

  if (!report.withinBand) {
    return {
      verdict: 'out-of-band',
      labelSetId: options.labelSetId,
      report,
      precedence,
      partial: false,
    }
  }

  return { verdict: 'ok', labelSetId: options.labelSetId, report, precedence, partial: false }
}

/**
 * Exit codes, per ateam-cim.46's design table. Written as SEPARATE `if`s
 * rather than one big boolean expression so each condition is independently
 * mutable and testable — a mutation that flips ONE condition's operator
 * should break exactly one test, not the whole function's control flow.
 *
 *   - within-band AND precedence ok AND not partial AND --in verified -> 0
 *   - out of band / precedence violated / precedence indeterminate /
 *     --in absent -> `EXIT_CHECK_FAILED` (3)
 *   - band absent / arithmetic drift / sample mismatch -> `FatalError` -> 1
 *     (thrown by `runLabelReport` itself, never reaches this function)
 */
export function reportExitCode(outcome: LabelReportOutcome): number {
  if (outcome.verdict === 'ok') return EXIT_OK
  if (outcome.verdict === 'partial') return EXIT_CHECK_FAILED
  if (outcome.verdict === 'out-of-band') return EXIT_CHECK_FAILED
  if (outcome.verdict === 'precedence-violated') return EXIT_CHECK_FAILED
  if (outcome.verdict === 'precedence-indeterminate') return EXIT_CHECK_FAILED
  // Only 'sample-not-verified' remains — `@typescript-eslint/no-unnecessary-
  // condition` correctly flags a redundant `if` here as always-true, since
  // LabelReportOutcome['verdict'] is exhaustively narrowed by the five checks
  // above. This return has no other member left to guard against; it is not
  // reachable via `tsc`'s narrowing for any OTHER verdict, which is the point
  // — a sixth verdict added to the union without a branch here becomes a
  // type error at this function, not a silent EXIT_CHECK_FAILED.
  return EXIT_CHECK_FAILED
}

function fmtPercent(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`
}

/**
 * Renders the class-balance and agreement sections shared by every verdict.
 * Extracted so `renderLabelReportText`'s per-verdict branches only differ in
 * the verdict line itself, never accidentally in how the shared numbers are
 * formatted.
 */
function renderSharedSections(report: LabelReport): string[] {
  const lines: string[] = []
  const balance = report.humanBalance
  lines.push(
    `Human labels: ${String(balance.total)} total, ${String(balance.feedbackCount)} feedback (${fmtPercent(balance.feedbackRate)})`,
  )

  if (report.agreement === null) {
    lines.push('Machine agreement: no machine pass has been recorded for this label set.')
  } else if (report.agreement.comparedCount === 0) {
    // NOT "kappa 0.00" — see this module's top-of-file comment. runMachinePass
    // never upserts machine label rows (ateam-06m owns that backfill), so
    // comparedCount is 0 for every real run today, and "kappa 0.00" reads as
    // "the machine disagreed with everything" when the true story is "there
    // are no machine rows in the store to compare against."
    lines.push('Machine agreement: no machine rows in the store — nothing to compare against.')
  } else {
    lines.push(
      `Machine agreement: ${String(report.agreement.comparedCount)} compared, ` +
        `${fmtPercent(report.agreement.agreementRate)} agreement, kappa ${report.agreement.kappa.toFixed(3)}`,
    )
  }

  return lines
}

/**
 * Text rendering. SUPPRESSES the within-band verdict on precedence failure or
 * a partial set — follows `verify-render.ts`'s suppression ruling exactly
 * (that module's top-of-file comment): a caveat sitting BESIDE a verdict is
 * something a skimming reader can choose not to read; REPLACING the verdict
 * removes that choice. Never suppresses in JSON — see `renderLabelReportJson`.
 */
function renderLabelReportText(outcome: LabelReportOutcome): string {
  const lines: string[] = [
    // The label set id is FIRST, and it is the id — not the row count. The
    // previous form read `label set ${humanBalance.total} human row(s)`,
    // which put a number that is NOT the id immediately after the words
    // "label set", so a reader scanning the header saw "label set 2" and had
    // every reason to read 2 as the id. This is the one identifier that pins
    // WHICH measurement a saved report describes; `label_sets` has no UNIQUE
    // on (seed, n, strategy), so twin same-seed draws are indistinguishable
    // by content and the id is the only thing telling them apart.
    `label report — label set ${String(outcome.labelSetId)}, ${String(outcome.report.humanBalance.total)} human row(s)`,
    '',
  ]
  lines.push(...renderSharedSections(outcome.report))
  lines.push('')

  switch (outcome.verdict) {
    case 'ok': {
      const band = outcome.report.band
      lines.push(
        `WITHIN BAND: observed rate ${fmtPercent(outcome.report.humanBalance.feedbackRate)} is within ` +
          `[${fmtPercent(band.lower)}, ${fmtPercent(band.upper)}] (p=${fmtPercent(band.p)}).`,
      )
      lines.push(
        `Precedence OK: band committed ${outcome.precedence.commitAt}, ` +
          `earliest hand label ${outcome.precedence.earliestLabeledAt}.`,
      )
      break
    }
    case 'out-of-band': {
      const band = outcome.report.band
      lines.push(
        `OUT OF BAND: observed rate ${fmtPercent(outcome.report.humanBalance.feedbackRate)} is outside ` +
          `[${fmtPercent(band.lower)}, ${fmtPercent(band.upper)}] (p=${fmtPercent(band.p)}).`,
      )
      lines.push(
        `Precedence OK: band committed ${outcome.precedence.commitAt}, ` +
          `earliest hand label ${outcome.precedence.earliestLabeledAt}.`,
      )
      break
    }
    case 'partial':
      // REPLACES the verdict — no "within band" or "out of band" text
      // appears anywhere on this arm, per HAZARD B's requirement.
      lines.push(
        `PARTIAL SET: ${String(outcome.report.humanBalance.total)} of ${String(outcome.provenanceN)} ` +
          'labels so far — the band is sized for a full 200-item set, so no within-band verdict is ' +
          'reported until the set is complete. Keep labeling.',
      )
      lines.push(
        `Precedence OK: band committed ${outcome.precedence.commitAt}, ` +
          `earliest hand label ${outcome.precedence.earliestLabeledAt}.`,
      )
      break
    case 'precedence-violated':
      // SUPPRESSED — no within-band text on this arm either.
      lines.push(
        `PRECEDENCE VIOLATED: the band was committed ${outcome.precedence.commitAt}, which does not ` +
          `strictly predate the earliest hand label at ${outcome.precedence.earliestLabeledAt}. ` +
          'The pre-commitment the standing rule requires does not hold for this measurement.',
      )
      break
    case 'precedence-indeterminate':
      lines.push(
        `PRECEDENCE INDETERMINATE: ${outcome.precedence.reason}. Could not confirm the band was ` +
          'committed before the first hand label.',
      )
      break
    case 'sample-not-verified':
      lines.push(`SAMPLE NOT VERIFIED: ${outcome.reason}`)
      break
  }

  return `${lines.join('\n')}\n`
}

/**
 * JSON rendering. NEVER suppresses — every field of `outcome` is carried
 * through, including on a precedence-violated or partial outcome, so a
 * machine consumer always has the full picture even where the text rendering
 * deliberately withholds the verdict from a human skimmer. Two renders of the
 * same `outcome` are byte-identical: `JSON.stringify` over a plain object with
 * no non-deterministic input (no `Date.now()`, no map iteration order) is
 * already stable here, so no `canonicalJson`-style sorting is needed the way
 * `verify-render.ts` needs it for a `Record` keyed by run-dependent data.
 */
function renderLabelReportJson(outcome: LabelReportOutcome): string {
  return `${JSON.stringify(outcome, null, 2)}\n`
}

export type ReportFormat = 'text' | 'json'

/**
 * Renders a `LabelReportOutcome` as text (human) or JSON (machine). See this
 * module's top-of-file comment and `renderLabelReportText`'s doc comment for
 * the suppression ruling this function's two branches deliberately diverge on.
 */
export function renderLabelReport(outcome: LabelReportOutcome, format: ReportFormat): string {
  if (format === 'json') return renderLabelReportJson(outcome)
  return renderLabelReportText(outcome)
}
