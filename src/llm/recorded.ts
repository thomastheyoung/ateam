import { z } from 'zod'
import { addUsage, asRecordUuid, FatalError, ZERO_USAGE } from '../domain/index.ts'
import type { MachineLabel, PromptBatch, TokenUsage } from '../domain/index.ts'
import { exceedsFailureBudget } from './retry.ts'
import { classificationSchema, DEFAULT_ESCALATION_THRESHOLD } from './schema.ts'
import { CACHE_MINIMUM_TOKENS, DEFAULT_FAILURE_BUDGET } from './types.ts'
import type {
  ClassificationFailure,
  Classifier,
  ClassifyOptions,
  ClassifyResult,
  LlmCostSummary,
} from './types.ts'

/**
 * Fixture-replay classifier. Every test uses this — tests/setup.ts replaces
 * `globalThis.fetch` with a throwing stub, so a test that reaches the real
 * SDK dies loudly instead of spending money and leaking prompt text. This
 * module has no import of @anthropic-ai/sdk at all: replay is pure JSON
 * lookup, so there is nothing here that could accidentally reach the
 * network even if the fetch stub were absent.
 */

const usageSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheCreation: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
})

/** One recorded response for one fixture item. */
const fixtureEntrySchema = z.object({
  itemId: z.string(),
  /** Model this specific response came from — lets a fixture record an escalation's adjudication-model response too. */
  model: z.string(),
  usage: usageSchema,
  /** Present when the model produced a parseable classification. */
  classification: classificationSchema.optional(),
  /** Present when the response was a failure instead. Mutually exclusive with `classification`. */
  failure: z
    .object({
      reason: z.enum(['parse-failure', 'refusal', 'exhausted-retries', 'invalid-schema']),
      detail: z.string(),
    })
    .optional(),
})

const fixtureFileSchema = z.object({
  /** Whether replaying this fixture should behave as if the taxonomy cached. */
  cacheHit: z.boolean().default(true),
  entries: z.array(fixtureEntrySchema),
})

export type FixtureEntry = z.infer<typeof fixtureEntrySchema>
export type FixtureFile = z.infer<typeof fixtureFileSchema>

/**
 * Loads and validates a fixture JSON file.
 *
 * Uses a dynamic `import(..., { with: { type: 'json' } })` rather than
 * `node:fs` — this repo's lint config funnels every `node:fs` import through
 * `src/corpus/fs.ts` specifically to keep the user's live corpus read-only
 * (see eslint.config.js); that guard is about corpus safety and has nothing
 * to do with reading fixtures checked into this repo, so routing fixture
 * reads through Node's native JSON-module loader avoids both re-purposing
 * the corpus choke point for an unrelated concern and adding a second
 * fs-importing exemption next to it.
 *
 * `.parse()`, not `.safeParse()`: per domain/errors.ts's zone split, fixtures
 * are OUR data (checked into the repo, not corpus input), so a malformed
 * fixture is a broken invariant, not a value to route around.
 */
async function loadFixture(path: string): Promise<FixtureFile> {
  const resolved = path.startsWith('.') || path.startsWith('/') ? path : `./${path}`
  const module: unknown = await import(resolved, { with: { type: 'json' } })
  const raw = (module as { readonly default: unknown }).default
  return fixtureFileSchema.parse(raw)
}

/**
 * Replays recorded classifier responses from `fixtures/llm/*.json`.
 *
 * `fixturePaths` names the exact files this classifier draws from — mirrors
 * the live client's insistence on an explicit, reviewable input rather than
 * an implicit "everything in the directory" glob, for the same reason: a
 * caller should be able to see exactly what a test replays.
 *
 * Returns a Promise because loading fixtures is async (dynamic import); the
 * Classifier interface itself is unaffected since `classify`/`costSummary`
 * are called after this resolves.
 */
export async function createFixtureClassifier(
  fixturePaths: readonly string[],
): Promise<Classifier> {
  const byItemId = new Map<string, FixtureEntry[]>()
  let declaredCacheHit = false

  for (const path of fixturePaths) {
    const fixture = await loadFixture(path)
    if (fixture.cacheHit) declaredCacheHit = true
    for (const entry of fixture.entries) {
      const existing = byItemId.get(entry.itemId)
      if (existing === undefined) {
        byItemId.set(entry.itemId, [entry])
      } else {
        existing.push(entry)
      }
    }
  }

  let totalUsage = ZERO_USAGE
  let totalRequests = 0
  const byModel = new Map<string, number>()
  let cacheHit = false

  function recordUsage(model: string, usage: TokenUsage): void {
    totalUsage = addUsage(totalUsage, usage)
    totalRequests += 1
    byModel.set(model, (byModel.get(model) ?? 0) + 1)
  }

  return {
    // async, not a plain function returning Promise.resolve(...): the
    // FatalError paths below must reject the returned promise rather than
    // throw synchronously out of classify() itself, so `await
    // classifier.classify(...)` and `.rejects.toSatisfy(...)` behave
    // identically to the live client, whose classify() is genuinely async.
    // eslint-disable-next-line @typescript-eslint/require-await -- the method must stay async even on paths with no internal await; see comment above.
    async classify(batch: PromptBatch, options: ClassifyOptions): Promise<ClassifyResult> {
      // The cache-minimum guard is a live-client concern (it depends on
      // real token counting against the real API). A fixture replay still
      // validates that the model name is one CACHE_MINIMUM_TOKENS knows
      // about, so a test exercising an unlisted model surfaces that in the
      // same place the live client would warn about it, rather than
      // passing silently in fixture form and failing only in production.
      if (!(options.model in CACHE_MINIMUM_TOKENS)) {
        console.warn(
          `[llm/recorded] No known cache minimum for model "${options.model}" — see CACHE_MINIMUM_TOKENS in src/llm/types.ts.`,
        )
      }

      const threshold = options.escalateBelowConfidence ?? DEFAULT_ESCALATION_THRESHOLD
      const labels: MachineLabel[] = []
      const failures: ClassificationFailure[] = []

      for (const item of batch.items) {
        const recordedForItem = byItemId.get(item.id)
        if (recordedForItem === undefined || recordedForItem.length === 0) {
          throw new FatalError(
            'our-schema-violation',
            `No fixture entry recorded for item id "${item.id}". Fixtures must cover every id in the batch — see fixtures/llm/*.json.`,
          )
        }

        // First recorded entry is the bulk-model response; a second entry
        // (if present) is the adjudication-model response used on escalation.
        const [bulk, adjudicated] = recordedForItem
        if (bulk === undefined) {
          throw new FatalError(
            'our-schema-violation',
            `Fixture entries for item id "${item.id}" is empty.`,
          )
        }
        recordUsage(bulk.model, bulk.usage)
        cacheHit = cacheHit || declaredCacheHit

        const bulkIsLowConfidence =
          bulk.classification === undefined || bulk.classification.confidence < threshold

        let chosen = bulk
        if (
          bulkIsLowConfidence &&
          options.adjudicationModel !== undefined &&
          adjudicated !== undefined
        ) {
          recordUsage(adjudicated.model, adjudicated.usage)
          chosen = adjudicated
        }

        if (chosen.classification !== undefined) {
          labels.push({
            promptUuid: asRecordUuid(item.id),
            isFeedback: chosen.classification.isFeedback,
            tier: chosen.classification.tier,
            crossProject: chosen.classification.crossProject,
            dimension: chosen.classification.dimension,
            polarity: chosen.classification.polarity,
            confidence: chosen.classification.confidence,
          })
        } else if (chosen.failure !== undefined) {
          failures.push({
            itemId: item.id,
            reason: chosen.failure.reason,
            detail: chosen.failure.detail,
          })
        } else {
          throw new FatalError(
            'our-schema-violation',
            `Fixture entry for item id "${item.id}" has neither classification nor failure.`,
          )
        }
      }

      // Same DEFAULT_FAILURE_BUDGET-only policy as client.ts — ClassifyOptions
      // carries no override, so fixture replay enforces the identical budget
      // the live client does, keeping the two implementations behaviorally
      // interchangeable from a caller's perspective.
      if (exceedsFailureBudget(failures.length, batch.items.length, DEFAULT_FAILURE_BUDGET)) {
        throw new FatalError(
          'llm-exhausted',
          `Classifier failure rate ${String(failures.length)}/${String(batch.items.length)} exceeded the failure budget.`,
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
