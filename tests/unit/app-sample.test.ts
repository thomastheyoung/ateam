import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asProjectDir,
  asRecordUuid,
  asSessionId,
  silentLogger,
  type Label,
  type Prompt,
  type SampleItem,
  type SampleSpec,
} from '../../src/domain/index.ts'
import type { LogFields, Logger } from '../../src/domain/logging.ts'
import type { LabelApi, PromptFilter, QueryApi } from '../../src/store/types.ts'
import { runSampleDraw, serializeSampleMeta, type SampleDrawDeps } from '../../src/app/sample.ts'
import { drawSampleFromStore, serializeSample } from '../../src/label/sample.ts'

/**
 * `runSampleDraw` is the tested half of `label sample` — see `app/sample.ts`'s
 * doc comment for why the decisions live here rather than in `cli/label.ts`,
 * which coverage never reaches.
 */

function prompt(sessionId: string, uuid: string): Prompt {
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
  }
}

function population(n: number): Prompt[] {
  return Array.from({ length: n }, (_, i) =>
    prompt(`session-${String(i % 3).padStart(2, '0')}`, `uuid-${String(i).padStart(4, '0')}`),
  )
}

/** Records the filter it was handed; throws on any other QueryApi call. */
function fakeQuery(prompts: readonly Prompt[]): { readonly query: QueryApi; seen: PromptFilter[] } {
  const seen: PromptFilter[] = []
  const query: QueryApi = {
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
  }
  return { query, seen }
}

/** Records createSample calls and hands back sequential ids, like the real store. */
function fakeLabels(): {
  readonly labels: LabelApi
  readonly calls: { spec: SampleSpec; items: readonly SampleItem[] }[]
} {
  const calls: { spec: SampleSpec; items: readonly SampleItem[] }[] = []
  let nextId = 1
  const labels: LabelApi = {
    createSample: (spec, items) => {
      calls.push({ spec, items })
      const id = asLabelSetId(nextId)
      nextId += 1
      return id
    },
    sampleItems: () => {
      throw new Error('not expected')
    },
    upsertLabel: () => {
      throw new Error('not expected')
    },
    labels: (): readonly Label[] => {
      throw new Error('not expected')
    },
  }
  return { labels, calls }
}

/** A logger that records warn() calls without printing anything. */
function recordingLogger(): { readonly logger: Logger; readonly warnings: LogFields[] } {
  const warnings: LogFields[] = []
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (_message: string, fields?: LogFields) => {
      warnings.push(fields ?? {})
    },
    error: () => undefined,
    child: () => logger,
  }
  return { logger, warnings }
}

describe('runSampleDraw — store wiring', () => {
  it('calls LabelApi.createSample unless --no-store, and returns its id', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    // Calling createSample is now deferred to persist(): it must not have
    // happened yet from runSampleDraw alone.
    expect(calls).toHaveLength(0)
    expect(result.persist()).toBe(1)
    expect(calls).toHaveLength(1)
  })

  it('--no-store draws and serializes without ever calling createSample, even when persist() is invoked', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(result.persist()).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it("pins BOTH inhabitants of persist()'s return: present when stored, undefined when not", () => {
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()

    const stored = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 3, seed: 2, strategy: 'uniform', noStore: false },
    )
    expect(stored.persist()).not.toBeUndefined()

    const unstored = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 3, seed: 2, strategy: 'uniform', noStore: true },
    )
    expect(unstored.persist()).toBeUndefined()
  })
})

describe('runSampleDraw — persist() is a thunk, not an effect already performed', () => {
  it('runSampleDraw alone records nothing: createSample is never called until persist() runs', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    // This is the property the whole change exists for: the store must not
    // have been touched by the draw itself, regardless of what the caller
    // does with the result afterward (including never calling persist()).
    expect(calls).toHaveLength(0)
  })

  it('runSampleDraw alone never reaches a LabelApi whose createSample throws — the strongest form: not merely unrecorded, but unreached', () => {
    const { query } = fakeQuery(population(10))
    const explodingLabels: LabelApi = {
      createSample: () => {
        throw new Error('createSample must not be called by runSampleDraw itself')
      },
      sampleItems: () => {
        throw new Error('not expected')
      },
      upsertLabel: () => {
        throw new Error('not expected')
      },
      labels: (): readonly Label[] => {
        throw new Error('not expected')
      },
    }

    // If runSampleDraw called createSample eagerly (the original defect this
    // change fixes), this would throw. It must not.
    expect(() =>
      runSampleDraw(
        { query, labels: explodingLabels, logger: silentLogger },
        { n: 5, seed: 1, strategy: 'uniform', noStore: false },
      ),
    ).not.toThrow()
  })

  it('persist() records exactly once and returns the assigned id', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    const id = result.persist()

    expect(calls).toHaveLength(1)
    expect(id).toBe(1)
  })

  it('under --no-store, persist() returns undefined and never calls createSample', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    const id = result.persist()

    expect(id).toBeUndefined()
    expect(calls).toHaveLength(0)
  })
})

describe('runSampleDraw — byte-identity (criterion 3)', () => {
  it('two draws with the same seed produce byte-identical artifactJson, even though createSample returns different ids', () => {
    const { query } = fakeQuery(population(30))
    const { labels, calls } = fakeLabels()
    const deps: SampleDrawDeps = { query, labels, logger: silentLogger }
    const opts = { n: 10, seed: 42, strategy: 'uniform' as const, noStore: false }

    const first = runSampleDraw(deps, opts)
    const second = runSampleDraw(deps, opts)

    // Neither draw has recorded anything yet — persist() is a thunk, so the
    // ids below are assigned in the order persist() is CALLED, not the order
    // runSampleDraw returned.
    expect(calls).toHaveLength(0)
    const firstId = first.persist()
    const secondId = second.persist()

    // The store assigned different ids...
    expect(calls[0]?.spec).not.toHaveProperty('id')
    expect(firstId).toBe(1)
    expect(secondId).toBe(2)
    // ...but the artifact bytes never carry a store-assigned id, so they agree.
    expect(first.artifactJson).toBe(second.artifactJson)
    expect(first.artifactJson).not.toContain('"id"')
  })

  it('artifactJson matches serializeSample(drawSampleFromStore(...)) directly', () => {
    const prompts = population(20)
    const { query } = fakeQuery(prompts)
    const { labels } = fakeLabels()
    const spec = { n: 6, seed: 7, strategy: 'uniform' as const }

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { ...spec, noStore: true },
    )

    // fakeQuery ignores the filter and always returns the full population, so
    // calling drawSampleFromStore directly with the same query/spec draws
    // from the identical input and must serialize identically.
    const direct = serializeSample(drawSampleFromStore(query, spec))
    expect(result.artifactJson).toBe(direct)
    expect(result.itemCount).toBe(6)
    expect(result.artifactJson.endsWith('\n')).toBe(true)
  })
})

describe('runSampleDraw — small-population warning', () => {
  it('warns via logger when the drawn population is smaller than --n', () => {
    const { query } = fakeQuery(population(3))
    const { labels } = fakeLabels()
    const { logger, warnings } = recordingLogger()

    const result = runSampleDraw(
      { query, labels, logger },
      { n: 10, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(result.itemCount).toBe(3)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ requested: 10, drawn: 3 })
  })

  it('does not warn when the population meets or exceeds --n', () => {
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()
    const { logger, warnings } = recordingLogger()

    runSampleDraw({ query, labels, logger }, { n: 10, seed: 1, strategy: 'uniform', noStore: true })

    expect(warnings).toHaveLength(0)
  })
})

describe('runSampleDraw — passes the depth-1-bounded filter through drawSampleFromStore', () => {
  it('the underlying store query is asked for humanOnly + finalPathOnly + depth1Only', () => {
    const { query, seen } = fakeQuery(population(5))
    const { labels } = fakeLabels()

    runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({ humanOnly: true, finalPathOnly: true, depth1Only: true })
  })
})

describe('serializeSample cross-check (sanity, not a re-test of label/sample.ts)', () => {
  it('runSampleDraw output round-trips like drawSample output does', () => {
    const prompts = population(8)
    const { query } = fakeQuery(prompts)
    const { labels } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 4, seed: 3, strategy: 'uniform', noStore: true },
    )
    const parsedBack = JSON.parse(result.artifactJson) as { items: unknown[] }
    expect(parsedBack.items).toHaveLength(4)
  })
})

describe('serializeSampleMeta (ateam-cim.43)', () => {
  const sampleMeta = {
    schemaVersion: 1 as const,
    labelSetId: asLabelSetId(1),
    createdAt: '2026-08-05T12:00:00.000Z',
    dbPath: '/tmp/ateam.db',
    spec: { n: 5, seed: 42, strategy: 'uniform' as const },
    artifactPath: 'out/sample.json',
    artifactSha256: 'a'.repeat(64),
  }

  it('is pure: the same input produces byte-identical output on repeated calls', () => {
    // Kills: any hidden dependency on `new Date()`, `Math.random`, or other
    // ambient state sneaking into the function despite the injected fields.
    const first = serializeSampleMeta(sampleMeta)
    const second = serializeSampleMeta(sampleMeta)
    expect(first).toBe(second)
  })

  it('serializes with 2-space indent and a trailing newline, matching serializeSample', () => {
    // Kills: a compact JSON.stringify (no indent argument) or a missing
    // trailing newline, either of which would make this file's format
    // disagree with serializeSample's and machine-pass's bandJson.
    const json = serializeSampleMeta(sampleMeta)
    expect(json.endsWith('\n')).toBe(true)
    expect(json).toBe(`${JSON.stringify(sampleMeta, null, 2)}\n`)
  })

  it('emits keys in the fixed declaration order', () => {
    // Kills: a reordering of SampleMeta's fields (or building the object via
    // spread from an unordered source) that would silently change the byte
    // stream even though the parsed value stays deep-equal.
    const json = serializeSampleMeta(sampleMeta)
    const parsed = JSON.parse(json) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual([
      'schemaVersion',
      'labelSetId',
      'createdAt',
      'dbPath',
      'spec',
      'artifactPath',
      'artifactSha256',
    ])
  })

  it('the injected createdAt timestamp appears verbatim, never recomputed', () => {
    // Kills: a `new Date().toISOString()` call inside serializeSampleMeta
    // that would ignore the injected value (or worse, call the real clock).
    const json = serializeSampleMeta(sampleMeta)
    expect(json).toContain('"createdAt": "2026-08-05T12:00:00.000Z"')
  })

  it('carries labelSetId, dbPath, artifactPath, and artifactSha256 through unchanged', () => {
    // Kills: a typo'd field name or a value substitution (e.g. hashing
    // dbPath instead of the artifact) that unit tests on the CLI wiring
    // alone might not catch as clearly as a direct field-by-field check.
    const parsed = JSON.parse(serializeSampleMeta(sampleMeta)) as Record<string, unknown>
    expect(parsed.labelSetId).toBe(1)
    expect(parsed.dbPath).toBe('/tmp/ateam.db')
    expect(parsed.artifactPath).toBe('out/sample.json')
    expect(parsed.artifactSha256).toBe('a'.repeat(64))
    expect(parsed.spec).toEqual({ n: 5, seed: 42, strategy: 'uniform' })
  })
})
