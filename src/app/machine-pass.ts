import { z } from 'zod'
import { promptSha256 } from '../corpus/text.ts'
import {
  asLabelSetId,
  type Label,
  type LabelSetId,
  type PromptBatch,
  type SampleStrategy,
} from '../domain/index.ts'
import { FatalError } from '../domain/index.ts'
import type { Logger } from '../domain/logging.ts'
import {
  computeClassBalance,
  computeFeedbackRateBand,
  type FeedbackRateBand,
} from '../label/agreement.ts'
import { parseSampleArtifact } from '../label/sample.ts'
import type { Classifier, ClassificationFailure, LlmCostSummary } from '../llm/types.ts'
import type { RunnerReport, RunnerTransport } from '../llm/runner.ts'
import type { LabelApi } from '../store/types.ts'
import { TAXONOMY_SYSTEM_PROMPT } from '../llm/schema.ts'

/**
 * `label machine-pass`'s use-case logic — the tested half of the command.
 *
 * Mirrors `app/sample.ts`'s shape and reasoning: `src/cli/**` is excluded
 * from coverage and capped near ~100 lines (spec correction 14), so every
 * decision this command makes lives here, not in `src/cli/label.ts`. This
 * module does no I/O of its own — no `node:fs`, no `cli/artifact.ts` — it
 * RETURNS bytes and lets the CLI write `machine-run.json` and
 * `docs/protocols/criterion-4-band.json`. See `runMachinePass`'s doc comment
 * for the ordering that write depends on.
 *
 * WHY THIS EXISTS AT ALL (ateam-cim.40, criterion 4 step 3, spec:441): the
 * band that gates hand-labeling must be computed and committed to git BEFORE
 * the first hand label is entered. `computeFeedbackRateBand` needs a prior
 * `p` — the machine pass's observed feedback rate — and that prior has to
 * come from THIS sample, classified by a named runner, with every number
 * needed to audit it later recorded alongside the band itself.
 */

/** How a caller supplies the classifier — injected, never constructed here. See `runMachinePass`'s doc comment. */
export interface MachinePassDeps {
  /**
   * INJECTED, NEVER CONSTRUCTED INSIDE THIS MODULE. `tests/setup.ts:99-110`
   * rejects every `fetch` and no test in this suite may spawn a subprocess,
   * so a classifier built internally (from a `Runner`, via
   * `createClassifierFor`) would be untestable — the CLI constructs it and
   * hands it in.
   *
   * Optionally carries `runnerReport()`, matching what `createCliClassifier`
   * returns (`cli-classifier.ts`'s doc comment: "the `Classifier` interface
   * is a floor, not a ceiling"). When present, its `RunnerReport` becomes
   * `MachineRunProvenance.runner` on a `'live'` result — `modelCanonical`
   * comes from the RUNTIME'S OWN REPORT, which is what makes provenance
   * VERIFIED rather than ASSERTED. When absent (a bare `Classifier`, as a
   * test may supply), provenance falls back to a report built from
   * `options.runnerId`/`options.transport`/`options.modelRequested` alone,
   * with `modelCanonical: null` and zero usage/cost — the honest "we were
   * not told" answer, not a guess.
   */
  readonly classifier: Classifier & { readonly runnerReport?: () => RunnerReport }
  readonly labels: LabelApi
  readonly logger: Logger
  /** Wall-clock source for `runAt`. Defaults to `() => new Date().toISOString()` — the `ReviewDeps.now` pattern (`label/review.ts:57`), so tests are deterministic. */
  readonly now?: () => string
}

export interface MachinePassOptions {
  /** The raw `--in` bytes AS READ, decoded as utf8 text — never a re-serialization. Hashed verbatim for `sampleSha256`. */
  readonly sampleBytes: string
  /** Path `--in` was read from; carried into the `PromptBatch` the classifier sees. */
  readonly sourcePath: string
  readonly labelSetId: LabelSetId
  readonly runnerId: string
  /**
   * Carried as a loose field rather than a whole `Runner` (`llm/runner.ts`):
   * this module only ever reads `id`/`transport`/`model` off one, never
   * `maxConcurrency`/`timeoutMs`, so taking the full type would import
   * fields with no use here. But `transport` is NOT folded away the way
   * `model` and `id` are — see `defaultRunnerReport`'s doc comment for why
   * dropping it would hardcode a value this module has no business
   * assuming.
   */
  readonly transport: RunnerTransport
  readonly modelRequested: string
  readonly dryRun: boolean
}

/** `--dry-run`: local only, spawns nothing. See `runMachinePass`'s doc comment. */
export interface DryRunResult {
  readonly mode: 'dry-run'
  readonly itemCount: number
  readonly sourcePath: string
  readonly sampleSha256: string
  readonly model: string
  readonly estimatedCostUsd: number
}

/**
 * A run that did not finish classifying every item — crash-safety, not a
 * degraded success. Structurally carries NO `band` field: see this module's
 * doc comment for why that is load-bearing rather than an oversight.
 */
export interface PartialResult {
  readonly mode: 'partial'
  readonly machineRunJson: string
  readonly classifiedCount: number
  readonly failures: readonly ClassificationFailure[]
  readonly cost: LlmCostSummary
}

export interface LiveResult {
  readonly mode: 'live'
  readonly machineRunJson: string
  readonly bandJson: string
  readonly band: FeedbackRateBand
  readonly observedFeedbackRate: number
  readonly classifiedCount: number
  readonly failures: readonly ClassificationFailure[]
  readonly cost: LlmCostSummary
}

/**
 * A discriminated union, not optional fields — see `runMachinePass`'s doc
 * comment for why `band?: FeedbackRateBand` would make a band-less write
 * reachable where this union makes it unrepresentable.
 */
export type MachinePassResult = DryRunResult | PartialResult | LiveResult

/**
 * Criterion 4's committed band PLUS the provenance that makes it auditable.
 *
 * COMPOSE, DON'T EXTEND. `interface FeedbackRateBandRecord extends
 * FeedbackRateBand` would let the WHOLE RECORD satisfy `isWithinBand(rate,
 * band)` (agreement.ts:71) STRUCTURALLY — any object with `p`/`sigma`/
 * `lower`/`upper` fields passes, and a `FeedbackRateBandRecord` has all four.
 * A call site passing a freshly RECOMPUTED record would then typecheck
 * identically to one passing the COMMITTED `band`, which is exactly the
 * pre-commitment bypass criterion 4 forbids (a caller could silently swap
 * "the number we just computed" for "the number we promised in git" and the
 * compiler would not object). Composition forces `record.band`, making
 * provenance-stripping a visible, intentional act at the call site. Same
 * shape as `SampleArtifact` composing `SampleSpec` (`label/sample.ts:27-30`).
 */
export interface FeedbackRateBandRecord {
  readonly schemaVersion: 1
  readonly band: FeedbackRateBand
  readonly provenance: MachineRunProvenance
}

/**
 * Everything needed to audit the band's `p` after the fact, without
 * re-running the pass.
 *
 * `classifiedCount`, not `n`, is `band.p`'s DENOMINATOR — the field
 * ateam-cim.40's original description omitted, and the most important one
 * here. `n` is the REQUESTED sample size; `runSampleDraw` warns when the
 * drawn population falls short of it (`app/sample.ts:84-89`), and `classify`
 * tolerates per-item failures within a budget (`llm/types.ts`'s
 * `DEFAULT_FAILURE_BUDGET`). `n`, the artifact's `items.length`, and the
 * count of items that actually produced a label are three different numbers,
 * and `band.p` is computed over the third. Recording only `n` would make the
 * committed band's denominator unrecoverable — and criterion 4 is a claim
 * about a RATE, so an unrecoverable denominator makes it unauditable.
 */
export interface MachineRunProvenance {
  readonly n: number
  readonly classifiedCount: number
  readonly seed: number
  readonly strategy: SampleStrategy
  readonly runner: RunnerReport
  /** sha256 of `TAXONOMY_SYSTEM_PROMPT` — what was actually sent, not a version string that can drift from it. */
  readonly promptHash: string
  readonly labelSetId: LabelSetId
  /** sha256 of the RAW `--in` bytes as read — never a re-serialization, which would agree by construction and stop detecting drift. */
  readonly sampleSha256: string
  readonly runAt: string
}

/**
 * Zod shape for `RunnerReport`, nested inside `MachineRunProvenance`. Kept
 * private — `RunnerReport` itself is `llm/runner.ts`'s type, and this schema
 * exists only to validate OUR serialized bytes against it, not to become a
 * second source of truth for the interface's shape (see that module's own
 * doc comment on `modelCanonical`/`costUsd` being nullable by design, which
 * `.nullable()` below mirrors exactly).
 */
const runnerReportSchema = z.object({
  runnerId: z.string(),
  transport: z.enum(['claude-cli', 'codex-cli', 'anthropic-api']),
  modelRequested: z.string(),
  modelCanonical: z.string().nullable(),
  usage: z.object({
    input: z.number(),
    output: z.number(),
    cacheCreation: z.number(),
    cacheRead: z.number(),
  }),
  costUsd: z.number().nullable(),
})

/**
 * Zod shape for `FeedbackRateBandRecord` — the parser's half of the
 * serializeSample/parseSampleArtifact precedent (`label/sample.ts`), applied
 * here instead of there because round-trip is one module's responsibility
 * and this record is `machine-pass.ts`'s own output (see this file's doc
 * comment: "PARSER LIVES IN app/machine-pass.ts, next to the serializer").
 *
 * `schemaVersion: z.literal(1)` rather than `z.number()` — there is exactly
 * one schema version this codebase has ever written, and a literal makes a
 * future v2 record fail this parser LOUDLY (a Zod issue naming the field)
 * instead of silently parsing under assumptions v2 never promised to keep.
 *
 * `p`/`sigma`/`lower`/`upper` are constrained to what `computeFeedbackRateBand`
 * (`label/agreement.ts:58-68`) can actually produce: `p` in `[0, 1]` (that
 * function throws outside that range). `z.number()` alone already excludes
 * NaN and ±Infinity in zod v4 (an explicit `.finite()` is a documented no-op
 * on this version) — a hand-edited band with either would fail here, which is
 * what `report.ts`'s Check 2 needs: real numbers to compare against, never
 * values that make every `===` false by construction.
 */
const feedbackRateBandRecordSchema = z.object({
  schemaVersion: z.literal(1),
  band: z.object({
    p: z.number().min(0).max(1),
    sigma: z.number(),
    lower: z.number(),
    upper: z.number(),
  }),
  provenance: z.object({
    n: z.number(),
    classifiedCount: z.number(),
    seed: z.number(),
    strategy: z.enum(['uniform', 'stratified']),
    runner: runnerReportSchema,
    promptHash: z.string(),
    labelSetId: z.number(),
    sampleSha256: z.string(),
    runAt: z.string(),
  }),
})

/**
 * Parses a committed `docs/protocols/criterion-4-band.json` back into a
 * `FeedbackRateBandRecord` — the read half `runMachinePass`'s serializer
 * (`bandJson` on `LiveResult`) never got, until `label report` (ateam-cim.46)
 * needed one.
 *
 * ZOD, not the hand-rolled `typeof`-chain style `parseSampleArtifact` uses
 * (`label/sample.ts:263`): `errors.ts:26` names Zod canonical for OUR bytes,
 * and unlike a flat sample artifact, this record is THREE LEVELS deep with a
 * nested `RunnerReport` — `record.provenance.runner.usage.input`. A hand-rolled
 * parser at that depth is exactly the shape that grows a silent gap (a forgotten
 * nested field falls through as `any`) that Zod's `.parse()` closes structurally.
 *
 * TRANSLATES `ZodError` -> `FatalError('our-schema-violation')`, ALWAYS. A raw
 * `ZodError` must never escape this function: it is not one of this codebase's
 * error types, `cli/main`'s top-level handler does not know how to print it,
 * and letting it leak would mean this module's own error-handling discipline
 * (`FatalError` for broken invariants in OUR data) stops at its own boundary.
 * The translated message NAMES EVERY ISSUE'S PATH (`issue.path.join('.')`), so
 * "provenance.runner.usage.input: expected number, got string" is something an
 * operator can `grep` the band file for, rather than a bare "invalid shape".
 *
 * `labelSetId` is BRANDED HERE via `asLabelSetId`, after Zod has already
 * proven it is a `number` — same discipline as `parseReviewArgs`
 * (`app/args.ts:348-354`): the brand is an assertion, not a validation, and it
 * must sit at the boundary that already did the validation justifying it.
 */
export function parseFeedbackRateBandRecord(raw: string): FeedbackRateBandRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new FatalError('our-schema-violation', 'criterion-4 band record is not valid JSON', {
      cause,
    })
  }

  const result = feedbackRateBandRecordSchema.safeParse(parsed)
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
    throw new FatalError(
      'our-schema-violation',
      `criterion-4 band record failed schema validation — ${issues}`,
    )
  }

  const { schemaVersion, band, provenance } = result.data
  return {
    schemaVersion,
    band,
    provenance: { ...provenance, labelSetId: asLabelSetId(provenance.labelSetId) },
  }
}

/** Measured on this machine (ateam-cim.41's wave-2 comment): `--system-prompt` replaces Claude Code's own ~8k-token harness prompt, cutting the per-item cost roughly in half from the first, unmeasured estimate. */
const MEASURED_COST_PER_ITEM_USD = 0.0076

/**
 * `transport` is taken from `options.transport`, NEVER hardcoded to
 * `'claude-cli'`. This fallback only fires when `deps.classifier` carries no
 * `runnerReport()` — a bare `Classifier`, which `createClassifierFor`
 * (`llm/runner.ts`) can hand back for ANY `RunnerTransport`, not only
 * `claude-cli`. Hardcoding the transport here would make this report
 * silently lie about which transport actually ran the day a `codex-cli` or
 * `anthropic-api` runner is passed in as a bare `Classifier` — exactly the
 * "asserted, not verified" failure this module's provenance design exists to
 * avoid everywhere else.
 */
function defaultRunnerReport(
  runnerId: string,
  transport: RunnerTransport,
  modelRequested: string,
): RunnerReport {
  return {
    runnerId,
    transport,
    modelRequested,
    // Honest "we were not told" — see MachinePassDeps.classifier's doc
    // comment. A bare Classifier (no runnerReport()) carries no confirmed
    // canonical model or measured cost, so both are null, never guessed.
    modelCanonical: null,
    usage: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    costUsd: null,
  }
}

/**
 * Cross-checks the parsed sample artifact's `(promptUuid, promptSha256)`
 * pairs against `labels.sampleItems(labelSetId)` and returns the
 * `promptUuid -> promptSha256` map the two sides agreed on.
 *
 * MANDATORY, not defensive polish. The artifact carries no label-set id
 * (`runSampleDraw` omits `spec.id`, `app/sample.ts:59-65`;
 * `label-cli.test.ts:196` pins the artifact never containing `"id"`), so
 * `--label-set` is supplied as a SEPARATE flag and nothing else ties the two
 * together. Without this check, `--in sample-a.json --label-set 2` would
 * silently commit a band whose provenance claims a sample it was never
 * actually run against — a lie nothing downstream would ever notice, because
 * `labels.sampleItems` and the parsed artifact are two independent reads that
 * agree with each other by luck, not by construction. Mirrors
 * `verifyHashesOrFail` (`agreement.ts:206-225`), which hard-fails on the
 * identical shape of drift one layer up (a label row disagreeing with its
 * frozen `label_items` row).
 *
 * EXPORTED so `app/report.ts`'s Check 3 (ateam-cim.46's `--in` cross-check)
 * reuses this EXACT logic rather than a second copy — a second
 * implementation of "does --in agree with --label-set" is a second place for
 * the two to silently drift apart, the identical failure mode this function's
 * own doc comment already warns against one layer up (`labels.sampleItems`
 * vs the parsed artifact "agreeing by luck, not by construction"). Named
 * `crossCheckSampleAgainstStore`, not `crossCheckAndBuildBatch`, because this
 * half returns only the verified map — `crossCheckAndBuildBatch` below is now
 * a thin wrapper that also builds the `PromptBatch`, a machine-pass-only
 * concern `report.ts` has no use for.
 */
export function crossCheckSampleAgainstStore(
  parsedItems: readonly {
    readonly promptUuid: string
    readonly promptSha256: string
  }[],
  frozenItems: readonly { readonly promptUuid: string; readonly promptSha256: string }[],
): ReadonlyMap<string, string> {
  const frozenByUuid = new Map(frozenItems.map((item) => [item.promptUuid, item.promptSha256]))

  if (frozenByUuid.size !== frozenItems.length) {
    throw new FatalError(
      'invariant-violation',
      `label set's sampleItems() returned duplicate promptUuid entries — cannot cross-check unambiguously`,
    )
  }

  if (parsedItems.length !== frozenItems.length) {
    throw new FatalError(
      'invariant-violation',
      `--in has ${String(parsedItems.length)} items but label set carries ${String(frozenItems.length)} — ` +
        'the file and the --label-set do not describe the same sample',
    )
  }

  for (const item of parsedItems) {
    const frozenHash = frozenByUuid.get(item.promptUuid)
    if (frozenHash === undefined) {
      throw new FatalError(
        'invariant-violation',
        `prompt ${item.promptUuid} from --in has no matching row in the given --label-set — ` +
          'the file and the --label-set do not describe the same sample',
      )
    }
    if (frozenHash !== item.promptSha256) {
      throw new FatalError(
        'invariant-violation',
        `promptSha256 mismatch for prompt ${item.promptUuid}: --in has ${item.promptSha256}, ` +
          `--label-set has ${frozenHash} — the file and the --label-set do not describe the same sample`,
      )
    }
  }

  return frozenByUuid
}

/**
 * Thin wrapper over `crossCheckSampleAgainstStore` that also builds the
 * `PromptBatch` the classifier will see — the machine-pass-only half of what
 * used to be one function. See that function's doc comment for the check
 * itself and why it is shared rather than duplicated.
 */
function crossCheckAndBuildBatch(
  sourcePath: string,
  parsedItems: readonly {
    readonly promptUuid: string
    readonly text: string
    readonly promptSha256: string
  }[],
  frozenItems: readonly { readonly promptUuid: string; readonly promptSha256: string }[],
): { readonly batch: PromptBatch; readonly hashByPromptUuid: ReadonlyMap<string, string> } {
  const hashByPromptUuid = crossCheckSampleAgainstStore(parsedItems, frozenItems)
  return {
    batch: {
      sourcePath,
      items: parsedItems.map((item) => ({ id: item.promptUuid, text: item.text })),
    },
    hashByPromptUuid,
  }
}

/**
 * Runs `label machine-pass`: builds a `PromptBatch` from a sample artifact
 * already read from disk, cross-checks it against the given label set,
 * optionally classifies it, and returns the bytes the CLI writes.
 *
 * THE INPUT IS THE FILE, NEVER A LIVE STORE QUERY. `options.sampleBytes` is
 * parsed by `parseSampleArtifact` (`label/sample.ts:263`) and that is the
 * ONLY source of the prompts sent to the classifier — never
 * `labels.sampleItems` directly, even though this function also reads that
 * for the cross-check. That is what keeps spec:400's "the set of prompts
 * sent is explicit and reviewable" a property of the file on disk rather than
 * a convention a future caller could quietly break by wiring in a store query
 * instead.
 *
 * DRY RUN IS LOCAL AND SPAWNS NOTHING: `options.dryRun` returns before the
 * classifier is touched at all — zero calls, not a call that happens to
 * short-circuit inside `classify()`. There used to be a second,
 * `Classifier`-level dry run (`dryRunClassify` in client.ts) that this
 * function deliberately did NOT call: it returned zero labels, so a caller
 * that fed its output to `computeFeedbackRateBand` would divide 0/0 = NaN,
 * which `computeFeedbackRateBand` throws on (`agreement.ts:60`) — and it was
 * unsafe besides, so it was deleted rather than kept as an alternative
 * (ateam-cim.44; see `ClassifyOptions`'s doc comment in `llm/types.ts`).
 * This arm is now the only dry-run path there is. Reports item
 * count, `sourcePath`, `sampleSha256`, the requested model, and an estimated
 * cost at $0.0076/item (measured, ateam-cim.41's wave-2 comment — half the
 * original $0.0172 estimate, because `--system-prompt` replaces rather than
 * appends to Claude Code's own harness prompt) — a number a human signs off
 * on before any live call, per spec:400's ask-first rule for sending corpus
 * content off-machine.
 *
 * THE RETURN IS A DISCRIMINATED UNION, not optional fields, for two reasons
 * that both trace back to "a band-less write must be structurally
 * unreachable, not merely unlikely":
 *
 *   - `'partial'` has NO `band` field. A ~200-item run that dies partway
 *     (laptop sleep, OAuth expiry, Ctrl-C, the failure budget) must not
 *     discard whatever completed — `machineRunJson` is flushed with every
 *     item classified so far, so a re-run can skip uuids already present —
 *     but it must ALSO be structurally incapable of producing a committable
 *     band. `band?: FeedbackRateBand` would make that reachable by a caller
 *     forgetting to check; omitting the field from the type makes it
 *     unrepresentable.
 *   - `'live'` is the only arm that ever calls `computeFeedbackRateBand`, and
 *     only once every item has either produced a label or a recorded
 *     failure within budget — `Classifier.classify` already throws
 *     `FatalError('llm-exhausted')` past that budget (see `types.ts`'s
 *     `DEFAULT_FAILURE_BUDGET` and `cli-classifier.ts`'s enforcement of it),
 *     so reaching this function's return means the run's `p` is real, not
 *     `NaN`.
 *
 * `observedFeedbackRate` is `computeClassBalance(rows).feedbackRate`
 * (`agreement.ts:96`) — reused, not reimplemented. The 200 in
 * `computeFeedbackRateBand`'s denominator is FIXED BY SPEC, not
 * `provenance.n` or `classifiedCount` — see that function's own doc comment;
 * this module does not "fix" it to match the machine run's batch size.
 *
 * `computeFeedbackRateBand`'s argument is built as a STRUCTURAL LITERAL, not
 * `MachineRunParams` (imported from `agreement.ts`): that type carries
 * `observedFeedbackRate` as one of its own fields, which would duplicate
 * `band.p` with nothing keeping the two copies equal — two storage sites for
 * one value is how spec correction 10's defect happened (a band stated in
 * two forms, so whoever reads it later is silently picking which one is
 * true).
 *
 * WHAT PRODUCES `'partial'` HERE, SPECIFICALLY: `deps.classifier.classify`
 * (`cli-classifier.ts`) already enforces `DEFAULT_FAILURE_BUDGET` and throws
 * `FatalError('llm-exhausted')` once exceeded — a real, catchable-in-process
 * outcome distinct from an uncatchable process death (Ctrl-C, laptop sleep,
 * OAuth expiry killing the whole run), which this function cannot observe by
 * definition: its promise simply never settles, and nothing here executes
 * to build any result at all. That case is instead why `machine-run.json`
 * must be resumable at the CLI layer (a re-run skips uuids already present
 * in an existing file) rather than something `runMachinePass` can produce a
 * value for. This function only catches the budget-exceeded throw, which
 * `classify()`'s own control flow makes reachable. `Classifier`'s frozen
 * interface (`llm/types.ts`) exposes accumulated cost via `costSummary()`
 * independent of that throw — `cli-classifier.ts` records usage/cost for
 * every settled item BEFORE checking the budget — but exposes no per-item
 * `labels`/`failures` outside `classify()`'s own return, which the throw
 * never produces. So a budget-exceeded `'partial'` honestly reports
 * `classifiedCount: 0` and no failures, carrying only the real cost already
 * spent — not a fabricated recovery of data this interface cannot surface.
 */
export async function runMachinePass(
  deps: MachinePassDeps,
  options: MachinePassOptions,
): Promise<MachinePassResult> {
  const artifact = parseSampleArtifact(options.sampleBytes)
  const sampleSha256 = promptSha256(options.sampleBytes)
  const promptHash = promptSha256(TAXONOMY_SYSTEM_PROMPT)

  if (options.dryRun) {
    return {
      mode: 'dry-run',
      itemCount: artifact.items.length,
      sourcePath: options.sourcePath,
      sampleSha256,
      model: options.modelRequested,
      estimatedCostUsd: artifact.items.length * MEASURED_COST_PER_ITEM_USD,
    }
  }

  const frozenItems = deps.labels.sampleItems(options.labelSetId)
  const { batch, hashByPromptUuid } = crossCheckAndBuildBatch(
    options.sourcePath,
    artifact.items,
    frozenItems,
  )

  const runAt = (deps.now ?? (() => new Date().toISOString()))()
  const runnerReport =
    deps.classifier.runnerReport?.() ??
    defaultRunnerReport(options.runnerId, options.transport, options.modelRequested)

  const baseProvenance = {
    n: artifact.items.length,
    seed: artifact.spec.seed,
    strategy: artifact.spec.strategy,
    runner: runnerReport,
    promptHash,
    labelSetId: options.labelSetId,
    sampleSha256,
    runAt,
  }

  let classifyResult
  try {
    classifyResult = await deps.classifier.classify(batch, { model: options.modelRequested })
  } catch (error) {
    if (error instanceof FatalError && error.code === 'llm-exhausted') {
      const provenance: MachineRunProvenance = { ...baseProvenance, classifiedCount: 0 }
      return {
        mode: 'partial',
        machineRunJson: serializeMachineRun([], [], provenance),
        classifiedCount: 0,
        failures: [],
        cost: deps.classifier.costSummary(),
      }
    }
    throw error
  }

  const observedFeedbackRate = computeClassBalance(
    toLabelerRows(
      classifyResult.labels,
      `machine:${options.modelRequested}`,
      runAt,
      hashByPromptUuid,
    ),
  ).feedbackRate
  // A STRUCTURAL LITERAL, not `MachineRunParams` imported and reused as a
  // type — see this function's doc comment for why: that type also carries
  // `observedFeedbackRate` as a field of ITS OWN, and importing it here would
  // create a second storage site for the same number with nothing keeping
  // the two in sync (spec correction 10's defect). `computeFeedbackRateBand`
  // only actually reads `.observedFeedbackRate` at runtime (agreement.ts:58-
  // 68), so `n`/`seed`/`model`/`promptHash` below are inert filler required
  // only to satisfy the parameter's declared shape — real values already in
  // scope, not placeholders, so nothing here could be mistaken for meaning.
  const band = computeFeedbackRateBand({
    observedFeedbackRate,
    n: artifact.items.length,
    seed: artifact.spec.seed,
    model: options.modelRequested,
    promptHash,
  })
  const classifiedCount = classifyResult.labels.length
  const provenance: MachineRunProvenance = { ...baseProvenance, classifiedCount }
  const record: FeedbackRateBandRecord = { schemaVersion: 1, band, provenance }

  // A band computed over a REDUCED denominator (classifiedCount < n) is not
  // a bug — classify() already enforces DEFAULT_FAILURE_BUDGET and this
  // function only reaches here when the failure rate was within it — but it
  // is exactly the kind of fact an operator about to `git commit` this band
  // should see before doing so, not discover later by diffing n against
  // classifiedCount by hand. Same precedent as runSampleDraw's small-population
  // warning (app/sample.ts:84-89): a legal-but-notable state gets a warn line,
  // not silence.
  if (classifyResult.failures.length > 0) {
    deps.logger.warn('machine pass completed with per-item failures', {
      n: artifact.items.length,
      classifiedCount,
      failureCount: classifyResult.failures.length,
    })
  }

  return {
    mode: 'live',
    machineRunJson: serializeMachineRun(classifyResult.labels, classifyResult.failures, provenance),
    bandJson: `${JSON.stringify(record, null, 2)}\n`,
    band,
    observedFeedbackRate,
    classifiedCount,
    failures: classifyResult.failures,
    cost: classifyResult.cost,
  }
}

/**
 * Projects `MachineLabel[]` (what `Classifier.classify` returns) into
 * `Label[]` (what `computeClassBalance` — agreement.ts:96 — is typed over),
 * so `observedFeedbackRate` reuses that function rather than reimplementing
 * `feedbackCount / total`. `MachineLabel` is missing three fields `Label`
 * requires; all three are filled with REAL values already in scope, not
 * placeholders:
 *
 *   - `labeler: machine:<model>` — the exact vocabulary `domain/labels.ts:30`
 *     defines for a machine-produced row.
 *   - `labeledAt: runAt` — this run's own timestamp; every label produced by
 *     one classify() call was, in fact, labeled at that moment.
 *   - `promptSha256` — looked up from `hashByPromptUuid`, the SAME frozen
 *     hash the cross-check already verified this item's `--in` text against.
 *     A label whose id is not in that map cannot happen: `batch.items`
 *     (what `classify` iterates) is built from `parsedItems`, which the
 *     cross-check already proved is a 1:1, hash-agreeing match against
 *     `frozenItems` — so this is a lookup of a value already known to exist,
 *     not a partial function papered over with a fallback.
 */
function toLabelerRows(
  labels: ClassifyResultLabels,
  labeler: `machine:${string}`,
  runAt: string,
  hashByPromptUuid: ReadonlyMap<string, string>,
): readonly Label[] {
  return labels.map((label) => {
    const promptSha256Value = hashByPromptUuid.get(label.promptUuid)
    // UNREACHABLE BY CONSTRUCTION, kept as defense-in-depth rather than an
    // `as string` cast: the doc comment above proves `label.promptUuid` is
    // always a key of `hashByPromptUuid`, given how `batch.items` (what a
    // conforming `Classifier.classify` may only echo `id`s from) is built.
    // A `Classifier` implementation that violated its own contract by
    // inventing a `promptUuid` is exactly the case this guard exists to
    // catch loudly instead of silently, at the cost of one branch this
    // module's own tests cannot legitimately drive false — counted against
    // the armed 85% branch threshold deliberately, the same trade-off
    // `verify.ts`'s `AllChecksCovered`-guarded branches make (vitest.config.ts).
    if (promptSha256Value === undefined) {
      throw new FatalError(
        'invariant-violation',
        `classifier returned a label for prompt ${label.promptUuid}, which the cross-checked batch never contained`,
      )
    }
    return {
      promptUuid: label.promptUuid,
      isFeedback: label.isFeedback,
      tier: label.tier,
      crossProject: label.crossProject,
      dimension: label.dimension,
      polarity: label.polarity,
      labeler,
      labeledAt: runAt,
      promptSha256: promptSha256Value,
    }
  })
}

/**
 * Canonical JSON for `data/labels/machine-run.json` — full per-item results,
 * INCLUDING CONFIDENCE, plus the same provenance committed in the band
 * record. Never committed to git (data/ is gitignored,
 * `scripts/privacy-guard.mjs:36-39`); this is what lets `ateam-06m` backfill
 * `MachineLabel` rows once a `confidence` column exists, without a re-run.
 */
function serializeMachineRun(
  labels: ClassifyResultLabels,
  failures: ClassifyResultFailures,
  provenance: MachineRunProvenance,
): string {
  return `${JSON.stringify({ provenance, labels, failures }, null, 2)}\n`
}

type ClassifyResultLabels = Awaited<ReturnType<Classifier['classify']>>['labels']
type ClassifyResultFailures = Awaited<ReturnType<Classifier['classify']>>['failures']
