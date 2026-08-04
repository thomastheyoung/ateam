import Anthropic from '@anthropic-ai/sdk'
import { describe, expect, it } from 'vitest'
import type { PromptBatch } from '../../src/domain/index.ts'
import { createLiveClassifier } from '../../src/llm/client.ts'
import { createFixtureClassifier } from '../../src/llm/recorded.ts'
import { NetworkForbiddenError, TEST_API_KEY } from '../setup.ts'
import { fixturePath, readFixture } from '../helpers/fixtures.ts'

/** maxRetries: 0 keeps these tests fast — the SDK's own connection-error retry loop otherwise adds real wall-clock delay against a synchronously-throwing fetch stub. */
function noRetryClient(): Anthropic {
  return new Anthropic({ maxRetries: 0 })
}

/**
 * The network boundary, end to end.
 *
 * Two properties this suite exists to prove, not merely assume:
 *
 * 1. The LIVE client, constructed for real and pointed at a real-shaped
 *    PromptBatch, dies loudly the instant it tries to reach the network —
 *    it does not matter that ANTHROPIC_API_KEY is a dummy (tests/setup.ts
 *    sets TEST_API_KEY), because the request never gets far enough to be
 *    rejected for auth; globalThis.fetch itself throws first.
 * 2. A PromptBatch is the only thing classify() accepts, and it is
 *    reviewable-before-sending: this test builds one exactly the way `label
 *    sample` would (a JSON file materialized on disk), not an in-memory
 *    array assembled ad hoc, so the fixture doubles as documentation of the
 *    on-disk shape the CLI boundary produces.
 */

describe('createLiveClassifier — network boundary', () => {
  it('throws NetworkForbiddenError on the first real call, proving no test can silently reach the API', async () => {
    expect(process.env.ANTHROPIC_API_KEY).toBe(TEST_API_KEY)

    const classifier = createLiveClassifier(noRetryClient())
    const batch: PromptBatch = {
      sourcePath: fixturePath('llm', '<integration-test>'),
      items: [{ id: 'p1', text: 'use tabs, not spaces' }],
    }

    // classify() calls messages.countTokens() first (the cache-minimum
    // guard), which is itself a network call — so the throw is expected
    // there, before a single classification request is ever attempted. The
    // SDK wraps the fetch stub's throw in its own APIConnectionError, with
    // the original NetworkForbiddenError preserved as `.cause` — so assert
    // on the cause chain rather than the outermost error type.
    await expect(classifier.classify(batch, { model: 'claude-haiku-4-5' })).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && error.cause instanceof NetworkForbiddenError,
    )
  })

  it('dry-run also reaches for the network via countTokens, and is equally blocked', async () => {
    // dry-run's entire purpose is "reviewable before spending money" — that
    // guarantee is worthless if dry-run itself could quietly call the API.
    // countTokens is real API usage (unbilled as inference, but still a
    // network call), so it must be stopped by the same fetch stub.
    const classifier = createLiveClassifier(noRetryClient())
    const batch: PromptBatch = {
      sourcePath: fixturePath('llm', '<integration-test>'),
      items: [{ id: 'p1', text: 'x' }],
    }
    await expect(
      classifier.classify(batch, { model: 'claude-haiku-4-5', dryRun: true }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && error.cause instanceof NetworkForbiddenError,
    )
  })
})

describe('PromptBatch — the structural network boundary', () => {
  it('classify() accepts only a PromptBatch shape, materialized on disk like `label sample` would produce', async () => {
    // Load the fixture as JSON from disk (as label/sample.ts's output would
    // be read back), not as an in-memory literal — the point being proven is
    // that the classifier's input is a file, not a live query.
    const raw: unknown = JSON.parse(readFixture('llm', 'sample-batch.json'))
    const batch = raw as PromptBatch

    expect(batch.sourcePath).toBeTypeOf('string')
    expect(Array.isArray(batch.items)).toBe(true)

    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    const result = await classifier.classify(batch, { model: 'claude-haiku-4-5' })
    expect(result.labels.length + result.failures.length).toBe(batch.items.length)
  })

  it('carries prompt text and a batch-local id only — no cwd, git branch, session id, or timestamp fields', () => {
    // This is the privacy property from ADR-0002 made an assertion: the
    // payload type has exactly two fields per item, so there is no field to
    // accidentally populate with something sensitive.
    const raw: unknown = JSON.parse(readFixture('llm', 'sample-batch.json'))
    const batch = raw as PromptBatch
    for (const item of batch.items) {
      expect(Object.keys(item).sort()).toEqual(['id', 'text'])
    }
  })
})
