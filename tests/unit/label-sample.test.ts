import { describe, expect, it } from 'vitest'
import { asProjectDir, asRecordUuid, asSessionId, type Prompt } from '../../src/domain/index.ts'
import {
  drawSample,
  drawSampleFromStore,
  parseSampleArtifact,
  SAMPLE_PROMPT_FILTER,
  serializeSample,
  type SampleArtifact,
} from '../../src/label/sample.ts'
import type { PromptFilter, QueryApi } from '../../src/store/types.ts'

/**
 * `drawSample` is the one place criterion 3's byte-identity claim is proven.
 * The generator and shuffle already carry their own vectors in
 * `label-random.test.ts`; what this file adds is the input-order sort, the
 * hashing wire-up, and the serialized-bytes assertion the criterion actually
 * states.
 */

function prompt(sessionId: string, uuid: string, overrides: Partial<Prompt> = {}): Prompt {
  return {
    uuid: asRecordUuid(uuid),
    sessionId: asSessionId(sessionId),
    projectDir: asProjectDir('-Users-tlj-local-ateam'),
    text: `prompt text for ${uuid}`,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitBranch: null,
    cwd: null,
    ...overrides,
  }
}

/** A population large enough that shuffling and slicing are both exercised. */
function population(n: number): Prompt[] {
  return Array.from({ length: n }, (_, i) =>
    prompt(`session-${String(i % 5).padStart(2, '0')}`, `uuid-${String(i).padStart(4, '0')}`),
  )
}

describe('drawSample — reproducibility (criterion 3)', () => {
  it('produces byte-identical SERIALIZED output across two draws with the same seed', () => {
    // Deep-equal is not what criterion 3 asks for. Two structurally-equal
    // objects can still serialize differently if key order or numeric
    // formatting differs, and criterion 3 is stated in terms of the file
    // written to disk — so the assertion has to be on that string.
    const prompts = population(50)
    const spec = { n: 10, seed: 42, strategy: 'uniform' as const }

    const first = serializeSample(drawSample(prompts, spec))
    const second = serializeSample(drawSample(prompts, spec))

    expect(first).toBe(second)
  })

  it('produces byte-identical output even when the input arrives in a different order', () => {
    // The redundant sort is the whole point: QueryApi.prompts() promises
    // (sessionId, uuid) order, but this proves drawSample does not merely
    // trust that promise.
    const prompts = population(30)
    const shuffledInput = [...prompts].reverse()
    const spec = { n: 8, seed: 7, strategy: 'uniform' as const }

    const fromSorted = serializeSample(drawSample(prompts, spec))
    const fromReversed = serializeSample(drawSample(shuffledInput, spec))

    expect(fromSorted).toBe(fromReversed)
  })

  it('produces byte-identical output under round-trip through parseSampleArtifact', () => {
    const prompts = population(20)
    const spec = { n: 5, seed: 99, strategy: 'uniform' as const }

    const drawn = drawSample(prompts, spec)
    const serialized = serializeSample(drawn)
    const roundTripped = parseSampleArtifact(serialized)

    expect(serializeSample(roundTripped)).toBe(serialized)
  })

  it('differs across seeds', () => {
    const prompts = population(50)
    const a = serializeSample(drawSample(prompts, { n: 10, seed: 1, strategy: 'uniform' }))
    const b = serializeSample(drawSample(prompts, { n: 10, seed: 2, strategy: 'uniform' }))
    expect(a).not.toBe(b)
  })

  it('stable-sorts by (sessionId, uuid) before shuffling, ignoring input order', () => {
    // If the sort were missing or unstable, feeding the same multiset in two
    // different orders could produce two different shuffles from the same
    // seed. This directly targets that failure mode, independent of the
    // serialized-bytes test above.
    const a = [prompt('s1', 'u1'), prompt('s1', 'u2'), prompt('s0', 'u1')]
    const b = [prompt('s0', 'u1'), prompt('s1', 'u2'), prompt('s1', 'u1')]
    const spec = { n: 3, seed: 5, strategy: 'uniform' as const }

    expect(drawSample(a, spec).items.map((i) => i.promptUuid)).toEqual(
      drawSample(b, spec).items.map((i) => i.promptUuid),
    )
  })
})

describe('drawSample — sampling behaviour', () => {
  it('assigns position 0..n-1, freezing draw order', () => {
    const prompts = population(20)
    const drawn = drawSample(prompts, { n: 6, seed: 3, strategy: 'uniform' })
    expect(drawn.items.map((i) => i.position)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('carries text and promptSha256 computed by the shared hasher', async () => {
    const { promptSha256 } = await import('../../src/corpus/text.ts')
    const prompts = population(5)
    const drawn = drawSample(prompts, { n: 5, seed: 1, strategy: 'uniform' })

    for (const item of drawn.items) {
      const source = prompts.find((p) => p.uuid === item.promptUuid)
      expect(source).toBeDefined()
      expect(item.text).toBe(source?.text)
      expect(item.promptSha256).toBe(promptSha256(source?.text ?? ''))
    }
  })

  it('returns the whole (shuffled) population when n exceeds it, without throwing', () => {
    const prompts = population(5)
    const drawn = drawSample(prompts, { n: 100, seed: 1, strategy: 'uniform' })
    expect(drawn.items).toHaveLength(5)
    expect(new Set(drawn.items.map((i) => i.promptUuid)).size).toBe(5)
  })

  it('draws no duplicate prompts', () => {
    const prompts = population(40)
    const drawn = drawSample(prompts, { n: 15, seed: 11, strategy: 'uniform' })
    expect(new Set(drawn.items.map((i) => i.promptUuid)).size).toBe(15)
  })
})

describe('drawSample — stratified strategy', () => {
  it('draws from every project bucket present, not just the largest', () => {
    const prompts = [
      ...Array.from({ length: 40 }, (_, i) =>
        prompt('s-a', `a-${String(i)}`, { projectDir: asProjectDir('proj-a') }),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        prompt('s-b', `b-${String(i)}`, { projectDir: asProjectDir('proj-b') }),
      ),
    ]
    const drawn = drawSample(prompts, { n: 20, seed: 4, strategy: 'stratified' })

    const projects = new Set(
      drawn.items.map((item) => {
        const source = prompts.find((p) => p.uuid === item.promptUuid)
        return source?.projectDir
      }),
    )
    expect(projects.has(asProjectDir('proj-a'))).toBe(true)
    expect(projects.has(asProjectDir('proj-b'))).toBe(true)
  })

  it('is byte-identical across two draws with the same seed', () => {
    const prompts = population(60)
    const spec = { n: 20, seed: 42, strategy: 'stratified' as const }
    expect(serializeSample(drawSample(prompts, spec))).toBe(
      serializeSample(drawSample(prompts, spec)),
    )
  })

  it('draws exactly n items total', () => {
    const prompts = population(37)
    const drawn = drawSample(prompts, { n: 12, seed: 6, strategy: 'stratified' })
    expect(drawn.items).toHaveLength(12)
  })
})

describe('serializeSample / parseSampleArtifact', () => {
  it('omits spec.id from the serialized form when absent', () => {
    const artifact: SampleArtifact = { spec: { n: 1, seed: 1, strategy: 'uniform' }, items: [] }
    expect(serializeSample(artifact)).not.toContain('"id"')
  })

  it('parseSampleArtifact rejects malformed JSON as a fatal error', async () => {
    const { FatalError } = await import('../../src/domain/index.ts')
    expect(() => parseSampleArtifact('not json')).toThrow(FatalError)
  })

  it('parseSampleArtifact rejects a well-formed JSON value with the wrong shape', async () => {
    const { FatalError } = await import('../../src/domain/index.ts')
    expect(() => parseSampleArtifact('{"spec": {}, "items": "not-an-array"}')).toThrow(FatalError)
  })

  it('parseSampleArtifact rejects an item missing a required field', async () => {
    const { FatalError } = await import('../../src/domain/index.ts')
    const raw = JSON.stringify({
      spec: { n: 1, seed: 1, strategy: 'uniform' },
      items: [{ promptUuid: 'u1', position: 0, text: 'x' }], // no promptSha256
    })
    expect(() => parseSampleArtifact(raw)).toThrow(FatalError)
  })
})

describe('drawSampleFromStore — the final-path human-only filter', () => {
  /**
   * Records the filter it was handed. Everything else throws, so a query this
   * wrapper is not supposed to make fails loudly rather than returning [].
   */
  function recordingQuery(prompts: readonly Prompt[]): {
    readonly query: QueryApi
    readonly seen: PromptFilter[]
  } {
    const seen: PromptFilter[] = []
    const query = {
      prompts(filter: PromptFilter): readonly Prompt[] {
        seen.push(filter)
        return prompts
      },
      corpusStats: () => {
        throw new Error('not expected')
      },
      depth1UserRecordCount: () => {
        throw new Error('not expected')
      },
      pruneMissingFiles: () => {
        throw new Error('not expected')
      },
      saveBaselineMetrics: () => {
        throw new Error('not expected')
      },
      baselineMetrics: () => {
        throw new Error('not expected')
      },
    } satisfies QueryApi
    return { query, seen }
  }

  it('asks the store for human, final-path prompts only', () => {
    // The rule this pins: abandoned-branch prompts are text the author rewound
    // and replaced, so labeling them would score M1's classifier against
    // retracted input. Nothing else in the suite verifies the filter is
    // actually PASSED — every other test calls drawSample directly with
    // hand-built prompts that are all human and all on the final path, so a
    // wrapper that queried unfiltered would look identical.
    const { query, seen } = recordingQuery([prompt('s1', 'u1'), prompt('s1', 'u2')])

    drawSampleFromStore(query, { n: 2, seed: 42, strategy: 'uniform' })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({ humanOnly: true, finalPathOnly: true, depth1Only: true })
  })

  it('exposes that same filter as a named constant', () => {
    expect(SAMPLE_PROMPT_FILTER).toEqual({
      humanOnly: true,
      finalPathOnly: true,
      depth1Only: true,
    })
  })

  it('produces the same artifact as drawSample over the same prompts', () => {
    // The wrapper adds the filter and nothing else; if it ever reordered or
    // re-derived anything, byte identity with the direct call would break.
    const prompts = [prompt('s1', 'u1'), prompt('s2', 'u2'), prompt('s1', 'u3')]
    const spec = { n: 2, seed: 42, strategy: 'uniform' } as const
    const { query } = recordingQuery(prompts)

    expect(serializeSample(drawSampleFromStore(query, spec))).toBe(
      serializeSample(drawSample(prompts, spec)),
    )
  })
})
