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

  // THERE WAS A SECOND TEST HERE, and it is deliberately not replaced in kind.
  //
  // It passed `{ dryRun: true }` and asserted that `dryRunClassify`
  // (client.ts) was blocked by the same fetch stub. That function is gone
  // (ateam-cim.44): a dead path — unreachable in production, since the wired
  // transport is `createCliClassifier`, which never called it — whose own
  // "dry run" made real `countTokens` calls and logged full prompt text, i.e.
  // it performed the very act it claimed to gate. See `ClassifyOptions`'s doc
  // comment in `llm/types.ts` for why it was deleted rather than hardened.
  //
  // The property that test protected — "a live-client call cannot reach the
  // network under test" — is NOT lost: the test above asserts exactly it, on
  // the only entry point that remains now that `ClassifyOptions.dryRun` is
  // gone.
  //
  // BE PRECISE ABOUT WHY THAT TEST PASSES, because the obvious summary is
  // wrong. `checkCacheMinimum` is NOT an unconditional boundary: `classify()`
  // guards it with `warnedModels` (client.ts), so it runs at most once per
  // model per classifier instance, and it returns early WITHOUT a network
  // call for any model absent from `CACHE_MINIMUM_TOKENS` (client.ts). The
  // test above therefore pins the FIRST call for a LISTED model; a second
  // call on the same instance, or any call for an unlisted model, reaches the
  // network through the per-item classification loop instead. Both paths are
  // blocked by the same fetch stub, but they are different paths, and a
  // reader who believes the guard is unconditional could weaken the test
  // above on the strength of a guarantee that does not exist.
  //
  // A replacement test targeting `checkCacheMinimum` was written and then
  // removed as a DUPLICATE — same construction, same call, same
  // `NetworkForbiddenError`-as-cause assertion as the test above, differing
  // only in a string literal. Two tests asserting one property do not double
  // the coverage; they make one check look like two, so a reader counting
  // tests over-estimates what is pinned. If a second `classify()` entry point
  // ever appears, THAT is when a second boundary test earns its place —
  // pinned to the new path, not to this one.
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
