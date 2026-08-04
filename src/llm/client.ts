import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { addUsage, asRecordUuid, FatalError, ZERO_USAGE } from '../domain/index.ts'
import type { MachineLabel, PromptBatch, TokenUsage } from '../domain/index.ts'
import { exceedsFailureBudget, isRetryableStatus, mapWithConcurrency, withRetry } from './retry.ts'
import {
  CLASSIFICATION_MAX_TOKENS,
  classificationSchema,
  DEFAULT_ESCALATION_THRESHOLD,
  TAXONOMY_SYSTEM_PROMPT,
} from './schema.ts'
import { CACHE_MINIMUM_TOKENS, DEFAULT_FAILURE_BUDGET } from './types.ts'
import type {
  ClassificationFailure,
  Classifier,
  ClassifyOptions,
  ClassifyResult,
  LlmCostSummary,
} from './types.ts'

/**
 * Live classifier over @anthropic-ai/sdk.
 *
 * Structured outputs, not tool-use, not prefill: assistant-turn prefill
 * returns HTTP 400 on every current model, and tool-use-for-JSON is the
 * dated pattern it replaced. `client.messages.parse()` with
 * `zodOutputFormat()` reuses the same Zod vocabulary this codebase already
 * uses at the JSONL boundary — one schema language, two boundaries.
 */

const DEFAULT_MAX_CONCURRENCY = 4

/**
 * Counts the taxonomy's tokens once per model and warns if it falls below
 * that model's cache-minimum. The minimum prefix a model will actually cache
 * is NOT monotonic across generations (Haiku 4.5 needs 4096 tokens, Sonnet 5
 * needs 1024, Opus 5 needs 512 — see CACHE_MINIMUM_TOKENS), and a prompt
 * below it silently does not cache: no error, `cache_creation_input_tokens`
 * comes back 0, and the taxonomy is re-priced as fresh input on every single
 * call in the run. There is nothing in the response that flags this — the
 * only way to catch it ahead of time is to count and compare before spending
 * money, which is what this function exists to do.
 */
async function checkCacheMinimum(
  anthropic: Anthropic,
  model: string,
  warn: (message: string) => void,
): Promise<void> {
  const minimum = CACHE_MINIMUM_TOKENS[model]
  if (minimum === undefined) {
    // An unlisted model has no known minimum. Silently assuming a default
    // (e.g. the largest or smallest known value) would reintroduce exactly
    // the failure this guard exists to prevent: either an unnecessary
    // warning for a model that caches fine, or — worse — no warning for a
    // model whose real minimum is higher than any figure we'd have guessed.
    // Surface it and let the caller decide; do not guess.
    warn(
      `No known cache minimum for model "${model}" (CACHE_MINIMUM_TOKENS has no entry). ` +
        "Cannot verify the taxonomy system prompt will cache. Add an entry to CACHE_MINIMUM_TOKENS in src/llm/types.ts once the model's minimum cacheable prefix is known.",
    )
    return
  }

  const count = await anthropic.messages.countTokens({
    model,
    system: TAXONOMY_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: 'x' }],
  })

  if (count.input_tokens < minimum) {
    warn(
      `Taxonomy system prompt is ${String(count.input_tokens)} tokens, below the ${String(minimum)}-token cache minimum for "${model}". ` +
        'It will NOT be cached: cache_creation_input_tokens will read 0 and the taxonomy is repriced as fresh input on every call in this run.',
    )
  }
}

interface ClassifyItemOutcome {
  readonly label?: MachineLabel
  readonly failure?: ClassificationFailure
  readonly usage: TokenUsage
  readonly model: string
}

/** True once at least one call in the run actually wrote or read the cache. */
function usageShowsCacheActivity(usage: TokenUsage): boolean {
  return usage.cacheCreation > 0 || usage.cacheRead > 0
}

/**
 * `dryRun: true` sends nothing. It prints the exact payload that WOULD be
 * sent — the taxonomy system prompt plus every item's id and text — and a
 * token-count-based cost estimate, via `countTokens`, which is real API
 * usage but not billed as inference. This is the reviewable-before-sending
 * half of the network boundary: a caller can inspect precisely what is
 * about to leave the machine before committing spend.
 */
async function dryRunClassify(
  client: Anthropic,
  batch: PromptBatch,
  options: ClassifyOptions,
): Promise<ClassifyResult> {
  const maxTokens = options.maxTokens ?? CLASSIFICATION_MAX_TOKENS

  console.log(
    `[llm/client] DRY RUN — ${String(batch.items.length)} item(s) from ${batch.sourcePath}, model=${options.model}`,
  )
  let estimatedInputTotal = 0
  for (const item of batch.items) {
    console.log(`  id=${item.id} text=${JSON.stringify(item.text)}`)
    const count = await client.messages.countTokens({
      model: options.model,
      system: TAXONOMY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: item.text }],
    })
    estimatedInputTotal += count.input_tokens
  }

  const estimatedUsage: TokenUsage = {
    input: estimatedInputTotal,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
  }
  console.log(
    `[llm/client] DRY RUN estimate — ${String(estimatedInputTotal)} input tokens across ${String(batch.items.length)} request(s), max_tokens=${String(maxTokens)} output cap each. No requests sent.`,
  )

  return {
    labels: [],
    failures: [],
    cost: { requests: 0, usage: estimatedUsage, byModel: {}, cacheHit: false },
  }
}

export function createLiveClassifier(anthropic?: Anthropic): Classifier {
  const client = anthropic ?? new Anthropic()
  let totalUsage = ZERO_USAGE
  let totalRequests = 0
  const byModel = new Map<string, number>()
  let cacheHit = false
  const warnedModels = new Set<string>()

  function recordUsage(model: string, usage: TokenUsage): void {
    totalUsage = addUsage(totalUsage, usage)
    totalRequests += 1
    byModel.set(model, (byModel.get(model) ?? 0) + 1)
    if (usageShowsCacheActivity(usage)) cacheHit = true
  }

  async function classifyOne(
    itemId: string,
    text: string,
    model: string,
    maxTokens: number,
  ): Promise<{
    readonly usage: TokenUsage
    readonly result:
      | ClassificationFailure
      | { readonly confidence: number; readonly parsed: Record<string, unknown> }
  }> {
    const response = await withRetry(
      () =>
        client.messages.parse({
          model,
          max_tokens: maxTokens,
          system: [
            {
              type: 'text',
              text: TAXONOMY_SYSTEM_PROMPT,
              cache_control: { type: 'ephemeral' },
            },
          ],
          messages: [{ role: 'user', content: text }],
          output_config: { format: zodOutputFormat(classificationSchema) },
        }),
      (error) => isRetryableStatus(extractStatus(error)),
    )

    const usage: TokenUsage = {
      input: response.usage.input_tokens,
      output: response.usage.output_tokens,
      cacheCreation: response.usage.cache_creation_input_tokens ?? 0,
      cacheRead: response.usage.cache_read_input_tokens ?? 0,
    }

    if (response.stop_reason === 'refusal') {
      return {
        usage,
        result: {
          itemId,
          reason: 'refusal',
          detail: response.stop_details?.explanation ?? 'model declined to classify',
        },
      }
    }

    if (response.parsed_output === null) {
      return {
        usage,
        result: {
          itemId,
          reason: 'parse-failure',
          detail: 'structured output did not parse against the classification schema',
        },
      }
    }

    return {
      usage,
      result: { confidence: response.parsed_output.confidence, parsed: response.parsed_output },
    }
  }

  async function classifyItem(
    item: { readonly id: string; readonly text: string },
    options: ClassifyOptions,
  ): Promise<ClassifyItemOutcome> {
    const maxTokens = options.maxTokens ?? CLASSIFICATION_MAX_TOKENS
    const threshold = options.escalateBelowConfidence ?? DEFAULT_ESCALATION_THRESHOLD

    let usage = ZERO_USAGE
    let modelUsed = options.model
    let outcome: Awaited<ReturnType<typeof classifyOne>>['result']

    try {
      const first = await classifyOne(item.id, item.text, options.model, maxTokens)
      usage = first.usage
      outcome = first.result
    } catch (error) {
      return {
        failure: { itemId: item.id, reason: 'exhausted-retries', detail: describeError(error) },
        usage,
        model: modelUsed,
      }
    }

    const adjudicationModel = options.adjudicationModel
    const isLowConfidence =
      'confidence' in outcome ? outcome.confidence < threshold : outcome.reason === 'parse-failure'

    if (adjudicationModel !== undefined && isLowConfidence) {
      try {
        const escalated = await classifyOne(item.id, item.text, adjudicationModel, maxTokens)
        usage = addUsage(usage, escalated.usage)
        modelUsed = adjudicationModel
        outcome = escalated.result
      } catch (error) {
        // Escalation itself failing exhausts retries; fall through with
        // whatever the bulk pass produced rather than losing the item.
        if (!('confidence' in outcome)) {
          return {
            failure: { itemId: item.id, reason: 'exhausted-retries', detail: describeError(error) },
            usage,
            model: modelUsed,
          }
        }
      }
    }

    if (!('confidence' in outcome)) {
      return { failure: outcome, usage, model: modelUsed }
    }

    const parsed = classificationSchema.safeParse(outcome.parsed)
    if (!parsed.success) {
      return {
        failure: { itemId: item.id, reason: 'invalid-schema', detail: parsed.error.message },
        usage,
        model: modelUsed,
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

    return { label, usage, model: modelUsed }
  }

  return {
    async classify(batch: PromptBatch, options: ClassifyOptions): Promise<ClassifyResult> {
      if (!warnedModels.has(options.model)) {
        warnedModels.add(options.model)
        await checkCacheMinimum(client, options.model, (message) => {
          console.warn(`[llm/client] ${message}`)
        })
      }

      if (options.dryRun === true) {
        return await dryRunClassify(client, batch, options)
      }

      const concurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
      const settled = await mapWithConcurrency(batch.items, concurrency, (item) =>
        classifyItem(item, options),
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
            detail: describeError(outcome.reason),
          })
          continue
        }

        recordUsage(outcome.value.model, outcome.value.usage)
        if (outcome.value.label !== undefined) labels.push(outcome.value.label)
        if (outcome.value.failure !== undefined) failures.push(outcome.value.failure)
      }

      // ClassifyOptions carries no failure-budget override — DEFAULT_FAILURE_BUDGET
      // is the only budget the frozen contract exposes.
      if (exceedsFailureBudget(failures.length, batch.items.length, DEFAULT_FAILURE_BUDGET)) {
        throw new FatalError(
          'llm-exhausted',
          `Classifier failure rate ${String(failures.length)}/${String(batch.items.length)} exceeded the failure budget. ` +
            'Silently returning fewer labels than requested would corrupt the evaluation set.',
        )
      }

      return {
        labels,
        failures,
        cost: {
          requests: totalRequests,
          usage: totalUsage,
          byModel: Object.fromEntries(byModel),
          cacheHit,
        },
      }
    },

    costSummary(): LlmCostSummary {
      return {
        requests: totalRequests,
        usage: totalUsage,
        byModel: Object.fromEntries(byModel),
        cacheHit,
      }
    },
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Narrows an unknown thrown value to the HTTP status the SDK attached, if any. */
function extractStatus(error: unknown): number | undefined {
  if (!(error instanceof Anthropic.APIError)) return undefined
  const status: unknown = error.status
  return typeof status === 'number' ? status : undefined
}
