import type { MachineLabel, PromptBatch, TokenUsage } from '../domain/index.ts'

/**
 * The classifier boundary.
 *
 * Two implementations: a live one over @anthropic-ai/sdk, and a
 * recorded-fixture one used by every test. No test reaches the network —
 * enforced in tests/setup.ts, not merely intended.
 *
 * This module exists because both `label/` (the machine pre-label pass) and
 * `fingerprint/` (the style categories) need it, and because it carries all
 * the machinery the measured cost profile says matters: the local pipeline is
 * ~5-7s for 1.2GB, while one classification run over 2,000 prompts takes
 * minutes. See ADR-0002.
 */

export interface ClassifyOptions {
  /** Bulk model. Haiku 4.5 for volume; escalation is separate. */
  readonly model: string
  /** Consulted on low confidence or a parse failure. */
  readonly adjudicationModel?: string
  /** Below this, an item is re-run on the adjudication model. */
  readonly escalateBelowConfidence?: number
  readonly maxConcurrency?: number
  readonly maxTokens?: number
  /** Print the exact payload and a cost estimate; send nothing. */
  readonly dryRun?: boolean
}

/**
 * A per-item failure. These are VALUES: one malformed response must not kill a
 * 200-prompt run. Exceeding a failure budget IS fatal, because silently
 * returning 40% fewer labels would corrupt the evaluation set — and that is
 * our data, not corpus data.
 */
export interface ClassificationFailure {
  readonly itemId: string
  readonly reason: 'parse-failure' | 'refusal' | 'exhausted-retries' | 'invalid-schema'
  readonly detail: string
}

export interface LlmCostSummary {
  readonly requests: number
  readonly usage: TokenUsage
  readonly byModel: Readonly<Record<string, number>>
  /**
   * Whether the cached system prompt actually cached.
   *
   * The minimum cacheable prefix differs by model and is NOT monotonic across
   * generations — Haiku 4.5 needs 4,096 tokens, Sonnet 5 needs 1,024, Opus 5
   * needs 512. A taxonomy below its model's minimum silently does not cache:
   * no error, `cache_creation_input_tokens: 0`, and the cost multiplies across
   * every call in the run. So it is measured rather than assumed.
   */
  readonly cacheHit: boolean
}

export interface ClassifyResult {
  readonly labels: readonly MachineLabel[]
  readonly failures: readonly ClassificationFailure[]
  readonly cost: LlmCostSummary
}

export interface Classifier {
  /**
   * `batch` is a PromptBatch, which must be loaded from a file on disk written
   * by `label sample`. There is deliberately no overload taking a bare array
   * of prompts: that would let a caller stream the store straight to the API,
   * and the spec's boundary — "the set of prompts sent is explicit and
   * reviewable, never the whole corpus implicitly" — would become a rule
   * someone has to remember rather than a type signature.
   */
  classify(batch: PromptBatch, options: ClassifyOptions): Promise<ClassifyResult>
  costSummary(): LlmCostSummary
}

/** Above this share of failures, the run is fatal rather than degraded. */
export const DEFAULT_FAILURE_BUDGET = 0.05

/**
 * Minimum cacheable prefix by model, in tokens. Not monotonic across
 * generations, which is exactly why it is a table and not a constant.
 */
export const CACHE_MINIMUM_TOKENS: Readonly<Record<string, number>> = {
  'claude-haiku-4-5': 4096,
  'claude-sonnet-5': 1024,
  'claude-opus-5': 512,
  'claude-opus-4-8': 1024,
}
