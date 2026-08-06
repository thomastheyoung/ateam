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
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import type { CorpusStats, LabelApi, PromptFilter, QueryApi } from '../../src/store/types.ts'
import {
  runSampleDraw,
  serializeSampleMeta,
  type SampleDrawDeps,
  type SampleDrawResult,
  type SamplePoolProvenance,
} from '../../src/app/sample.ts'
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

/**
 * A `CorpusStats` describing a CLEAN, non-trivial store.
 *
 * `runSampleDraw` reads `corpusStats()` on every call now (`ateam-bk8`'s
 * partial-store refusal), so this is the fixture that keeps every OTHER test
 * in this file on the draw path instead of the refusal path. Default
 * `unfinishedScanRuns: 0` is the load-bearing field; the rest exist so the
 * `pool` provenance assertions have distinguishable numbers to check rather
 * than a wall of zeros that would let a field-mixup pass.
 */
function cleanStats(overrides: Partial<CorpusStats> = {}): CorpusStats {
  return {
    filesSeen: 2864,
    filesParsed: 675,
    filesParsedDepth1: 675,
    sessions: 676,
    projects: 41,
    totalUserRecords: 90342,
    humanPrompts: 1011,
    humanPromptRateDepth1: 0.0363,
    byModel: [],
    ratesVersion: RATES_VERSION,
    unknownTypeCounts: {},
    anomalyCounts: {
      'corrupt-line': 0,
      'unknown-record-type': 0,
      'schema-mismatch': 0,
      'missing-leaf': 0,
      'orphan-record': 0,
      cycle: 0,
      'duplicate-uuid': 0,
      'unexpected-depth': 0,
      'multiple-session-ids': 0,
      'cross-file-uuid': 0,
    },
    rejectionsByField: [],
    branchStats: { sessionsWithBranches: 88, abandonedPrompts: 214, finalPathPrompts: 797 },
    lastScanRunId: 3,
    lastScanFinishedAt: '2026-08-06T04:00:00.000Z',
    unfinishedScanRuns: 0,
    ...overrides,
  }
}

/**
 * Records the filter it was handed; throws on any other QueryApi call.
 *
 * `corpusStats` used to throw `'not expected'` here, which encoded a real
 * contract: the draw did not consult corpus-level stats. `ateam-bk8` changed
 * that contract deliberately — the draw must now refuse on a partial store —
 * so the fake serves a clean `CorpusStats` by default and takes an override
 * for the tests that exercise the refusal.
 */
function fakeQuery(
  prompts: readonly Prompt[],
  stats: CorpusStats = cleanStats(),
): { readonly query: QueryApi; seen: PromptFilter[] } {
  const seen: PromptFilter[] = []
  const query: QueryApi = {
    prompts(filter: PromptFilter): readonly Prompt[] {
      seen.push(filter)
      return prompts
    },
    corpusStats: () => stats,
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

/**
 * `runSampleDraw` narrowed to its success arm, for the tests that are about
 * the DRAW rather than about the refusal.
 *
 * The `expect` is not ceremony: `runSampleDraw` now returns a union, and a
 * cast (`as SampleDrawResult`) would let a test that accidentally hits the
 * refusal path fail later with `undefined is not a function` somewhere in the
 * assertions, instead of here with the reason. Tests that WANT the refusal
 * call `runSampleDraw` directly and assert on `ok: false`.
 */
function drawOk(deps: SampleDrawDeps, opts: Parameters<typeof runSampleDraw>[1]): SampleDrawResult {
  const result = runSampleDraw(deps, opts)
  if (!result.ok) throw new Error(`expected a successful draw, got refusal: ${result.detail}`)
  return result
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

describe('runSampleDraw — partial-store refusal (ateam-bk8)', () => {
  it('refuses to draw when a scan never finished', () => {
    const { query } = fakeQuery(population(10), cleanStats({ unfinishedScanRuns: 1 }))
    const { labels, calls } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('partial-store')
    // Nothing was recorded — asserted directly, not inferred from `ok: false`.
    expect(calls).toHaveLength(0)
  })

  it('draws normally on a clean store', () => {
    // The control that keeps the guard honest: without it, a refusal hardcoded
    // to fire unconditionally passes every assertion above, and `label sample`
    // would never draw again.
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    expect(result.ok).toBe(true)
  })

  it('refuses under --no-store too', () => {
    // `--no-store` chooses not to RECORD the draw; it does not assert the pool
    // is sound, and the artifact it writes is exactly as labelable as a
    // recorded one. A guard that only fired when persisting would leave the
    // biased file on disk, which is the artifact that actually gets labeled.
    const { query } = fakeQuery(population(10), cleanStats({ unfinishedScanRuns: 1 }))
    const { labels } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(result.ok).toBe(false)
  })

  it('names the numbers an operator needs, not just that something is wrong', () => {
    const { query } = fakeQuery(
      population(10),
      cleanStats({ unfinishedScanRuns: 2, filesSeen: 2863, filesParsed: 1849, projects: 24 }),
    )
    const { labels } = fakeLabels()

    const result = runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 200, seed: 42, strategy: 'uniform', noStore: false },
    )

    if (result.ok) throw new Error('expected a refusal')
    // The real ateam-bk8 numbers. A detail that said only "partial store"
    // would leave the operator unable to tell a one-file shortfall from the
    // two-thirds truncation that actually happened.
    expect(result.detail).toContain('2 scan runs')
    expect(result.detail).toContain('1849 of 2863')
    expect(result.detail).toContain('24 projects')
  })

  it('does not consult the prompt population at all before refusing', () => {
    // The refusal comes BEFORE the draw, so nothing is constructed that a
    // caller could be tempted to write. `seen` staying empty is the evidence:
    // `drawSampleFromStore` is what calls `query.prompts`.
    const { query, seen } = fakeQuery(population(10), cleanStats({ unfinishedScanRuns: 1 }))
    const { labels } = fakeLabels()

    runSampleDraw(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    expect(seen).toHaveLength(0)
  })
})

describe('runSampleDraw — pool provenance (ateam-bk8)', () => {
  it('reports the pool as the store measured it at draw time', () => {
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()

    const result = drawOk(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    // Field-by-field against `cleanStats`'s distinct values — a `toEqual`
    // against a re-derived object would agree with itself by construction,
    // and every field here is deliberately a different number so a
    // transposition (sessions into projects, say) cannot hide.
    expect(result.pool).toEqual({
      filesSeen: 2864,
      filesParsed: 675,
      projects: 41,
      sessions: 676,
      humanPrompts: 1011,
      unfinishedScanRuns: 0,
    })
  })

  it('carries unfinishedScanRuns as 0 rather than omitting it', () => {
    // Positive evidence that the guard was satisfied, not the absence of
    // evidence that it fired — see `SamplePoolProvenance`'s doc comment. An
    // artifact from an older binary is then distinguishable from one written
    // under the guard.
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()

    const result = drawOk(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: false },
    )

    expect(result.pool.unfinishedScanRuns).toBe(0)
    expect(Object.keys(result.pool)).toContain('unfinishedScanRuns')
  })
})

describe('runSampleDraw — store wiring', () => {
  it('calls LabelApi.createSample unless --no-store, and returns its id', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = drawOk(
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

    const result = drawOk(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(result.persist()).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it("pins BOTH inhabitants of persist()'s return: present when stored, undefined when not", () => {
    const { query } = fakeQuery(population(10))
    const { labels } = fakeLabels()

    const stored = drawOk(
      { query, labels, logger: silentLogger },
      { n: 3, seed: 2, strategy: 'uniform', noStore: false },
    )
    expect(stored.persist()).not.toBeUndefined()

    const unstored = drawOk(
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

    drawOk(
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
      drawOk(
        { query, labels: explodingLabels, logger: silentLogger },
        { n: 5, seed: 1, strategy: 'uniform', noStore: false },
      ),
    ).not.toThrow()
  })

  it('persist() records exactly once and returns the assigned id', () => {
    const { query } = fakeQuery(population(10))
    const { labels, calls } = fakeLabels()

    const result = drawOk(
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

    const result = drawOk(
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

    const first = drawOk(deps, opts)
    const second = drawOk(deps, opts)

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

    const result = drawOk({ query, labels, logger: silentLogger }, { ...spec, noStore: true })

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

    const result = drawOk(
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

    drawOk({ query, labels, logger }, { n: 10, seed: 1, strategy: 'uniform', noStore: true })

    expect(warnings).toHaveLength(0)
  })
})

describe('runSampleDraw — passes the depth-1-bounded filter through drawSampleFromStore', () => {
  it('the underlying store query is asked for human: only + finalPathOnly + depth1Only', () => {
    const { query, seen } = fakeQuery(population(5))
    const { labels } = fakeLabels()

    drawOk(
      { query, labels, logger: silentLogger },
      { n: 5, seed: 1, strategy: 'uniform', noStore: true },
    )

    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({ human: 'only', finalPathOnly: true, depth1Only: true })
  })
})

describe('serializeSample cross-check (sanity, not a re-test of label/sample.ts)', () => {
  it('runSampleDraw output round-trips like drawSample output does', () => {
    const prompts = population(8)
    const { query } = fakeQuery(prompts)
    const { labels } = fakeLabels()

    const result = drawOk(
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
    // `ateam-bk8`. Distinct values per field so a serializer that dropped or
    // transposed one is visible in the assertions below rather than hidden by
    // repeated numbers.
    pool: {
      filesSeen: 2864,
      filesParsed: 675,
      projects: 41,
      sessions: 676,
      humanPrompts: 1011,
      unfinishedScanRuns: 0,
    } satisfies SamplePoolProvenance,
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
      // APPENDED, never inserted mid-list (`ateam-bk8`). Existing meta files
      // on disk were written without it; keeping the prior seven keys in
      // their original positions means an old file and a new one differ by an
      // addition at the end rather than by a wholesale reordering, which is
      // what keeps a diff of two meta files readable.
      'pool',
    ])
  })

  it('nests every pool field, in declaration order', () => {
    // Kills: a flattened `poolProjects`/`poolFilesSeen` spread onto the top
    // level (which would pass the key-order test above only until the next
    // field is added), and a dropped field — `projects` in particular, the
    // number that made ateam-bk8 legible.
    const json = serializeSampleMeta(sampleMeta)
    const parsed = JSON.parse(json) as { pool: Record<string, unknown> }
    expect(Object.keys(parsed.pool)).toEqual([
      'filesSeen',
      'filesParsed',
      'projects',
      'sessions',
      'humanPrompts',
      'unfinishedScanRuns',
    ])
    expect(parsed.pool.projects).toBe(41)
    expect(parsed.pool.humanPrompts).toBe(1011)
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
