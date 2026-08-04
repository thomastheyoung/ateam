import { describe, expect, it } from 'vitest'
import { isFatalError } from '../../src/domain/index.ts'
import type { PromptBatch } from '../../src/domain/index.ts'
import { createFixtureClassifier } from '../../src/llm/recorded.ts'
import { fixturePath } from '../helpers/fixtures.ts'

/**
 * Exercises createFixtureClassifier — the implementation EVERY other test in
 * this repo uses instead of the live client. tests/setup.ts replaces
 * globalThis.fetch with a throwing stub, so if any of this quietly imported
 * @anthropic-ai/sdk and made a real call, these tests would fail loudly
 * rather than silently pass — that is the property under test here, even
 * though no test asserts on it directly: recorded.ts has no SDK import at
 * all (see the module doc comment).
 */

function batch(items: readonly { readonly id: string; readonly text: string }[]): PromptBatch {
  return { sourcePath: fixturePath('llm', '<test>'), items }
}

describe('createFixtureClassifier — basic replay', () => {
  it('replays labels keyed by item id', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    const result = await classifier.classify(
      batch([
        { id: 'item-1', text: 'stop using var, use const' },
        { id: 'item-2', text: 'add a login page' },
        { id: 'item-3', text: 'nice work on the refactor' },
      ]),
      { model: 'claude-haiku-4-5' },
    )

    expect(result.labels).toHaveLength(3)
    expect(result.failures).toHaveLength(0)

    const first = result.labels.find((l) => l.promptUuid === 'item-1')
    expect(first?.isFeedback).toBe(true)
    expect(first?.tier).toBe('executable')
    expect(first?.confidence).toBe(0.94)

    const second = result.labels.find((l) => l.promptUuid === 'item-2')
    expect(second?.isFeedback).toBe(false)
    expect(second?.tier).toBeNull()
  })

  it('accumulates cost across the batch', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    const result = await classifier.classify(batch([{ id: 'item-1', text: 'x' }]), {
      model: 'claude-haiku-4-5',
    })

    expect(result.cost.requests).toBe(1)
    expect(result.cost.usage.input).toBe(42)
    expect(result.cost.byModel['claude-haiku-4-5']).toBe(1)
    expect(result.cost.cacheHit).toBe(true)
  })

  it('costSummary() matches the cost returned by classify() and accumulates across calls', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    const first = await classifier.classify(batch([{ id: 'item-1', text: 'x' }]), {
      model: 'claude-haiku-4-5',
    })
    expect(classifier.costSummary()).toEqual(first.cost)

    const second = await classifier.classify(batch([{ id: 'item-2', text: 'y' }]), {
      model: 'claude-haiku-4-5',
    })
    expect(second.cost.requests).toBe(2)
    expect(classifier.costSummary()).toEqual(second.cost)
  })

  it('throws a FatalError when the batch references an item with no fixture entry', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    await expect(
      classifier.classify(batch([{ id: 'never-recorded', text: 'x' }]), {
        model: 'claude-haiku-4-5',
      }),
    ).rejects.toSatisfy(
      (error: unknown) => isFatalError(error) && error.code === 'our-schema-violation',
    )
  })
})

describe('createFixtureClassifier — escalation', () => {
  it('uses the bulk response when confidence is at or above threshold', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'escalation.json')])
    const result = await classifier.classify(batch([{ id: 'low-conf-1', text: 'x' }]), {
      model: 'claude-haiku-4-5',
      adjudicationModel: 'claude-sonnet-5',
      escalateBelowConfidence: 0.3,
    })
    expect(result.labels[0]?.confidence).toBe(0.42)
    expect(result.cost.byModel['claude-sonnet-5']).toBeUndefined()
  })

  it('escalates to the adjudication model below the confidence threshold', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'escalation.json')])
    const result = await classifier.classify(batch([{ id: 'low-conf-1', text: 'x' }]), {
      model: 'claude-haiku-4-5',
      adjudicationModel: 'claude-sonnet-5',
      escalateBelowConfidence: 0.7,
    })
    expect(result.labels[0]?.confidence).toBe(0.91)
    expect(result.labels[0]?.tier).toBe('judged')
    expect(result.cost.byModel['claude-haiku-4-5']).toBe(1)
    expect(result.cost.byModel['claude-sonnet-5']).toBe(1)
  })

  it('escalates a parse-failure the same as low confidence', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'escalation.json')])
    const result = await classifier.classify(
      batch([{ id: 'parse-fail-then-escalate', text: 'x' }]),
      {
        model: 'claude-haiku-4-5',
        adjudicationModel: 'claude-sonnet-5',
      },
    )
    expect(result.failures).toHaveLength(0)
    expect(result.labels[0]?.isFeedback).toBe(false)
  })

  it('does not escalate when no adjudication model is configured', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'escalation.json')])
    const result = await classifier.classify(batch([{ id: 'low-conf-1', text: 'x' }]), {
      model: 'claude-haiku-4-5',
    })
    expect(result.labels[0]?.confidence).toBe(0.42)
    expect(result.cost.requests).toBe(1)
  })
})

describe('createFixtureClassifier — failures as values', () => {
  it('records refusal, exhausted-retries, and invalid-schema as ClassificationFailure values, not throws', async () => {
    // 2 failures must stay under the 5% budget (2/41 ≈ 4.9%) to prove
    // failures surface as ClassificationFailure values rather than tripping
    // FatalError — the budget boundary itself is exercised separately below.
    const classifier = await createFixtureClassifier([
      fixturePath('llm', 'failures.json'),
      fixturePath('llm', 'budget-exceeded.json'),
    ])
    const passing = Array.from({ length: 39 }, (_, i) => ({
      id: `ok-${String((i % 7) + 1)}`,
      text: 'z',
    }))
    const result = await classifier.classify(
      batch([{ id: 'refused', text: 'x' }, { id: 'bad-schema', text: 'y' }, ...passing]),
      { model: 'claude-haiku-4-5' },
    )
    expect(result.labels).toHaveLength(39)
    expect(result.failures).toHaveLength(2)
    expect(result.failures.map((f) => f.reason).sort()).toEqual(['invalid-schema', 'refusal'])
  })

  it('raises FatalError(llm-exhausted) once the failure rate exceeds the budget', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'budget-exceeded.json')])
    const items = Array.from({ length: 7 }, (_, i) => ({
      id: `ok-${String(i + 1)}`,
      text: 'x',
    })).concat(Array.from({ length: 3 }, (_, i) => ({ id: `fail-${String(i + 1)}`, text: 'y' })))
    await expect(
      classifier.classify(batch(items), { model: 'claude-haiku-4-5' }),
    ).rejects.toSatisfy((error: unknown) => isFatalError(error) && error.code === 'llm-exhausted')
  })

  it('stays within budget with a single isolated failure in a large batch', async () => {
    // One malformed response must not kill a run — the budget is a RATE, not
    // a zero-tolerance count. 1/21 ≈ 4.8% stays under the 5% budget.
    const classifier = await createFixtureClassifier([fixturePath('llm', 'budget-exceeded.json')])
    const passing = Array.from({ length: 20 }, (_, i) => ({
      id: `ok-${String((i % 7) + 1)}`,
      text: 'x',
    }))
    const items = [{ id: 'fail-1', text: 'y' }, ...passing]
    const result = await classifier.classify(batch(items), { model: 'claude-haiku-4-5' })
    expect(result.failures).toHaveLength(1)
    expect(result.labels).toHaveLength(20)
  })
})

describe('createFixtureClassifier — cache accounting', () => {
  it('reflects cacheHit: false fixtures in the cost summary', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'cache-miss.json')])
    const result = await classifier.classify(batch([{ id: 'cold-1', text: 'x' }]), {
      model: 'claude-opus-5',
    })
    expect(result.cost.cacheHit).toBe(false)
  })
})

describe('createFixtureClassifier — explicit fixture set', () => {
  it('only replays from the files it was constructed with', async () => {
    const classifier = await createFixtureClassifier([fixturePath('llm', 'basic.json')])
    // failures.json's "refused" id is not among the loaded fixtures.
    await expect(
      classifier.classify(batch([{ id: 'refused', text: 'x' }]), { model: 'claude-haiku-4-5' }),
    ).rejects.toSatisfy(
      (error: unknown) => isFatalError(error) && error.code === 'our-schema-violation',
    )
  })

  it('can combine multiple fixture files into one classifier', async () => {
    // 1 failure among 23 items (item-1..item-3 repeated) stays at ≈4.3%,
    // under budget, so the single failure surfaces as a value.
    const classifier = await createFixtureClassifier([
      fixturePath('llm', 'basic.json'),
      fixturePath('llm', 'failures.json'),
    ])
    const passing = Array.from({ length: 22 }, (_, i) => ({
      id: `item-${String((i % 3) + 1)}`,
      text: 'z',
    }))
    const result = await classifier.classify(batch([{ id: 'refused', text: 'y' }, ...passing]), {
      model: 'claude-haiku-4-5',
    })
    expect(result.labels).toHaveLength(22)
    expect(result.failures).toHaveLength(1)
  })
})
