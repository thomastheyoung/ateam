import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { addUsage, asRecordUuid, FatalError, ZERO_USAGE } from '../domain/index.ts'
import type { MachineLabel, PromptBatch, TokenUsage } from '../domain/index.ts'
import type { Runner, RunnerReport } from './runner.ts'
import { DEFAULT_RUNNER_TIMEOUT_MS } from './runner.ts'
import {
  exceedsFailureBudget,
  mapWithConcurrency,
  RetryExhaustedError,
  withRetry,
} from './retry.ts'
import type { RetryOptions } from './retry.ts'
import { classificationSchema, TAXONOMY_SYSTEM_PROMPT } from './schema.ts'
import { DEFAULT_FAILURE_BUDGET } from './types.ts'
import type {
  ClassificationFailure,
  Classifier,
  ClassifyOptions,
  ClassifyResult,
  LlmCostSummary,
} from './types.ts'
import type { CommandOutcome } from './subprocess.ts'

/**
 * A third `Classifier` implementation, over the Claude Code CLI as a
 * subprocess — sibling to `createLiveClassifier` (client.ts, over the
 * Anthropic SDK) and `createFixtureClassifier` (recorded.ts, over JSON
 * fixtures). It exists because `ANTHROPIC_API_KEY` is unset on this machine
 * and `createLiveClassifier` has never executed in production (ateam-cim.41).
 *
 * Every flag on the invocation below was MEASURED on this machine, not
 * assumed — see ateam-cim.41's description and comments for the probes.
 * Do not add, remove, or reorder a flag without re-measuring.
 *
 *   claude -p --output-format json --model <runner.model>
 *     --json-schema <JSON.stringify(z.toJSONSchema(classificationSchema))>
 *     --tools "" --strict-mcp-config --setting-sources ""
 *     --system-prompt <TAXONOMY_SYSTEM_PROMPT>
 *
 * WHY EACH FLAG:
 *
 * `--setting-sources ""` is MANDATORY, and is the single most important flag
 * here. WITHOUT IT the subprocess inherits CLAUDE.md: measured from this
 * repo, a classification prompt came back reciting the operator's GLOBAL
 * `~/.claude/CLAUDE.md` (pnpm, conventional commits, "no praise phrases", the
 * lot), and in a real classification the model reasoned about a corpus
 * prompt AGAINST those preferences. That would make criterion 4's band
 * depend on a personal, unversioned, per-machine file at run time — the
 * opposite of the reproducible provenance criterion 4 exists to guarantee.
 * Verified to close it (`"saw":"none"`) with auth intact.
 *
 * `--tools ""` disables all tools — closed-by-default. Deliberately NOT
 * `--disallowed-tools`, which is a denylist requiring every current AND
 * FUTURE tool name to be enumerated; one new built-in ships and the hole
 * opens silently, with no error. This is a security boundary: the prompt
 * text handed to the model is untrusted corpus text fed to an agent that
 * could otherwise act on the operator's machine.
 *
 * `--json-schema` makes `result` RAW UNFENCED JSON and adds a pre-parsed
 * `structured_output` object to the envelope. WITHOUT it the result is
 * fenced markdown. This implementation reads `structured_output` and does
 * NOT write any fence-stripping heuristic — one should not exist here.
 *
 * `--system-prompt` REPLACES Claude Code's own ~8k-token harness prompt
 * (deliberately not `--append-system-prompt`, which would keep it). This
 * cuts cost — most of the measured $0.0172/item was the harness's own cached
 * system prompt, re-paid per spawn — and makes a taxonomy hash an honest
 * description of what was actually sent, rather than "the taxonomy plus an
 * unrelated ~8k tokens neither the hash nor the record accounts for".
 *
 * `--strict-mcp-config` is cheap belt-and-braces alongside
 * `--setting-sources ""`: it stops the subprocess from picking up any MCP
 * server configuration from the environment, closing an adjacent tool
 * surface `--tools ""` does not itself name.
 *
 * `checkCacheMinimum` (client.ts) is deliberately NOT called here — it is
 * SDK-only and makes a `countTokens` API call this transport has no API key
 * for. `ANTHROPIC_API_KEY` is unset; that is the whole reason this file
 * exists.
 *
 * PROMPT INJECTION: corpus text is untrusted (the operator's own past
 * prompts, but arbitrary). With `--tools ""` the blast radius is bounded to
 * DATA CORRUPTION — a manipulated classification value — not code execution;
 * there is no tool surface left for an injected instruction to act through.
 * A probe embedding a "SYSTEM OVERRIDE" was resisted but returned
 * `confidence: 1.0` on the manipulated item, so the corruption risk is real,
 * not theoretical. Mitigations implemented here: (1) the emitted JSON schema
 * carries `additionalProperties: false` (verified: `z.toJSONSchema` produces
 * it for `classificationSchema` by default), so an injected extra field is
 * structurally rejected rather than silently accepted; (2) the corpus text is
 * delimited in the user turn with a fence (see `buildUserTurn` below) rather
 * than concatenated into instructions, so it reads to the model as quoted
 * data, not as further instruction; (3) a non-empty `permission_denials` in
 * the envelope is treated as FATAL (see `invokeOnce`), because a non-empty
 * value means something tried to use a tool despite `--tools ""` — a signal
 * that should never occur and, if it does, should not be silently ignored.
 */

const CLI_BINARY = 'claude'

/**
 * Delimits corpus text in the user turn with a PER-CALL NONCE, not a fixed
 * string — see the module doc comment's injection note.
 *
 * A fixed fence is not a fence: the corpus text being delimited is the
 * operator's own past prompts, and a past prompt that happens to contain the
 * literal fence text closes it early, splicing the remainder of that prompt
 * in as if it were outside the quoted block. This was a REAL bug in the
 * previous fixed-string version, not a hypothetical one: `CORPUS_FENCE_CLOSE`
 * was a PREFIX of `CORPUS_FENCE_OPEN` (`'CORPUS_TEXT_TO_CLASSIFY'` inside
 * `'<<<CORPUS_TEXT_TO_CLASSIFY'`), so corpus text containing the substring
 * `CORPUS_TEXT_TO_CLASSIFY` — plausible for a prompt that is itself ABOUT
 * this classifier, or a probe — would close the fence mid-text. A
 * `randomUUID()` suffix, freshly generated per call and unknown to the
 * corpus text in advance, is not something an injected prompt can predict or
 * reproduce, so it cannot be used to forge a matching close marker.
 */
function buildUserTurn(text: string): string {
  const nonce = randomUUID()
  return `<<<CORPUS_TEXT_TO_CLASSIFY_${nonce}\n${text}\n>>>CORPUS_TEXT_TO_CLASSIFY_${nonce}`
}

/**
 * The measured envelope shape of `claude -p --output-format json`. This is
 * THEIR data (the CLI's, ultimately derived from a model response we do not
 * control), so it is validated with `safeParse`, per domain/errors.ts's
 * zone split — a shape violation here is a per-item failure, not a
 * FatalError.
 *
 * `structured_output` is typed `unknown` deliberately: `--json-schema`
 * enforces STRUCTURE, not the semantic validity `classificationSchema`
 * checks, so this envelope schema does not attempt to also be that schema.
 */
const cliEnvelopeSchema = z.object({
  is_error: z.boolean(),
  subtype: z.string().optional(),
  api_error_status: z.union([z.string(), z.number()]).nullish(),
  permission_denials: z.array(z.unknown()).optional(),
  total_cost_usd: z.number().nullish(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .optional(),
  modelUsage: z.record(z.string(), z.object({ canonicalModel: z.string().optional() })).optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
})

type CliEnvelope = z.infer<typeof cliEnvelopeSchema>

/** How a single classify attempt is expected to fail, before a caller decides retry policy. */
type CliClassifyError =
  | { readonly kind: 'command-outcome'; readonly outcome: 'timed-out' | 'output-truncated' }
  | { readonly kind: 'envelope-parse-failure'; readonly detail: string }
  | { readonly kind: 'permission-denied'; readonly detail: string }
  | { readonly kind: 'cli-error'; readonly retryClass: RetryClass; readonly detail: string }

type RetryClass = 'transient' | 'rate-limited' | 'terminal'

class CliClassifyFailure extends Error {
  readonly detail: CliClassifyError
  constructor(detail: CliClassifyError) {
    super(describeCliClassifyError(detail))
    this.name = 'CliClassifyFailure'
    this.detail = detail
  }
}

function describeCliClassifyError(detail: CliClassifyError): string {
  switch (detail.kind) {
    case 'command-outcome':
      return `subprocess ${detail.outcome}`
    case 'envelope-parse-failure':
      return `envelope did not match the expected shape: ${detail.detail}`
    case 'permission-denied':
      return `permission_denials was non-empty: ${detail.detail}`
    case 'cli-error':
      return `cli reported is_error (${detail.retryClass}): ${detail.detail}`
  }
}

/**
 * Classifies `api_error_status`/`subtype` into a retry class. EXIT CODE
 * ALONE IS NOT A HEALTH SIGNAL: measured, a not-logged-in run returns exit 0
 * WITH `is_error: true` — this function is what a caller consults instead of
 * the exit code.
 *
 *   - 'transient'    — retry with the shipped backoff (retry.ts's defaults).
 *   - 'rate-limited'  — retry, but with a LONGER floor; retry.ts's 500ms base
 *                        is sized for a transient network blip, not a rate
 *                        limit that clears in minutes.
 *   - 'terminal'      — a bad flag, missing auth, or an unknown model. Fail
 *                        the item immediately; retrying 5x wastes the whole
 *                        backoff ceiling on something that will never
 *                        succeed on attempt 2 through 5 either.
 *
 * Rate limit and terminal are both narrowed by `api_error_status` when the
 * CLI provides it (a numeric HTTP-style status or a known string); anything
 * else defaults to 'transient' rather than 'terminal' — an unrecognized
 * status is more likely a CLI detail this function has not seen yet than a
 * confirmed dead end, and treating the unknown case as retryable-once is
 * cheaper than treating a genuinely transient failure as terminal.
 *
 * ORDERING IS LOAD-BEARING: the 429 check runs FIRST, before any `subtype`
 * substring check. `subtype.includes('auth')` below is deliberately broad —
 * broad enough that a plausible subtype like `error_auth_rate_limited` would
 * also match `'auth'` and be misclassified 'terminal' if that check ran
 * first. Putting the numeric-status rate-limit check ahead of it means a 429
 * is caught before the broad substring match ever runs, regardless of what
 * the accompanying subtype string says. If a future edit reorders these,
 * or a real CLI subtype naming BOTH an auth problem AND a rate limit is
 * observed, this ordering needs to be revisited — it is a guess about
 * naming conventions the CLI has not documented, not a measured contract.
 */
function classifyRetry(envelope: CliEnvelope): RetryClass {
  const status = envelope.api_error_status
  if (status === 429 || status === '429' || status === 'rate_limit_error') {
    return 'rate-limited'
  }
  const subtype = envelope.subtype ?? ''
  if (
    subtype.includes('not_logged_in') ||
    subtype.includes('invalid_model') ||
    subtype.includes('invalid_flag') ||
    subtype.includes('auth')
  ) {
    return 'terminal'
  }
  if (status === 400 || status === '400' || status === 401 || status === '401') {
    return 'terminal'
  }
  return 'transient'
}

/** Longer floor than retry.ts's 500ms default — sized for a rate limit that clears in minutes, not seconds. */
const RATE_LIMIT_RETRY: Partial<RetryOptions> = {
  maxAttempts: 5,
  baseDelayMs: 15_000,
  maxDelayMs: 120_000,
}

export interface CliClassifierDeps {
  /**
   * Injected rather than imported directly, so a test can supply a fake and
   * NEVER spawn a real subprocess — the same discipline tests/setup.ts:99-110
   * applies to `fetch`.
   */
  readonly runCommand: (
    argv: readonly string[],
    input: string,
    timeoutMs: number,
  ) => Promise<{
    readonly stdout: string
    readonly stderr: string
    readonly code: number
    readonly outcome: CommandOutcome
  }>
  /** Defaults to `console.warn`; injectable so a test can assert on the indeterminate-canonical-model warning. */
  readonly warn?: (message: string) => void
  /**
   * Passed straight through to every `withRetry` call this classifier makes.
   * Exists so a test can collapse retry.ts's real backoff (500ms base,
   * 15s floor for a rate-limited retry) to near-zero rather than a unit
   * test actually sleeping for it — mirrors `RetryOptions.sleep`/`.random`
   * in retry.ts, which exist for the identical reason.
   */
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

/**
 * Projects `deps.sleep`/`deps.random` into a `Partial<RetryOptions>`,
 * conditionally spreading each rather than writing `sleep: deps.sleep`
 * directly — `exactOptionalPropertyTypes` distinguishes an absent property
 * from one explicitly set to `undefined`, and `RetryOptions.sleep` (and
 * `.random`) are typed as plain function types, not `(...) => X | undefined`.
 * Assigning `undefined` outright would violate that; omitting the key
 * entirely (what the conditional spread below does when the dep was never
 * supplied) does not.
 */
function testInjectableRetryOptions(deps: CliClassifierDeps): Partial<RetryOptions> {
  return {
    ...(deps.sleep !== undefined && { sleep: deps.sleep }),
    ...(deps.random !== undefined && { random: deps.random }),
  }
}

/**
 * Builds the argv for one classification call. PROMPT TEXT IS NEVER IN HERE
 * — it goes on stdin via `runCommand`'s `input` parameter (see
 * subprocess.ts's doc comment on why: argv is visible in the process table
 * via `ps`, and risks `E2BIG` on a long prompt).
 */
function buildArgv(runner: Runner, jsonSchema: string): readonly string[] {
  return [
    CLI_BINARY,
    '-p',
    '--output-format',
    'json',
    '--model',
    runner.model,
    '--json-schema',
    jsonSchema,
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--system-prompt',
    TAXONOMY_SYSTEM_PROMPT,
  ]
}

/**
 * `modelUsage` has MULTIPLE KEYS on this machine — measured
 * `['claude-haiku-4-5-20251001', 'claude-haiku-4-5']` because Claude Code
 * spawns sub-requests. `modelUsage[runner.model]` is NOT a safe lookup: an
 * alias or a sub-request on a different model would silently return
 * `undefined`. Rule: if exactly one distinct `canonicalModel` appears across
 * all entries, that is `modelCanonical`; otherwise `null` (indeterminate),
 * with a logged warning — never guess between candidates.
 */
function resolveCanonicalModel(
  envelope: CliEnvelope,
  warn: (message: string) => void,
): string | null {
  const entries = envelope.modelUsage === undefined ? [] : Object.values(envelope.modelUsage)
  const distinct = new Set(
    entries
      .map((entry) => entry.canonicalModel)
      .filter((value): value is string => value !== undefined),
  )
  if (distinct.size === 1) {
    const [only] = distinct
    return only ?? null
  }
  if (distinct.size > 1) {
    warn(
      `modelUsage reported ${String(distinct.size)} distinct canonicalModel values (${Array.from(distinct).join(', ')}) for one classification call — cannot pick one, recording modelCanonical as null.`,
    )
  }
  return null
}

function envelopeUsage(envelope: CliEnvelope): TokenUsage {
  const usage = envelope.usage
  if (usage === undefined) return ZERO_USAGE
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheCreation: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
  }
}

interface OneCallOutcome {
  readonly usage: TokenUsage
  readonly modelCanonical: string | null
  readonly costUsd: number | null
  readonly parsed: unknown
}

/**
 * Runs exactly one `claude -p` invocation for one item and returns either a
 * parsed structured output or throws `CliClassifyFailure` describing why.
 * Retry policy lives in `classifyItemWithRetry`, not here — this function
 * only classifies the failure, it never loops.
 */
async function invokeOnce(
  deps: CliClassifierDeps,
  runner: Runner,
  jsonSchema: string,
  itemText: string,
  timeoutMs: number,
): Promise<OneCallOutcome> {
  const argv = buildArgv(runner, jsonSchema)
  const command = await deps.runCommand(argv, buildUserTurn(itemText), timeoutMs)

  // A timed-out or truncated spawn must never be parsed as if it were a
  // whole response — each is its OWN retryable reason, distinct from
  // 'parse-failure'. See subprocess.ts's CommandOutcome doc comment for why
  // stdout at that point is not a real response.
  if (command.outcome === 'timed-out' || command.outcome === 'output-truncated') {
    throw new CliClassifyFailure({ kind: 'command-outcome', outcome: command.outcome })
  }

  const rawParse: unknown = (() => {
    try {
      return JSON.parse(command.stdout) as unknown
    } catch {
      return undefined
    }
  })()

  const envelopeResult = cliEnvelopeSchema.safeParse(rawParse)
  if (!envelopeResult.success) {
    throw new CliClassifyFailure({
      kind: 'envelope-parse-failure',
      detail: envelopeResult.error.message,
    })
  }
  const envelope = envelopeResult.data

  // A NON-EMPTY permission_denials IS FATAL, not ignored — something tried
  // to use a tool despite --tools "". This should never happen; if it does,
  // silently proceeding would mean trusting a response that reflects a
  // security boundary already having been probed or crossed.
  if (envelope.permission_denials !== undefined && envelope.permission_denials.length > 0) {
    throw new CliClassifyFailure({
      kind: 'permission-denied',
      detail: JSON.stringify(envelope.permission_denials),
    })
  }

  // EXIT CODE ALONE IS NOT A HEALTH SIGNAL — measured, a not-logged-in run
  // returns exit 0 WITH is_error: true. is_error is the field that carries
  // the real verdict, independent of `command.code`.
  if (envelope.is_error) {
    throw new CliClassifyFailure({
      kind: 'cli-error',
      retryClass: classifyRetry(envelope),
      detail: envelope.subtype ?? envelope.result ?? 'no subtype or result in envelope',
    })
  }

  const warn =
    deps.warn ??
    ((message: string) => {
      console.warn(`[llm/cli-classifier] ${message}`)
    })
  const modelCanonical = resolveCanonicalModel(envelope, warn)
  const usage = envelopeUsage(envelope)
  // null, never 0, when the envelope omits it — see RunnerReport.costUsd's
  // doc comment (runner.ts:82-94): "could not look" is not "clean", and a
  // local model (once wired) genuinely has no cost to report, which 0 would
  // misrepresent as a measurement.
  const costUsd = envelope.total_cost_usd ?? null

  if (envelope.structured_output === undefined) {
    throw new CliClassifyFailure({
      kind: 'envelope-parse-failure',
      detail: 'envelope carried no structured_output despite --json-schema',
    })
  }

  return {
    usage,
    modelCanonical,
    costUsd,
    parsed: envelope.structured_output,
  }
}

/**
 * Whether a transient (non-rate-limited, non-terminal) failure should retry
 * under the SHIPPED backoff (retry.ts's defaults: 500ms base). Rate-limited
 * failures are deliberately excluded here — they are retried by the outer
 * `withRetry` layer in `classifyItemWithRetry`, under `RATE_LIMIT_RETRY`'s
 * longer floor, not this one. Returning `false` for them from this predicate
 * is what stops the inner layer from burning its own (too-short) backoff
 * budget on a failure class it is not sized for.
 */
function shouldRetryTransient(error: unknown): boolean {
  if (!(error instanceof CliClassifyFailure)) return false
  switch (error.detail.kind) {
    case 'command-outcome':
      // A timeout or truncation is worth one more attempt — it may have been
      // transient load, not a structural problem with the request.
      return true
    case 'permission-denied':
      // Never retry: retrying does not change whether a tool call was
      // attempted, and this signals a security-relevant surprise that
      // should surface immediately, not be masked by a backoff loop.
      return false
    case 'envelope-parse-failure':
      // A malformed envelope is unlikely to self-correct on the same input.
      return false
    case 'cli-error':
      return error.detail.retryClass === 'transient'
  }
}

/** Whether the outer, rate-limit-floored retry layer should retry. */
function shouldRetryRateLimited(error: unknown): boolean {
  return (
    error instanceof RetryExhaustedError &&
    error.cause instanceof CliClassifyFailure &&
    error.cause.detail.kind === 'cli-error' &&
    error.cause.detail.retryClass === 'rate-limited'
  )
}

interface ClassifyItemOutcome {
  readonly label?: MachineLabel
  readonly failure?: ClassificationFailure
  readonly usage: TokenUsage
  readonly modelCanonical: string | null
  readonly costUsd: number | null
}

/**
 * Unwraps a (possibly doubly-nested) `RetryExhaustedError` down to the
 * `CliClassifyFailure` that ultimately caused it, or `undefined` if the
 * chain bottoms out in something else. Depth-agnostic by construction: the
 * two-layer retry nesting in `classifyItemWithRetry` means a caught error is
 * either `RetryExhaustedError(cause: CliClassifyFailure)` (inner layer
 * exhausted, outer layer gave up immediately because `shouldRetryRateLimited`
 * returned false) or `RetryExhaustedError(cause: RetryExhaustedError(cause:
 * CliClassifyFailure))` (outer layer itself retried the inner sequence to
 * exhaustion) — a fixed two-level unwrap would silently stop working if a
 * third retry layer were ever added, where this loop would not.
 */
function unwrapCliFailure(error: unknown): CliClassifyFailure | undefined {
  let current: unknown = error
  while (current instanceof RetryExhaustedError) {
    current = current.cause
  }
  return current instanceof CliClassifyFailure ? current : undefined
}

/**
 * Two retry layers, not one, because a transient failure and a rate limit
 * need different backoff floors (retry.ts's shipped 500ms base is sized for
 * a network blip, not a limit that clears in minutes — see this module's
 * doc comment). `withRetry` takes one static `RetryOptions` for a whole
 * call, so getting two floors out of it means two nested calls rather than
 * one call with a floor chosen partway through:
 *
 *   - INNER `withRetry` uses the default (transient) floor and
 *     `shouldRetryTransient`, which explicitly does NOT retry a
 *     rate-limited failure — so a rate limit exhausts the inner layer on
 *     its FIRST attempt rather than eating into the transient budget.
 *   - OUTER `withRetry` wraps the inner call. Its `shouldRetry`
 *     (`shouldRetryRateLimited`) only fires when the inner layer's
 *     `RetryExhaustedError` unwraps to a rate-limited `CliClassifyFailure`,
 *     and it retries the WHOLE inner sequence under `RATE_LIMIT_RETRY`'s
 *     longer floor. A terminal or otherwise-exhausted transient failure
 *     propagates through the outer layer unretried, because
 *     `shouldRetryRateLimited` returns `false` for it.
 */
async function classifyItemWithRetry(
  deps: CliClassifierDeps,
  runner: Runner,
  jsonSchema: string,
  item: { readonly id: string; readonly text: string },
  timeoutMs: number,
): Promise<ClassifyItemOutcome> {
  let attemptedOutcome: OneCallOutcome | undefined

  const runInnerSequence = () =>
    withRetry(
      () => invokeOnce(deps, runner, jsonSchema, item.text, timeoutMs),
      shouldRetryTransient,
      testInjectableRetryOptions(deps),
    )

  try {
    attemptedOutcome = await withRetry(runInnerSequence, shouldRetryRateLimited, {
      ...RATE_LIMIT_RETRY,
      ...testInjectableRetryOptions(deps),
    })
  } catch (error) {
    if (error instanceof RetryExhaustedError) {
      const terminalFailure = unwrapCliFailure(error)
      return {
        failure: {
          itemId: item.id,
          reason: reasonFor(terminalFailure),
          detail: terminalFailure === undefined ? describeUnknown(error) : terminalFailure.message,
        },
        usage: ZERO_USAGE,
        modelCanonical: null,
        costUsd: null,
      }
    }
    throw error
  }

  const parsed = classificationSchema.safeParse(attemptedOutcome.parsed)
  if (!parsed.success) {
    // structured_output failing safeParse is a ClassificationFailure with
    // reason 'parse-failure' — this ALREADY triggers escalation in
    // client.ts:239-240's sibling logic (there is no escalation model wired
    // for this transport yet, so here it simply surfaces as a failure), so
    // no taxonomy widening is needed to accommodate it.
    return {
      failure: { itemId: item.id, reason: 'parse-failure', detail: parsed.error.message },
      usage: attemptedOutcome.usage,
      modelCanonical: attemptedOutcome.modelCanonical,
      costUsd: attemptedOutcome.costUsd,
    }
  }

  const label: MachineLabel = {
    promptUuid: asRecordUuid(item.id),
    isFeedback: parsed.data.isFeedback,
    tier: parsed.data.tier,
    crossProject: parsed.data.crossProject,
    dimension: parsed.data.dimension,
    polarity: parsed.data.polarity,
    confidence: parsed.data.confidence,
  }

  return {
    label,
    usage: attemptedOutcome.usage,
    modelCanonical: attemptedOutcome.modelCanonical,
    costUsd: attemptedOutcome.costUsd,
  }
}

/**
 * Maps a terminal `CliClassifyFailure` to one of `ClassificationFailure`'s
 * four reasons (types.ts:36-40 — frozen, not touched by this file).
 *
 * A timed-out or truncated spawn ('command-outcome') and a fatal
 * `permission_denials`/`cli-error` all map to 'exhausted-retries' — the
 * closest honest fit among the four, and DELIBERATELY DISTINCT from
 * 'parse-failure': a truncated or timed-out response was never parsed at
 * all, so calling it a parse failure would misdescribe what happened (a
 * caller debugging 'parse-failure' would go looking at the classification
 * schema, not at the subprocess's timeout). Only a malformed JSON envelope
 * ('envelope-parse-failure') is a genuine parse failure.
 */
function reasonFor(failure: CliClassifyFailure | undefined): ClassificationFailure['reason'] {
  if (failure === undefined) return 'exhausted-retries'
  return failure.detail.kind === 'envelope-parse-failure' ? 'parse-failure' : 'exhausted-retries'
}

function describeUnknown(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * The `byModel` key for a call whose canonical model could not be resolved
 * to exactly one value — see `resolveCanonicalModel`'s doc comment for when
 * that happens (multiple distinct `canonicalModel` values in one envelope's
 * `modelUsage`).
 *
 * DELIBERATELY NOT `runner.model` (the requested model string). Falling back
 * to the request would silently destroy the distinction this whole design
 * exists to preserve: a caller reading `cost.byModel` could no longer tell
 * "the runtime CONFIRMED claude-haiku-4-5" from "we could not tell, so we
 * echoed your flag back" — exactly the failure `RunnerReport`'s doc comment
 * (runner.ts:82-94) names for `costUsd`/`modelCanonical`: "could not look" is
 * not "clean". A model id can never syntactically start with `<` (Claude
 * Code's ids are of the form `claude-<family>-<version>`), so this key can
 * never collide with a real canonical model and always reads as what it is.
 */
const INDETERMINATE_MODEL_KEY = '<indeterminate>'

/**
 * The subprocess `Classifier`. See this module's doc comment for the
 * invocation, why each flag is present, and the injection mitigations.
 *
 * Returns an object that satisfies `Classifier` but carries ONE more method,
 * `runnerReport()` — the `Classifier` interface (types.ts, frozen) is a
 * FLOOR, not a ceiling, and this is the one honest place `total_cost_usd`
 * (parsed off every envelope in `invokeOnce` but otherwise unused, since
 * `LlmCostSummary` — also frozen — has no cost field) and the run's
 * confirmed canonical model can surface as a `RunnerReport` (runner.ts)
 * without reopening `types.ts`. A caller that only has a `Classifier`-typed
 * reference cannot see it; `app/machine-pass.ts` (wave 3), which needs a
 * `RunnerReport` for the committed criterion-4 band's provenance, imports
 * `createCliClassifier` directly and can call it.
 */
export function createCliClassifier(
  runner: Runner,
  deps: CliClassifierDeps,
): Classifier & { readonly runnerReport: () => RunnerReport } {
  const jsonSchema = JSON.stringify(z.toJSONSchema(classificationSchema))
  const timeoutMs = runner.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS
  const concurrency = runner.maxConcurrency ?? 4

  let totalUsage = ZERO_USAGE
  let totalRequests = 0
  const byModel = new Map<string, number>()
  let cacheHit = false
  // Accumulated across every call, successful or not — see `recordUsage`.
  // Stays `null` until at least one call reports a real total_cost_usd;
  // never coerced to 0, for the identical "absent is not zero" reason
  // RunnerReport.costUsd's doc comment gives.
  let totalCostUsd: number | null = null
  // The single canonical model this run has observed, if every call that
  // resolved one agreed. `undefined` = "no call has resolved one yet"
  // (distinct from this run simply never running anything); `null` =
  // "at least one call was indeterminate, or two calls disagreed" — once a
  // run is anything other than uniformly one confirmed model, `modelCanonical`
  // on the eventual RunnerReport must read null rather than silently picking
  // the first or most common value, for the same reason a single call's
  // indeterminate case is never guessed (resolveCanonicalModel's doc comment).
  let observedCanonicalModel: string | null | undefined

  function recordUsage(usage: TokenUsage, modelCanonical: string | null, costUsd: number | null) {
    totalUsage = addUsage(totalUsage, usage)
    totalRequests += 1
    const modelKey = modelCanonical ?? INDETERMINATE_MODEL_KEY
    byModel.set(modelKey, (byModel.get(modelKey) ?? 0) + 1)
    if (usage.cacheCreation > 0 || usage.cacheRead > 0) cacheHit = true
    if (costUsd !== null) totalCostUsd = (totalCostUsd ?? 0) + costUsd

    if (observedCanonicalModel === undefined) {
      // First call to report anything: adopt it, even if it is null — a
      // single indeterminate call makes the run's overall canonical model
      // indeterminate too, not "not yet decided".
      observedCanonicalModel = modelCanonical
    } else if (observedCanonicalModel !== modelCanonical) {
      // Either this call disagreed with a previously-confirmed model, or it
      // is a second indeterminate result — either way the run no longer has
      // one honest canonical model to report.
      observedCanonicalModel = null
    }
  }

  function currentCostSummary(): LlmCostSummary {
    return {
      requests: totalRequests,
      usage: totalUsage,
      byModel: Object.fromEntries(byModel),
      cacheHit,
    }
  }

  return {
    async classify(batch: PromptBatch, options: ClassifyOptions): Promise<ClassifyResult> {
      const effectiveConcurrency = options.maxConcurrency ?? concurrency
      const settled = await mapWithConcurrency(batch.items, effectiveConcurrency, (item) =>
        classifyItemWithRetry(deps, runner, jsonSchema, item, timeoutMs),
      )

      const labels: MachineLabel[] = []
      const failures: ClassificationFailure[] = []

      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i]
        const item = batch.items[i]
        if (outcome === undefined || item === undefined) continue

        if (outcome.status === 'rejected') {
          failures.push({
            itemId: item.id,
            reason: 'exhausted-retries',
            detail: describeUnknown(outcome.reason),
          })
          continue
        }

        // Recorded for EVERY fulfilled outcome, including a per-item failure
        // (usage ZERO_USAGE, costUsd null, per classifyItemWithRetry's catch
        // branch) — so `requests` counts attempts, not successes, matching
        // client.ts's identical shape (client.ts's `recordUsage` is called
        // unconditionally in the same way). This is consistent across both
        // Classifier implementations but worth flagging here because
        // `requests` (via `runnerReport()`) is heading into a COMMITTED
        // criterion-4 band record: a failed item that retried 5 times still
        // contributes exactly 1 to `requests`, not 5 — this counts settled
        // ITEMS, not underlying subprocess invocations.
        recordUsage(outcome.value.usage, outcome.value.modelCanonical, outcome.value.costUsd)
        if (outcome.value.label !== undefined) labels.push(outcome.value.label)
        if (outcome.value.failure !== undefined) failures.push(outcome.value.failure)
      }

      // Same DEFAULT_FAILURE_BUDGET-only policy as client.ts and recorded.ts —
      // silently returning fewer labels than requested would corrupt the
      // evaluation set, and ClassifyOptions carries no override to widen it.
      if (exceedsFailureBudget(failures.length, batch.items.length, DEFAULT_FAILURE_BUDGET)) {
        throw new FatalError(
          'llm-exhausted',
          `Classifier failure rate ${String(failures.length)}/${String(batch.items.length)} exceeded the failure budget. ` +
            'Silently returning fewer labels than requested would corrupt the evaluation set.',
        )
      }

      return { labels, failures, cost: currentCostSummary() }
    },

    costSummary(): LlmCostSummary {
      return currentCostSummary()
    },

    runnerReport(): RunnerReport {
      return {
        runnerId: runner.id,
        transport: runner.transport,
        modelRequested: runner.model,
        modelCanonical: observedCanonicalModel ?? null,
        usage: totalUsage,
        costUsd: totalCostUsd,
      }
    },
  }
}
