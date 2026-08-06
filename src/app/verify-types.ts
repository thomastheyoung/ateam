import type { Logger } from '../domain/logging.ts'
import type { DirEntry, FileStats } from '../corpus/fs.ts'

/**
 * The type surface for `corpus verify`, the M0 reconciliation harness.
 *
 * `corpus verify` exists because fixtures prove the code does what its
 * author thinks, not that what the author thinks matches the real corpus
 * (spec:335). This module is types only — the closed check set, the result
 * algebra every check reports through, and the dependency seam the harness
 * is injected with. The eight checks themselves (`runVerify` and its
 * per-check implementations) are W3a's job, not this file's — see the task
 * boundary in `ateam-cim.20`.
 *
 * Everything below exists to protect ONE property: `corpus verify` must
 * "share no code with the production path" (spec:334, spec:337). A harness
 * that reused `openStore` or `QueryApi` to check the numbers `openStore` and
 * `QueryApi` produced would be checking its own arithmetic against itself —
 * correction 14 (spec:487) names this directly: importing `openStore` "would
 * share the entire query layer with the thing being checked." `VerifyDeps`
 * below makes that a type guarantee rather than a discipline every future
 * editor has to remember.
 */

// ---------------------------------------------------------------------------
// CheckId — the closed check set
// ---------------------------------------------------------------------------

/**
 * The ten reconciliation checks, closed by construction (see `CHECK_SPECS`'s
 * exhaustiveness witness below — this union cannot silently grow a member
 * that `CHECK_SPECS` does not also carry).
 *
 * This is TEN ids for the spec's EIGHT table rows (spec:339-348). The spec's
 * row 1 — "File/session/project counts vs `find`, ±1%" — is split into three:
 * `find-agreement-files`, `find-agreement-sessions`, `find-agreement-projects`.
 * One tolerance cannot serve three scales. Files sees `±1%` explicitly in the
 * spec text, and that number is a genuine RACE tolerance — the corpus is live
 * (correction-free reading of "the real corpus is private and mutable",
 * spec:312), so a session file can be written between the `find` pass and the
 * scan pass, and ±1% absorbs that without masking a real miscount. Sessions
 * and projects do not have that excuse: a session either has a directory
 * entry or it does not, mid-write files do not fabricate whole new session or
 * project directories at any rate that would explain a 1% gap, so those two
 * are held to EXACT equality. Folding all three into one row with one
 * tolerance would let a real off-by-N in project counting hide inside the
 * files check's race allowance.
 */
export type CheckId =
  | 'find-agreement-files'
  | 'find-agreement-sessions'
  | 'find-agreement-projects'
  | 'human-rate-band'
  | 'independent-filter'
  | 'token-sums'
  | 'branch-liveness'
  | 'cache-read-ratio'
  | 'schema-rejection-rate'
  | 'double-scan-identity'

/**
 * What kind of computation backs a check's verdict. This field is an honesty
 * signal, not decoration — spec:354 is explicit that the harness does NOT
 * catch everything ("it does not catch both implementations sharing a
 * misreading of this spec"), and closing M0 believing ten independent
 * reconciliations passed — when five ran a genuine second computation, one
 * ran half of one, and four are production agreeing with itself — would
 * overstate the confidence M0's exit criteria are supposed to earn.
 *
 * - `'independent'` — a genuine second computation, built without importing
 *   the production query layer, whose agreement with the piped
 *   `corpus stats --json` is real evidence. Five checks qualify:
 *   `find-agreement-files`, `find-agreement-projects` (both re-derived from
 *   `listDir`, never from the store), `human-rate-band` (an independently
 *   computed rate compared against a pre-committed statistical band, not
 *   against the production number at all), `independent-filter` (spec:343's
 *   ~10-line reimplementation, no Zod), and `token-sums` (spec:344's `jq`-style
 *   four-way sum over raw files vs the SQL aggregate).
 * - `'self-assert'` — the check reads a value the production path already
 *   computed and asserts a property of THAT value, with no second
 *   computation behind it. `find-agreement-sessions` and `branch-liveness`
 *   assert facts about numbers `corpus stats --json` already reported
 *   (session count, `abandonedPrompts > 0`); `double-scan-identity` compares
 *   two `corpus stats --json` snapshots against EACH OTHER, which proves
 *   idempotency but not correctness — two runs of the same bug still agree
 *   with each other. All three are real checks worth running, but none of
 *   them is the "share no code with the production path" evidence spec:337
 *   asks for.
 * - `'mixed'` — one term of the comparison is independent and the other is
 *   production's own number. `schema-rejection-rate` is the sole member, and
 *   it is mixed for a reason specific to how it had to be built rather than
 *   by choice: the spec's row (:347) asks for a rate "of PARSED lines", and
 *   that denominator does not exist anywhere in the database. `finishRun`
 *   discards its entire `ScanSummary` (store/db.ts, the `_summary`
 *   parameter), so no lines-parsed count is persisted, computed, or
 *   recoverable from any other stored number. Verify therefore supplies the
 *   DENOMINATOR itself, counting JSON-parsed lines during the raw pass it
 *   already performs for `independent-filter`, while the NUMERATOR
 *   (`schema-mismatch` anomalies) still comes from the store.
 *
 *   Calling that `'self-assert'` would understate it — half a second
 *   computation genuinely ran — and calling it `'independent'` would
 *   overstate it, since a store that under-counts its own schema rejections
 *   makes the rate read low with nothing here to notice. `'mixed'` is the
 *   only label that leaves the M0 reader with an accurate picture, which is
 *   this field's entire job. See `ateam-cim.23` for the persisted-denominator
 *   work that would let this become genuinely independent.
 * - `'reported'` — not gated at all; the check surfaces a number for a human
 *   to read rather than passing or failing a threshold. `cache-read-ratio`
 *   is the one member: spec:346 gives a strict inequality
 *   (`cache_read total > input total`) with no tolerance and no reference
 *   value to compute independently, so there is nothing to fail against
 *   except a single number already in `corpus stats --json`.
 */
export type CheckKind = 'independent' | 'self-assert' | 'mixed' | 'reported'

/** One `CHECK_SPECS` entry: identity, human-readable title, honesty tag, and spec provenance. */
export interface CheckSpec {
  readonly id: CheckId
  readonly title: string
  readonly kind: CheckKind
  /** Line (or line range) in `docs/specs/m0-corpus-seed-fingerprint.md` this check transcribes. */
  readonly specLine: string
}

/**
 * One entry per `CheckId`, in the spec's table order (rows 1-8, with row 1's
 * split kept adjacent). This is the single place that names every check —
 * `runVerify` (W3a) is expected to iterate this tuple rather than hand-roll
 * its own list, so a check added here is a check `runVerify` sees for free.
 */
export const CHECK_SPECS = [
  {
    id: 'find-agreement-files',
    title: 'File count vs `find`',
    kind: 'independent',
    specLine: '341',
  },
  {
    id: 'find-agreement-sessions',
    title: 'Session count self-assertion',
    kind: 'self-assert',
    specLine: '341',
  },
  {
    id: 'find-agreement-projects',
    title: 'Project count vs `find`',
    kind: 'independent',
    specLine: '341',
  },
  {
    id: 'human-rate-band',
    title: 'Human-prompt share of depth-1 user records within [2%, 8%]',
    kind: 'independent',
    specLine: '342',
  },
  {
    id: 'independent-filter',
    title: 'Independent ~10-line filter reimplementation matches exactly',
    kind: 'independent',
    specLine: '343',
  },
  {
    id: 'token-sums',
    title: 'Four-way token sums vs SQL aggregates, integer-exact',
    kind: 'independent',
    specLine: '344',
  },
  {
    id: 'branch-liveness',
    title: 'Abandoned-branch prompt count > 0',
    kind: 'self-assert',
    specLine: '345',
  },
  {
    id: 'cache-read-ratio',
    title: 'cache_read total > input total',
    kind: 'reported',
    specLine: '346',
  },
  {
    id: 'schema-rejection-rate',
    title: 'Schema-rejection rate < 0.1% of parsed lines',
    // Numerator from the store, denominator from verify's own raw pass — see
    // `CheckKind`'s `'mixed'` entry for why that split exists and why neither
    // of the neighbouring labels would be honest about it.
    kind: 'mixed',
    specLine: '347',
  },
  {
    id: 'double-scan-identity',
    title: 'Double-scan row-count identity',
    kind: 'self-assert',
    specLine: '348',
  },
] as const satisfies readonly CheckSpec[]

/**
 * `satisfies readonly CheckSpec[]` above checks only ONE direction: every
 * entry in `CHECK_SPECS` has an `id` that IS a valid `CheckId`. It does NOT
 * check the direction that matters here — that every `CheckId` APPEARS as
 * some entry's `id` — because a `satisfies` clause constrains the literal
 * being checked, not the union it is checked against. An eleventh `CheckId`
 * added to the union above would silently leave this tuple at ten entries
 * and `tsc` would not object. See `stats.ts:46-54`'s identical argument for
 * `ALL_ANOMALY_KINDS`, which this witness adapts.
 *
 * The adaptation: `stats.ts`'s tuple holds bare strings, so its witness
 * checks `AnomalyKind extends (typeof ALL_ANOMALY_KINDS)[number]` directly.
 * Here the tuple holds OBJECTS — `{ id, title, kind, specLine }` — so the
 * witness has to run against the PROJECTED id union,
 * `(typeof CHECK_SPECS)[number]['id']`, not against `typeof CHECK_SPECS`
 * itself. Indexing with `['id']` distributes over the tuple's element union
 * and yields exactly the union of ids present, which is the thing `CheckId`
 * needs to extend.
 */
type AllChecksCovered = CheckId extends (typeof CHECK_SPECS)[number]['id']
  ? true
  : { readonly ADD_THE_MISSING_CHECK_TO_CHECK_SPECS: never }

// Assigning `true` to a binding typed `AllChecksCovered` is the actual check:
// it only compiles when the conditional above resolved to `true`, i.e. when
// every `CheckId` is present as some `CHECK_SPECS` entry's `id`. A missing
// check makes the type the unsatisfiable object above, and `true` is not
// assignable to it — a `tsc` error at THIS line, naming this file, is what an
// eleventh check with no `CHECK_SPECS` entry now produces. `void` discards
// the value without keeping an unused binding around for `noUnusedLocals` to
// flag.
void (true satisfies AllChecksCovered)

// ---------------------------------------------------------------------------
// Measurement — what a check actually computed
// ---------------------------------------------------------------------------

/** A value expected to fall within an inclusive [lo, hi] band. `human-rate-band`'s shape. */
export interface BandMeasurement {
  readonly kind: 'band'
  readonly value: number
  readonly lo: number
  readonly hi: number
}

/**
 * An observed value compared against a reference within a tolerance
 * FRACTION (not an absolute count) — `find-agreement-files`'s ±1% shape,
 * where the race between `find` and a live-mutating corpus means the
 * tolerance has to scale with corpus size, not be a fixed integer slop.
 */
export interface RelativeMeasurement {
  readonly kind: 'relative'
  readonly observed: number
  readonly reference: number
  readonly toleranceFraction: number
}

/** An observed value that must equal a reference exactly — `token-sums`, `find-agreement-sessions`. */
export interface ExactMeasurement {
  readonly kind: 'exact'
  readonly observed: number
  readonly reference: number
}

/**
 * An inequality between a value and a bound — `cache-read-ratio`'s
 * `cache_read > input`, `branch-liveness`'s `abandonedPrompts > 0`,
 * `schema-rejection-rate`'s `< 0.1%`. `comparator` names which direction so a
 * renderer can print `>` / `>=` / `<` / `<=` instead of the caller having to
 * infer it from which of `value`/`bound` is larger.
 */
export interface ThresholdMeasurement {
  readonly kind: 'threshold'
  readonly value: number
  readonly bound: number
  readonly comparator: '>' | '>=' | '<' | '<='
}

/**
 * Two SETS compared, for `independent-filter` (spec:343). This exists as its
 * own variant, distinct from `exact`, because check 3 compares UUID SETS, not
 * counts: a count-only comparison passes on OFFSETTING errors — one record
 * spuriously included, another wrongly excluded, net count unchanged — which
 * is exactly the silent-agreement case this check exists to catch. Its
 * diagnostic value is in WHICH records disagreed, not just how many.
 *
 * `missingFromA` / `missingFromB` carry only a BOUNDED SAMPLE of the
 * differing uuids (ten, matching the "say 10" instruction this module was
 * built against) alongside the FULL counts — `missingFromACount` /
 * `missingFromBCount` — separately. A catastrophic mismatch (a broken filter
 * disagreeing on thousands of records) must not print thousands of uuids
 * into a report meant to be human-read, but the reader still needs the true
 * scale of the disagreement, which the sample arrays alone cannot convey
 * once they are capped.
 */
export interface SetDifferenceMeasurement {
  readonly kind: 'setDifference'
  readonly countA: number
  readonly countB: number
  /** Present in A, absent from B. Capped at ten entries — see the interface doc comment. */
  readonly missingFromB: readonly string[]
  readonly missingFromBCount: number
  /** Present in B, absent from A. Capped at ten entries — see the interface doc comment. */
  readonly missingFromA: readonly string[]
  readonly missingFromACount: number
}

/**
 * What a check computed, independent of whether it passed. Five variants,
 * one per shape of comparison the eight spec-table checks actually make —
 * see each check's spec row (spec:339-348) for which variant it produces.
 */
export type Measurement =
  | BandMeasurement
  | RelativeMeasurement
  | ExactMeasurement
  | ThresholdMeasurement
  | SetDifferenceMeasurement

// ---------------------------------------------------------------------------
// CheckOutcome — the verdict union
// ---------------------------------------------------------------------------

/**
 * The per-check verdict. THREE variants, not two — `indeterminate` is not a
 * subspecies of `fail`, it is a distinct thing a trustworthy harness must be
 * able to say.
 *
 * `fail` carries `diagnosis` AND `likelyCause` as REQUIRED fields, so "failed
 * but carries no diagnostic" is unrepresentable — a check implementation
 * cannot report `status: 'fail'` and stop there; the type forces it to say
 * what disagreed and why that disagreement is plausible. `likelyCause`
 * specifically transcribes the spec table's second column — "The failure it
 * catches" (spec:339-348) — into the type system: `find-agreement-files`'s
 * `likelyCause` on a real failure should read like "missed files, wrong glob
 * depth" (spec:341), not a generic "values did not match."
 *
 * `indeterminate` is the third verdict, and it exists for the same reason
 * `StatsMeta.walkAnomalyCounts` is optional in `stats.ts` and
 * `renderJson`'s `anomalyMeasured` map exists at all (`stats.ts:398-409`
 * — "cim.10 honesty signal"): a 0 that means "confirmed zero" and a 0 that
 * means "never had a chance to count" must be distinguishable, or a reader
 * two months from now cannot tell a clean pass from a check that silently
 * never ran. Check 7 (`schema-rejection-rate`) is the concrete case —
 * spec:487 makes `corpus verify` consume `corpus stats --json` over a pipe
 * rather than a live `Store`, and a `--full` scan's stats snapshot may not
 * carry the per-line schema-rejection counts this check needs at all. Forcing
 * that into `fail` would claim a measurement that never happened, which is
 * worse than not measuring — a `fail` reads as "I checked, and it's wrong,"
 * not "I could not check." Both required fields (`reason`, `missing`) exist
 * for the same reason `fail`'s two fields do: an `indeterminate` with no
 * `missing` field tells a reader nothing about what to go compute by hand.
 */
export type CheckOutcome =
  | {
      readonly status: 'pass'
      readonly measurement: Measurement
    }
  | {
      readonly status: 'fail'
      readonly measurement: Measurement
      readonly diagnosis: string
      readonly likelyCause: string
    }
  | {
      readonly status: 'indeterminate'
      readonly reason: string
      readonly missing: string
    }

// ---------------------------------------------------------------------------
// VerifyDeps — the injected seam
// ---------------------------------------------------------------------------

/**
 * The dependencies `runVerify` (W3a) is injected with. Narrowed the way
 * `ScanSink` is narrowed from `Store` (`scan.ts:44-57`, and see that file's
 * module comment for why `close` is deliberately ABSENT rather than merely
 * unused) — but the move here is stronger than `ScanSink`'s. `ScanSink` omits
 * one method from an otherwise-real store surface; `VerifyDeps` omits the
 * STORE ENTIRELY. No `Store`, no `QueryApi`, no `openStore` return value is
 * REPRESENTABLE as a field on this interface, because spec:337 requires
 * `corpus verify` to "share no code with the production path," and
 * correction 14 (spec:487) is explicit that importing `openStore` "would
 * share the entire query layer with the thing being checked" — reconciling a
 * number against itself is not reconciliation. A discipline of "don't import
 * `openStore` here" is one bad merge away from silently failing; a type that
 * cannot HOLD an `openStore` result is not.
 *
 * `statsJson` / `statsJsonB: string`, not a parsed `CorpusStats` object, and
 * not a callback that fetches one. Correction 14 (spec:487) is specific about
 * the shape: "piping `corpus stats --json` into a separate process is the
 * only shape where 'shares no code' is literally true." Accepting the raw
 * JSON string here — produced by an actual `corpus stats --json` child
 * process, piped in by the CLI — keeps that boundary a process boundary, not
 * merely a module boundary a future refactor could quietly collapse by
 * importing `renderStats` or `computeCorpusStats` and skipping the pipe.
 * Parsing `statsJson` into whatever shape a check needs is this module's or
 * W3a's job; this interface only guarantees the CLI handed over untyped text,
 * not a live store handle.
 *
 * RECONCILIATION NOTE (W3a, ateam-cim.20): this interface originally declared
 * `listDir(path): readonly string[]` and `readFile(path): string` — a shape
 * this file's own author chose to keep `runVerifyIndependent`'s production
 * line-splitter reasoning (below) in mind, but which turned out not to be
 * enough to actually DRIVE `runVerifyIndependent` (`verify-independent.ts`),
 * built concurrently against `VerifyIndependentDeps`: `listDir` returning
 * `readonly DirEntry[]` (directory/file kind, not just names — the walk needs
 * to know which children to recurse into), `statFile` (mutation detection —
 * see below), and `readFileBytes` returning `Buffer` (whole-file reads, split
 * by verify's own `splitIntoLines`, not `String.prototype.split`, which
 * mis-handles embedded `\r` differently — see that module's CRLF test). Three
 * fields were missing or mistyped for the one caller this interface exists to
 * serve. Reconciled by adopting `VerifyIndependentDeps`'s three operations
 * verbatim, matching `src/corpus/fs.ts`'s real exports structurally, and
 * deleting the string-returning `listDir`/`readFile` pair entirely rather
 * than carrying both shapes side by side — two ways to read the same
 * filesystem is a seam a future edit can silently pick the wrong one from.
 *
 * `statFile` in particular is not optional polish. `runVerifyIndependent`
 * re-stats every file after reading it specifically to catch a corpus that
 * mutated mid-read — `fs.ts`'s `readFileBytes` silently truncates on a
 * concurrent shrink, so a mutation that survives undetected can make BOTH
 * production and verify read the same truncated bytes and agree on a wrong
 * answer (`verify-independent.ts`'s own doc comment on `MutatedFile`). A
 * `VerifyDeps` with no `statFile` cannot wire that detection at all — the
 * check would have compiled, wired incorrectly, and silently produced a
 * `VerifyIndependentResult.mutatedFiles` that is permanently empty, with
 * nothing in the type system to notice. `RunInvalidityReason` below gains
 * `corpus-mutated-during-run` for exactly this signal, and it only has
 * something to feed it because `statFile` is here.
 *
 * `readFileBytes` returns `Buffer`, not `string`. The ORIGINAL shape's
 * argument — a `Buffer` return type "invites a check implementation to reach
 * for `src/corpus/lines.ts`" — does not actually hold: `verify-independent.ts`
 * already takes a whole-file `Buffer` and splits it with its OWN
 * `splitIntoLines`, never importing `corpus/lines.ts`'s streaming
 * `LineSplitter`. Independent checks (`independent-filter`, `token-sums`) are
 * specced as "~10-line reimplementation, raw `JSON.parse`, no Zod" (spec:343)
 * — that reimplementation is `splitIntoLines` plus `JSON.parse`, and it is
 * honest with a `Buffer` input precisely because it does not reuse the
 * production splitter regardless of which primitive type it starts from. What
 * a `string`-returning `readFile` actually cost was CRLF fidelity and the
 * mutation re-stat, not import discipline.
 *
 * No clock, no `now()`, anywhere on this interface or in any check's output.
 * A timestamp embedded in the verify report would break byte-comparability
 * of the evidence artifact the same way an unsorted key order would —
 * `canonical.ts`'s `canonicalJson` exists specifically so two runs over
 * unchanged input produce identical bytes, and criterion 3 ("scan run twice
 * produces identical row counts") extends naturally to "verify run twice
 * over the same stats snapshots produces an identical report." A `now()` in
 * this seam would make that comparison fail on wall-clock noise alone, for
 * every run, forever.
 */
export interface VerifyDeps {
  /** The piped `corpus stats --json` output. See the interface doc comment for why this is a raw string. */
  readonly statsJson: string
  /**
   * A SECOND `corpus stats --json` snapshot, for check 8
   * (`double-scan-identity`), which needs two independently-piped dumps to
   * compare — one `statsJson` field cannot hold both. `readonly statsJsonB:
   * string | undefined` rather than `statsJsonB?:` — required-but-possibly-
   * undefined, not optional — so that under `exactOptionalPropertyTypes` a
   * `VerifyDeps` literal MUST decide what to put here rather than being able
   * to omit the key silently. When `undefined` (the CLI was not given a
   * second snapshot), check 8 must return `indeterminate` with `reason` and
   * `missing` populated — never `pass`, because a check that "passed" without
   * ever comparing two runs would be exactly the vacuous-pass shape
   * `CorpusStats.lastScanRunId`'s own doc comment (`store/types.ts`) exists to
   * prevent, one level up: not two dumps of one state, but a check that never
   * received a second dump at all.
   */
  readonly statsJsonB: string | undefined
  /** Filesystem root the independent checks re-derive counts from — `~/.claude/projects/` in production. */
  readonly root: string
  /** The corpus reader's version stamp, carried alongside results the same way `stats.ts`'s `StatsMeta` carries it. */
  readonly readerVersion: string
  readonly ratesVersion: string
  readonly logger: Logger
  /** Independent directory listing — never `Store`-backed. Matches `corpus/fs.ts`'s `listDir` structurally. */
  listDir(path: string): readonly DirEntry[]
  /** Re-stats a file — the mutation-detection re-stat `runVerifyIndependent` needs. See the interface doc comment. */
  statFile(path: string): FileStats
  /** Reads a file's full contents as bytes. Returns `Buffer`, not `string` — see the interface doc comment. */
  readFileBytes(path: string): Buffer
}

// ---------------------------------------------------------------------------
// VerifyReport
// ---------------------------------------------------------------------------

/**
 * A precondition that, if violated, makes the whole run's evidence untrustworthy
 * regardless of what any individual check reported. Distinct from any single
 * check failing: these are properties of the INPUTS to verification, not of
 * a comparison verification performs.
 *
 * - `'reader-version-mismatch'` — the `corpus stats --json` snapshot(s) being
 *   reconciled were produced by a different reader version than the one
 *   running `corpus verify` now. A reader change between the two can itself
 *   be the source of any disagreement found, confounding every check's
 *   result with "did the reader change" rather than "is the reader correct."
 * - `'snapshots-not-distinct-runs'` — `double-scan-identity` requires two
 *   snapshots from two SEPARATE `corpus scan` invocations. Two `corpus
 *   stats --json` calls against one unchanged database both read the same
 *   row and will trivially agree, which proves nothing about idempotency —
 *   the check needs a rescan to have actually happened in between.
 * - `'stats-from-scan-trailing-render'` — `corpus stats --json` must come
 *   from a STANDALONE `corpus stats` invocation, not from `corpus scan`'s own
 *   trailing summary render. `StatsMeta.walkAnomalyCounts` (`stats.ts:18-31`)
 *   is populated differently in the two cases — a scan's trailing render has
 *   a live `ScanSummary` to merge walk-level anomalies from, a standalone
 *   `corpus stats` does not — so accepting the wrong one silently changes
 *   which anomaly counts are "confirmed zero" vs "unmeasured"
 *   (`stats.ts:152-160`'s cim.10 honesty signal) without any check noticing.
 * - `'corpus-mutated-during-run'` — `runVerifyIndependent`'s re-stat detected
 *   at least one file whose size or mtime changed between the read and the
 *   re-stat that followed it (`VerifyIndependentResult.mutatedFiles`,
 *   non-empty). This invalidates the RUN, not any one check: `fs.ts`'s
 *   `readFileBytes` silently truncates on a concurrent shrink, so a file that
 *   moved mid-read may have handed verify's independent pass bytes that
 *   differ from whatever production read when the corpus was scanned — every
 *   check that touched that file's numbers is now comparing against an
 *   unknown quantity, not a wrong one. Distinct from `fail`: a `fail` means
 *   "I compared two things and they disagree," and there is nothing to
 *   compare here — the corpus itself would not hold still long enough to be
 *   measured once.
 * - `'empty-corpus'` — the independent walk saw zero files
 *   (`VerifyIndependentResult.filesSeen === 0`). An empty corpus makes SIX
 *   checks report `pass` (`find-agreement-files`, `find-agreement-sessions`,
 *   `find-agreement-projects`, `independent-filter`, `token-sums`,
 *   `cache-read-ratio`) because each is a `0 === 0` comparison, and `0 === 0`
 *   is a legitimate exact match by every check's own arithmetic — nothing in
 *   any single check's logic is wrong. What is wrong is the PROVENANCE: an
 *   empty corpus means nothing was ever read, so six green verdicts would
 *   describe a run that touched no data, which is `docs/protocols/report-scoring.md:66-76`'s
 *   decoy-failure shape one level up — a gate a human can look past by
 *   reading verdicts instead of asking what produced them. This reason keys
 *   off `independent.filesSeen === 0` — the module's OWN walk, computed
 *   without importing the production query layer — and never off
 *   `stats.filesSeen`, the piped `corpus stats --json` snapshot: a stats
 *   snapshot that merely CLAIMS zero files against a real, non-empty corpus
 *   is a production bug, and conflating that with a genuinely empty corpus
 *   would let it escape as a shrug ("empty corpus") instead of failing check
 *   1a (`find-agreement-files`) the way a real miscount should.
 * - `'partial-store'` — the snapshot's `unfinishedScanRuns` is nonzero: some
 *   `corpus scan` wrote rows into the store that produced these numbers and
 *   died before `finishRun` (`ateam-2y8`). Every count in the snapshot is
 *   over a TRUNCATED load, so the checks do not merely risk being wrong —
 *   they are wrong in a KNOWN direction, and worse, each invents a LOCAL
 *   explanation for one GLOBAL cause. Measured on the store that filed this
 *   issue (433 of 2,863 files loaded), three checks failed and all three
 *   diagnoses were false leads: `session-count` blamed "the file_id UNIQUE /
 *   markFileParsed transaction invariant broke", `independent-filter` blamed
 *   "a Zod .default() silently rewriting a field", and `token-sums` blamed
 *   "missed files, double-counting on rescan, or a dropped column". Three
 *   engineers sent after three bugs that do not exist, by a harness whose
 *   entire purpose is falsifiable numbers. Hence run-level invalidity rather
 *   than per-check `indeterminate`: the premise under which every check was
 *   computed is void, and saying that ONCE, up front, is the honest report.
 *
 *   READS THE SNAPSHOT, unlike `'empty-corpus'` above, which deliberately
 *   keys off the INDEPENDENT walk so a lying snapshot fails a check instead
 *   of excusing itself. The asymmetry is correct and forced: "did the scan
 *   that produced these numbers finish" is a fact about the PRODUCER's run
 *   history, and verify never opens a store (cli/corpus.ts's no-`openStore`
 *   ruling, spec correction 14), so no independent walk can observe it —
 *   there is no filesystem evidence of a `scan_runs` row. The trust this
 *   places in the snapshot is also the safe direction: the field can only
 *   cause verify to REFUSE to conclude, never to conclude something false. A
 *   snapshot that lies by understating it merely returns today's behaviour.
 */
export type RunInvalidityReason =
  | 'reader-version-mismatch'
  | 'snapshots-not-distinct-runs'
  | 'stats-from-scan-trailing-render'
  | 'corpus-mutated-during-run'
  | 'empty-corpus'
  | 'partial-store'

/**
 * A run-invalidity finding: which precondition failed, and a human-readable
 * detail naming the specific values that violated it (e.g. the two reader
 * version strings that disagreed).
 */
export interface RunInvalidity {
  readonly reason: RunInvalidityReason
  readonly detail: string
}

/**
 * The full output of one `corpus verify` run.
 *
 * Run-invalidity is a FIRST-CLASS outcome, not folded into the per-check
 * results — `invalidity` is a separate, always-present array (empty when the
 * run's preconditions held). A harness whose entire job is producing
 * trustworthy evidence for closing M0 has to be able to say "I cannot tell
 * you," at the level of the WHOLE RUN, distinctly from any individual check
 * saying `indeterminate` about itself. A non-empty `invalidity` means every
 * `checks` entry underneath it is suspect for the same reason, and a
 * renderer (W3b) is expected to surface that ahead of, not mixed into, the
 * per-check table — the M0 exit criteria should never be satisfied by a
 * report whose invalidity array is non-empty, no matter how many individual
 * checks read `pass`.
 *
 * `checks` is keyed by `CheckId` rather than shaped as an array so that a
 * consumer can address `report.checks['token-sums']` directly, and so that
 * "every `CheckId` has an entry" is closer to being a static property than it
 * would be over an array a check implementation might forget to push into —
 * `Record<CheckId, CheckOutcome>` at least makes a missing key a type error
 * at every construction site, even though (per `noUncheckedIndexedAccess`) it
 * still reads back as possibly-undefined at lookup sites, which is correct:
 * the type system cannot know W3a's `runVerify` actually populated all ten.
 */
export interface VerifyReport {
  readonly readerVersion: string
  readonly ratesVersion: string
  readonly invalidity: readonly RunInvalidity[]
  readonly checks: Readonly<Record<CheckId, CheckOutcome>>
}
