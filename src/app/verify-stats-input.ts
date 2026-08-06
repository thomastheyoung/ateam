import { z } from 'zod'
// TYPE-ONLY, and that is the whole reason it is allowed here. Spec correction
// 14 forbids this module importing `openStore` — a RUNTIME dependency that
// would defeat the independence `corpus verify` exists to provide. `import
// type` erases at compile time and adds no runtime coupling whatsoever; it
// buys the exhaustiveness witness below, which is the only thing standing
// between a new `AnomalyKind` and being silently stripped from every admitted
// snapshot. `src/app/stats.ts`, this module's sibling and the producer whose
// output it validates, imports the same type the same way.
import type { AnomalyKind } from '../domain/index.ts'

/**
 * The admission gate for `corpus verify`.
 *
 * `corpus verify` does not import `openStore` and call `corpusStats()`
 * directly — the spec (docs/specs/m0-corpus-seed-fingerprint.md:487) requires
 * its second computation to "share no code with the production path", and
 * calling `corpusStats()` in-process would share the entire query layer with
 * the thing being checked. So the shape is `ateam corpus stats --json |
 * ateam corpus verify`: two separate processes, connected only by a pipe of
 * bytes. This module is what stands on the reading end of that pipe. It
 * validates and admits the JSON; it does not read stdin itself (the CLI owns
 * I/O — see the constraints on this file) and it does not run any of the
 * eight checks (that is `ateam-cim.20`'s `runVerify`).
 *
 * THE TRUST RULING — read this before touching a `parse`/`safeParse` call
 * anywhere below.
 *
 * ADR-0004's rule is "`safeParse` for corpus bytes, `parse` for our bytes",
 * on the theory that a Zod failure on our own JSON means an invariant we
 * control broke, which is fatal by construction. It would be tempting to
 * apply that here: `renderJson` in `src/app/stats.ts` is OUR code, so surely
 * its output is "our bytes"?
 *
 * That reasoning is wrong for this module specifically, and the reason is
 * structural, not stylistic. The invariant ADR-0004's rule protects is "this
 * BINARY's own serializer matches this BINARY's own deserializer" — the two
 * halves are compiled from the same source, in the same process, and a
 * mismatch between them really would be a defect in code we own. But the
 * bytes arriving on this module's stdin were not necessarily produced by
 * this binary. They were produced by whatever binary the user piped from —
 * which may be an older or newer build, on a different machine, days apart.
 * The payload admits this about itself: it carries `readerVersion` and
 * `ratesVersion` fields, and those fields exist for no reason OTHER than
 * that producer and reader may disagree. A shape that documents its own
 * possible divergence from the reader is, by definition, not "our bytes" in
 * the sense the ADR means.
 *
 * The sharper argument: the entire PURPOSE of `corpus verify` is to audit
 * the production path — to catch the case where `corpus stats` quietly
 * computed something wrong. If this module used `parse` and treated a
 * malformed payload as a fatal invariant violation (`FatalError`,
 * uncaught, process exits 1 with a stack trace), it would be trusting the
 * one artifact it exists to distrust. A `corpus stats --json` dump from a
 * binary with a real bug in `renderJson` is exactly the input this module
 * must be able to look at, calmly, and say "that's wrong" about — not the
 * input it crashes on. So every parse in this module is `safeParse`, and a
 * malformed payload is a diagnosable input problem — a value in the return
 * type below — never a thrown `FatalError('our-schema-violation')`.
 *
 * TWO-STAGE PARSE
 *
 * Stage 1 parses only `{ readerVersion, ratesVersion }`, as a `looseObject`
 * that ignores every other field. This has to succeed even for a payload
 * this binary cannot otherwise understand — a FUTURE binary may add fields
 * today's body schema would reject, and the whole point of checking versions
 * first is to let verify report "produced by reader version 2, I am version
 * 1" instead of a field-level Zod error whose message buries that fact under
 * unrelated noise. Stage 2 — the full body schema — runs only once the
 * versions are confirmed to match, via `safeParse`, and its failure is
 * reported as `invalid-body`, distinct from both "not JSON" and "wrong
 * version".
 */

// ---------------------------------------------------------------------------
// Envelope — stage 1
// ---------------------------------------------------------------------------

const Envelope = z.looseObject({
  readerVersion: z.string(),
  ratesVersion: z.string(),
})

// ---------------------------------------------------------------------------
// Body — stage 2. Mirrors exactly what `renderJson` emits (src/app/stats.ts:384-412).
// ---------------------------------------------------------------------------

/**
 * `z.number().int().nonnegative()` for every count. `looseObject` forgives an
 * unrecognised FIELD — a newer producer's business — but a negative
 * `filesSeen` is not a version skew, it is a real defect in whatever produced
 * the payload, and field-level tightness is what turns that into an
 * `invalid-body` result instead of a check further down silently computing a
 * nonsense ratio from it.
 */
const NonNegativeInt = z.number().int().nonnegative()

const TokenUsageSchema = z.looseObject({
  input: NonNegativeInt,
  output: NonNegativeInt,
  cacheCreation: NonNegativeInt,
  cacheRead: NonNegativeInt,
})

const ModelUsageSchema = z.looseObject({
  model: z.string(),
  turns: NonNegativeInt,
  usage: TokenUsageSchema,
  // Not `NonNegativeInt`: `billableEquivalent` is a weighted sum of the four
  // usage fields (ADR-0004's tokens.ts formula) and therefore a float, not a
  // count.
  billableEquivalent: z.number().nonnegative(),
})

const BranchStatsSchema = z.looseObject({
  sessionsWithBranches: NonNegativeInt,
  abandonedPrompts: NonNegativeInt,
  finalPathPrompts: NonNegativeInt,
})

const RejectionByFieldSchema = z.looseObject({
  field: z.string(),
  count: NonNegativeInt,
})

/**
 * Every `AnomalyKind` key, spelled out as a tuple — matching the posture of
 * `ALL_ANOMALY_KINDS` in `src/app/stats.ts`, which this schema is verifying
 * the OUTPUT of. This module may not import `domain/corpus.ts`'s
 * `AnomalyKind` union to build an exhaustiveness witness the way `stats.ts`
 * does, because zod's `z.record` with a literal-union key schema needs the
 * union's members enumerated as literals regardless.
 *
 * THE ARGUMENT AGAINST A SECOND WITNESS WAS WRONG, and `ateam-sns` proved it
 * in the most expensive way available. This comment previously read: "a
 * second witness duplicating `stats.ts`'s would just be a second place for
 * the same nine strings to drift out of sync… hand-kept in sync by a human
 * reading both files side by side." Adding `cross-file-uuid` to `AnomalyKind`
 * failed `tsc` in `stats.ts` (which has a witness) and in three dense record
 * literals — and did NOT fail here, because this list is a bare `as const`
 * with no link to the union at all.
 *
 * The damage that silence does is specific and severe: `StatsBody` is a
 * `looseObject`, but `AnomalyCountsSchema` below is a strict `z.object`,
 * which STRIPS unknown keys. So a kind missing from this list is not merely
 * unvalidated — it is deleted from every snapshot `corpus verify` admits.
 * The live corpus reports `cross-file-uuid: 132`; verify would have read 0,
 * silently, with nothing to catch it. That is the confident-wrong-number
 * failure this file's own `cim.10` comment warns about, arriving through the
 * one list that had no compile-time guard.
 *
 * Two lists is the cost of zod needing literals. Two lists WITHOUT a witness
 * is not a simplification, it is an unenforced comment. The witness below is
 * what makes "hand-kept in sync" true rather than aspirational.
 */
const ANOMALY_KIND_KEYS = [
  'corrupt-line',
  'unknown-record-type',
  'schema-mismatch',
  'missing-leaf',
  'orphan-record',
  'cycle',
  'duplicate-uuid',
  'unexpected-depth',
  'multiple-session-ids',
  'cross-file-uuid',
] as const satisfies readonly AnomalyKind[]

// The direction that matters, mirroring `stats.ts`'s witness: does every
// `AnomalyKind` appear in the tuple above? `satisfies` alone only checks the
// converse (every tuple member is a valid kind), which a missing kind passes.
// A kind added to the union without being added here fails `tsc` at THIS
// line rather than silently vanishing from admitted snapshots.
type AllKindsCoveredHere = AnomalyKind extends (typeof ANOMALY_KIND_KEYS)[number]
  ? true
  : { readonly ADD_THE_MISSING_KIND_TO_ANOMALY_KIND_KEYS: never }
void (true satisfies AllKindsCoveredHere)

const AnomalyCountsSchema = z.object(
  Object.fromEntries(ANOMALY_KIND_KEYS.map((k) => [k, NonNegativeInt])) as Record<
    (typeof ANOMALY_KIND_KEYS)[number],
    typeof NonNegativeInt
  >,
)

const AnomalyMeasuredSchema = z.object(
  Object.fromEntries(ANOMALY_KIND_KEYS.map((k) => [k, z.boolean()])) as Record<
    (typeof ANOMALY_KIND_KEYS)[number],
    z.ZodBoolean
  >,
)

const StatsBody = z.looseObject({
  readerVersion: z.string(),
  ratesVersion: z.string(),
  // check-8 fence, added in commit e92475c (src/store/types.ts's
  // `CorpusStats.lastScanRunId` doc comment). `null` is a meaningful state
  // — "this store has never completed a scan" — not the absence of a field,
  // so both are `.nullable()` rather than `.optional()`: an OMITTED field
  // would pass a looseObject silently and read back as `undefined`, which is
  // a different, unintended thing from the payload's actual `null`.
  lastScanRunId: NonNegativeInt.nullable(),
  lastScanFinishedAt: z.string().nullable(),
  // `ateam-2y8`. Count of `scan_runs` rows with a NULL `finished_at`; nonzero
  // means the snapshot describes a PARTIAL store (see
  // `CorpusStats.unfinishedScanRuns`, store/types.ts).
  //
  // REQUIRED, not `.optional()`, and the distinction is the point. `StatsBody`
  // is a `looseObject`, so an undeclared field would pass through silently and
  // read back as `undefined` — indistinguishable, at every call site, from a
  // genuine zero. That is the same strip-vs-absent confusion `ateam-i70`
  // filed against `AnomalyCountsSchema`, and it would be worse here: the
  // failure mode is a partial-store guard that silently never fires, i.e. the
  // exact bug this field exists to fix, reintroduced through the schema.
  // Since `renderJson` always emits it for any binary whose `readerVersion`
  // matches (and a mismatched one is refused upstream by `admitStatsInput`
  // before this schema runs), a missing field here means a real producer
  // defect and SHOULD land as `invalid-body`.
  unfinishedScanRuns: NonNegativeInt,
  filesSeen: NonNegativeInt,
  filesParsed: NonNegativeInt,
  // Depth-1 slice of `filesParsed`, see `CorpusStats.filesParsedDepth1`'s doc
  // comment (src/store/types.ts). Plain non-negative count, not `null`-able
  // like the check-8 fence fields above — unlike "has a scan ever finished",
  // "how many depth-1 files are parsed" is always a real number, 0 for a
  // store nothing has been loaded into yet, so `NonNegativeInt` alone is
  // correct and `.nullable()` would accept a state this field cannot be in.
  filesParsedDepth1: NonNegativeInt,
  // `null` exactly when `filesParsed === 0` (renderJson's ternary) — a ratio
  // is undefined, not zero, when nothing was parsed, and coercing it to a
  // number here would hand check code a fake value it could not tell apart
  // from a real one.
  filesSeenToParsedRatio: z.number().nonnegative().nullable(),
  sessions: NonNegativeInt,
  projects: NonNegativeInt,
  totalUserRecords: NonNegativeInt,
  humanPrompts: NonNegativeInt,
  // A fraction, not a count — `nonnegative()` only; `renderJson` never claims
  // it is bounded by 1, and neither does this schema.
  humanPromptRateDepth1: z.number().nonnegative(),
  byModel: z.array(ModelUsageSchema),
  branchStats: BranchStatsSchema,
  anomalyCounts: AnomalyCountsSchema,
  anomalyMeasured: AnomalyMeasuredSchema,
  rejectionsByField: z.array(RejectionByFieldSchema),
  unknownTypeCounts: z.record(z.string(), NonNegativeInt),
})

/** The full, validated shape of a `corpus stats --json` payload. */
export type StatsPayload = z.infer<typeof StatsBody>

// ---------------------------------------------------------------------------
// The `AdmittedStats` brand
// ---------------------------------------------------------------------------

declare const admitted: unique symbol

/**
 * A `StatsPayload` whose `readerVersion` has been compared against this
 * binary's own and found to match.
 *
 * Every check function `ateam-cim.20` writes takes `AdmittedStats`, never a
 * bare `StatsPayload` — that is the entire mechanism by which "a check ran
 * against a payload from the wrong binary" becomes unrepresentable rather
 * than merely undesirable. A brand only stops a bypass if there is exactly
 * one place that can mint it; see `admitStats` below for that place, and for
 * why the cast sits where it does.
 */
export type AdmittedStats = StatsPayload & { readonly [admitted]: 'version-matched' }

declare const ratesMatched: unique symbol

/**
 * An `AdmittedStats` whose `ratesVersion` ALSO matches this binary's.
 *
 * This exists to close the one hole the RATESVERSION RULING below opens by
 * design. That ruling is right — a rates skew invalidates the
 * `billableEquivalent` figures and nothing else, so refusing the whole
 * payload would discard eight count checks over a mismatch affecting two —
 * but it leaves the scoping as an OBLIGATION on whoever writes the
 * rates-dependent checks. An obligation recorded only in a doc comment is
 * one a future check can forget, and the failure mode if it does is silent:
 * two billable-equivalent totals priced by different weight tables get
 * compared, disagree for a reason that has nothing to do with the corpus,
 * and the check reports a confident wrong verdict either way.
 *
 * So the obligation is a TYPE. A check that consumes `billableEquivalent`
 * declares `RatesAdmittedStats` and physically cannot be handed a
 * rates-skewed payload; a check that only counts rows declares
 * `AdmittedStats` and is unaffected. `admitStatsInput` mints the second
 * brand only when both versions agree, so the narrowing happens once, at
 * the gate, rather than at each call site that remembers to look.
 *
 * The asymmetry with `readerVersion` is deliberate and is the whole point:
 * a reader mismatch REFUSES, a rates mismatch NARROWS. One is "I cannot
 * check anything"; the other is "I can check most things."
 */
export type RatesAdmittedStats = AdmittedStats & { readonly [ratesMatched]: 'rates-matched' }

// ---------------------------------------------------------------------------
// Result shape
// ---------------------------------------------------------------------------

/**
 * Three ways admission can fail, because they are three different operator
 * mistakes with three different fixes — the same distinction the spec
 * requires of `corpus stats`'s own diagnostics (line 350: "distinguish
 * JSON-parse failure from schema rejection").
 *
 *  - `unparseable`: the input was not JSON at all. Nothing about it can be
 *    reported except the parse error — there is no envelope to read a
 *    version out of. Fix: check what actually produced this text; it may not
 *    be `corpus stats --json` output at all (wrong command, truncated pipe,
 *    stderr captured instead of stdout).
 *  - `version-mismatch`: valid JSON, a valid envelope, but `readerVersion`
 *    disagrees with this binary's own. Fix: rerun `corpus stats --json`
 *    with a matching binary, or rebuild verify to match the producer.
 *  - `invalid-body`: valid JSON, versions match, but the payload is not
 *    stats-shaped — missing a required field, or a field with the wrong
 *    type (e.g. a negative count). Fix: this is the case ADR-0004's
 *    reasoning above is really about — a real defect in the SAME-VERSION
 *    producer's `renderJson`, which is precisely what `corpus verify` exists
 *    to surface.
 */
export type StatsInputResult =
  | {
      readonly ok: true
      readonly stats: AdmittedStats
      /**
       * The SAME payload, re-branded, when `ratesVersion` also matched —
       * `undefined` when it did not. Rates-dependent checks take
       * `RatesAdmittedStats`, so an absent value here makes them
       * uncallable rather than quietly comparable; see that type's doc
       * comment for why the obligation is a type instead of a convention.
       *
       * Deliberately NOT a `ratesVersionMatches: boolean` beside `stats`.
       * A boolean is ignorable — nothing forces a check to read it, and the
       * one that forgets still compiles. This shape makes forgetting a
       * compile error at the only checks it could harm.
       */
      readonly ratesStats: RatesAdmittedStats | undefined
    }
  | { readonly ok: false; readonly kind: 'unparseable'; readonly detail: string }
  | {
      readonly ok: false
      readonly kind: 'version-mismatch'
      readonly expectedReaderVersion: string
      readonly actualReaderVersion: string
      readonly expectedRatesVersion: string
      readonly actualRatesVersion: string
    }
  | { readonly ok: false; readonly kind: 'invalid-body'; readonly detail: string }

/**
 * Parses, version-gates, and admits a `corpus stats --json` payload.
 *
 * `json` is a `string`, not read from stdin — this module stays pure and
 * unit-testable; the CLI owns I/O and hands the bytes it read here.
 *
 * `expectedReaderVersion` and `expectedRatesVersion` are THIS binary's own —
 * the caller's `readerVersion` constant and `RATES_VERSION` from
 * `src/domain/tokens.ts` — passed in rather than imported here, so this
 * module has no opinion on where those constants live.
 *
 * RATESVERSION RULING. `readerVersion` disagreeing is disqualifying for
 * everything: it is this binary's own release identity, and there is no
 * principled way to decide which parts of a payload from "some other
 * version" are still safe to check — that is exactly the ambiguity check-8's
 * fence (`CorpusStats.lastScanRunId`) was added to eliminate elsewhere, and
 * repeating it here would reopen it. `ratesVersion`, by contrast, names one
 * specific table — the per-model weights in `domain/tokens.ts` that produce
 * `billableEquivalent` — and nothing else. A `ratesVersion` mismatch means
 * "the `billableEquivalent` figures in this payload were computed with
 * different weights than this binary would use today," which invalidates
 * exactly the checks that compare or recompute billable-equivalent totals
 * (the spec's "jq four-way token sums vs SQL aggregates" and "cache_read >
 * input" rows) and nothing else: `filesSeen`, `sessions`, `humanPrompts`,
 * `anomalyCounts`, and every other integer count in this payload are
 * unaffected by which weight table priced the tokens. Refusing the entire
 * payload over a rates skew would throw away eight-ninths of a legitimate
 * verify run — including the count checks that need no rates table at all —
 * over a mismatch that affects at most two of the eight checks in the spec's
 * table. So this function does NOT hard-refuse on `ratesVersion` alone: it
 * is folded into `readerVersion`'s check only in the sense that both are
 * reported together on a `readerVersion` mismatch (an operator debugging one
 * wants to see both immediately), but a `ratesVersion`-only disagreement
 * still admits the payload. The scoping — routing billable-equivalent checks
 * around a stale `ratesVersion` — is `ateam-cim.20`'s job at the individual
 * check level, not this gate's; this function's contract is only to make the
 * mismatch visible on the `AdmittedStats` value so a downstream check CAN
 * make that call, not to make it here.
 */
export function admitStatsInput(
  json: string,
  expectedReaderVersion: string,
  expectedRatesVersion: string,
): StatsInputResult {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(json)
  } catch (err) {
    return {
      ok: false,
      kind: 'unparseable',
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  // Stage 1: envelope only. Must succeed even for a payload a FUTURE binary
  // produced with fields this version's body schema does not know — that is
  // what lets a version mismatch be reported AS a version mismatch, instead
  // of surfacing as a field-level Zod error on some unrelated field that
  // happens to differ between versions.
  const envelopeResult = Envelope.safeParse(parsedJson)
  if (!envelopeResult.success) {
    return {
      ok: false,
      kind: 'invalid-body',
      detail: envelopeResult.error.issues.map((issue) => issue.message).join('; '),
    }
  }
  const { readerVersion: actualReaderVersion, ratesVersion: actualRatesVersion } =
    envelopeResult.data

  if (actualReaderVersion !== expectedReaderVersion) {
    return {
      ok: false,
      kind: 'version-mismatch',
      expectedReaderVersion,
      actualReaderVersion,
      expectedRatesVersion,
      actualRatesVersion,
    }
  }

  // Stage 2: the full body, only now that the version that matters
  // (readerVersion) is confirmed. Still `safeParse` — see the module doc
  // comment's trust ruling — because a same-version producer can still have
  // shipped a `renderJson` defect, which is the exact case `corpus verify`
  // exists to catch, not to crash on.
  const bodyResult = StatsBody.safeParse(parsedJson)
  if (!bodyResult.success) {
    return {
      ok: false,
      kind: 'invalid-body',
      detail: bodyResult.error.issues.map((issue) => issue.message).join('; '),
    }
  }

  // The cast sits immediately below the comparison that justifies it, same
  // posture as `densifyAnomalyCounts`'s cast in `src/app/stats.ts:113`: that
  // cast is trustworthy only because `AllAnomalyKindsCovered`'s witness sits
  // a few lines above it, and this one is trustworthy only because the
  // `actualReaderVersion !== expectedReaderVersion` check above already
  // returned for every case where the brand would be a lie. There is no
  // other `as AdmittedStats` anywhere in this module, and there must never
  // be one — a second cast site would be a second, unguarded way to mint the
  // brand, defeating the entire reason it exists.
  const stats = bodyResult.data as AdmittedStats

  // The SECOND brand, minted on the same object and by the same rule: the
  // cast sits immediately below the comparison that justifies it. A rates
  // skew does not refuse the payload (see the RATESVERSION RULING above) —
  // it withholds this narrower value, so the checks that would be wrong
  // without a matching rate table cannot be handed one that does not match.
  const ratesStats =
    actualRatesVersion === expectedRatesVersion ? (stats as RatesAdmittedStats) : undefined

  return { ok: true, stats, ratesStats }
}
