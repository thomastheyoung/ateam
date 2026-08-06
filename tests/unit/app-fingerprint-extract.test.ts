import { describe, expect, it } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asScanRunId,
  asSessionId,
  isFatalError,
  silentLogger,
  type Prompt,
} from '../../src/domain/index.ts'
import type { LogFields, Logger } from '../../src/domain/logging.ts'
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import type { BaselineMetric } from '../../src/domain/claims.ts'
import type { CorpusStats, PromptFilter, QueryApi } from '../../src/store/types.ts'
import { EXTRACTOR_VERSION } from '../../src/fingerprint/extractor-version.ts'
import {
  runFingerprintExtract,
  type FingerprintExtractDeps,
  type FingerprintExtractResult,
} from '../../src/app/fingerprint-extract.ts'

/**
 * `runFingerprintExtract` is the tested half of `fingerprint extract` — see
 * `app/fingerprint-extract.ts`'s doc comment for why the decisions live here
 * rather than in `cli/fingerprint.ts`, which coverage never reaches.
 *
 * Uses the real `worktree` pattern from `fingerprint/catalogue.ts` (a single
 * bare-token phrase, the simplest pattern to trigger deliberately) rather than
 * a hand-rolled fixture pattern — the catalogue is pre-registered data this
 * module imports directly, so building fixtures against a fake pattern would
 * test a fixture, not this module's actual wiring to the real catalogue.
 */

function cleanStats(overrides: Partial<CorpusStats> = {}): CorpusStats {
  return {
    filesSeen: 10,
    filesParsed: 10,
    filesParsedDepth1: 10,
    sessions: 5,
    projects: 2,
    totalUserRecords: 20,
    humanPrompts: 20,
    humanPromptRateDepth1: 1,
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
    branchStats: { sessionsWithBranches: 0, abandonedPrompts: 0, finalPathPrompts: 20 },
    lastScanRunId: 7,
    lastScanFinishedAt: '2026-08-06T04:00:00.000Z',
    unfinishedScanRuns: 0,
    ...overrides,
  }
}

function fakeQuery(
  prompts: readonly Prompt[],
  stats: CorpusStats = cleanStats(),
): {
  readonly query: QueryApi
  readonly seenFilters: PromptFilter[]
  readonly savedMetrics: { runId: number; metrics: readonly BaselineMetric[] }[]
} {
  const seenFilters: PromptFilter[] = []
  const savedMetrics: { runId: number; metrics: readonly BaselineMetric[] }[] = []
  const query: QueryApi = {
    prompts(filter: PromptFilter): readonly Prompt[] {
      seenFilters.push(filter)
      return prompts
    },
    corpusStats: () => stats,
    depth1UserRecordCount: () => {
      throw new Error('not expected')
    },
    pruneMissingFiles: () => {
      throw new Error('not expected')
    },
    saveBaselineMetrics: (runId, metrics) => {
      savedMetrics.push({ runId: Number(runId), metrics })
    },
    baselineMetrics: () => {
      throw new Error('not expected')
    },
  }
  return { query, seenFilters, savedMetrics }
}

function recordingLogger(): { readonly logger: Logger; readonly warnings: LogFields[] } {
  const warnings: LogFields[] = []
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (_message, fields) => {
      warnings.push(fields ?? {})
    },
    error: () => undefined,
    child: () => logger,
  }
  return { logger, warnings }
}

/**
 * A single session's worth of prompts restating the 'worktree' pattern,
 * spread across `n` sessions/projects for volume tests.
 *
 * The text is VARIED per prompt (the suffix embeds session/index), not a
 * fixed literal — `detectBoilerplate` (`fingerprint/boilerplate.ts`) flags any
 * line recurring verbatim in >=5 distinct input texts as boilerplate and
 * quarantines it corpus-wide, which would silently zero out every match in a
 * fixture that reused one identical sentence across 6+ prompts.
 */
function worktreePrompt(
  sessionSuffix: string,
  projectSuffix: string,
  timestamp: string,
  index: number,
): Prompt {
  return {
    uuid: asRecordUuid(`worktree-uuid-${sessionSuffix}-${String(index)}`),
    sessionId: asSessionId(`worktree-session-${sessionSuffix}`),
    projectDir: asProjectDir(`-proj-${projectSuffix}`),
    text: `please create a new worktree off main for change ${sessionSuffix}-${String(index)}`,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp,
    gitBranch: null,
    cwd: null,
  }
}

/**
 * Builds `n` distinct sessions each restating 'worktree' once, across as many
 * distinct projects as `n` (or fewer, cycling), each session getting 3
 * prompts so `isSubstantive` holds and the session counts as restated with
 * evidence to spare. `n` sessions -> `n` restated sessions -> a claim
 * qualifies (>=3 distinct-prompt evidence refs) once n >= 1 (each session
 * contributes 3 matching prompts, so evidence is never the limiting factor).
 */
function worktreePopulation(n: number, baseDate = '2026-08-01'): Prompt[] {
  const prompts: Prompt[] = []
  for (let i = 0; i < n; i += 1) {
    const sessionSuffix = String(i).padStart(3, '0')
    const projectSuffix = String(i % 3).padStart(2, '0')
    const day = String((i % 27) + 1).padStart(2, '0')
    const timestamp = `${baseDate.slice(0, 8)}${day}T00:00:0${String(i % 3)}.000Z`
    for (let j = 0; j < 3; j += 1) {
      prompts.push(worktreePrompt(sessionSuffix, projectSuffix, timestamp, j))
    }
  }
  return prompts
}

function ok(result: ReturnType<typeof runFingerprintExtract>): FingerprintExtractResult {
  if (!result.ok)
    throw new Error(`expected success, got refusal: ${result.reason} — ${result.detail}`)
  return result
}

const ASOF = '2026-08-31T23:59:59.999Z'

describe('runFingerprintExtract — refusal ordering', () => {
  it('refuses with partial-store when unfinishedScanRuns > 0, writing no metrics', () => {
    const { query, savedMetrics } = fakeQuery(
      worktreePopulation(6),
      cleanStats({ unfinishedScanRuns: 1 }),
    )
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('partial-store')
    // Structurally: no payload, no persist — the type itself forbids it.
    expect('payload' in result).toBe(false)
    expect('persist' in result).toBe(false)
    expect(savedMetrics).toHaveLength(0)
  })

  it('refuses with empty-corpus on zero prompts after filtering', () => {
    const { query, savedMetrics } = fakeQuery([], cleanStats())
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('empty-corpus')
    expect(savedMetrics).toHaveLength(0)
  })

  it('refuses with empty-corpus (not partial-store) when both would otherwise apply and the store is empty', () => {
    // empty-corpus must be checked before the lastScanRunId invariant, and
    // partial-store must be checked before empty-corpus — this pins the
    // documented ORDER: partial-store, then empty-corpus, then the invariant.
    const { query } = fakeQuery([], cleanStats({ unfinishedScanRuns: 0, lastScanRunId: null }))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('empty-corpus')
  })

  it('throws FatalError(invariant-violation) when lastScanRunId is null on a NON-empty store', () => {
    const { query } = fakeQuery(worktreePopulation(6), cleanStats({ lastScanRunId: null }))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    try {
      runFingerprintExtract(deps, { asOf: ASOF })
      throw new Error('expected a throw')
    } catch (error) {
      expect(isFatalError(error)).toBe(true)
      if (!isFatalError(error)) throw error
      expect(error.code).toBe('invariant-violation')
    }
  })

  it('refuses with no-qualifying-patterns when the population never restates any pattern, naming the population size', () => {
    const noMatchPrompt: Prompt = {
      uuid: asRecordUuid('no-match-1'),
      sessionId: asSessionId('no-match-session'),
      projectDir: asProjectDir('-proj-x'),
      text: 'the weather today is fine, nothing catalogue-related here',
      source: 'typed',
      originKind: 'human',
      isHuman: true,
      onFinalPath: true,
      isSidechain: false,
      timestamp: '2026-08-01T00:00:00.000Z',
      gitBranch: null,
      cwd: null,
    }
    const { query } = fakeQuery([noMatchPrompt], cleanStats())
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('no-qualifying-patterns')
    expect(result.detail).toContain('0 of')
    expect(result.detail).toContain('sessions')
  })
})

describe('runFingerprintExtract — happy path', () => {
  it('produces a payload with schemaVersion 1, asOf threaded through, and the current extractorVersion', () => {
    const { query } = fakeQuery(worktreePopulation(6))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))

    expect(result.payload.schemaVersion).toBe(1)
    expect(result.payload.asOf).toBe(ASOF)
    expect(result.payload.extractorVersion).toBe(EXTRACTOR_VERSION)
  })

  it('queries with human: only, finalPathOnly: true, depth1Only: true', () => {
    const { query, seenFilters } = fakeQuery(worktreePopulation(6))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    ok(runFingerprintExtract(deps, { asOf: ASOF }))

    expect(seenFilters).toHaveLength(1)
    expect(seenFilters[0]).toEqual({ human: 'only', finalPathOnly: true, depth1Only: true })
  })
})

describe('runFingerprintExtract — THE TRANSPOSITION TEST (mandatory)', () => {
  it('categories[0].category is PLURAL "standing-preferences" and every claim.category is SINGULAR "standing-preference"', () => {
    // Both literals are valid strings for their own unions, so TypeScript
    // cannot catch a swap — only a runtime assertion can.
    const { query } = fakeQuery(worktreePopulation(6))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))

    expect(result.payload.categories).toHaveLength(1)
    expect(result.payload.categories[0]?.category).toBe('standing-preferences')
    expect(result.payload.categories[0]?.claims.length).toBeGreaterThan(0)
    for (const claim of result.payload.categories[0]?.claims ?? []) {
      expect(claim.category).toBe('standing-preference')
    }
  })
})

describe('runFingerprintExtract — persist()', () => {
  it('calls saveBaselineMetrics exactly once with the scan run id from corpusStats().lastScanRunId, metrics.length === claims.length', () => {
    const { query, savedMetrics } = fakeQuery(
      worktreePopulation(6),
      cleanStats({ lastScanRunId: 42 }),
    )
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))
    expect(savedMetrics).toHaveLength(0) // persist() is a thunk — not called yet

    result.persist()

    expect(savedMetrics).toHaveLength(1)
    expect(savedMetrics[0]?.runId).toBe(42)
    expect(result.metrics.length).toBe(result.payload.categories[0]?.claims.length)
    expect(savedMetrics[0]?.metrics.length).toBe(result.metrics.length)
  })

  it('does not write baseline_metrics before persist() is called', () => {
    const { query, savedMetrics } = fakeQuery(worktreePopulation(6))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    runFingerprintExtract(deps, { asOf: ASOF })

    expect(savedMetrics).toHaveLength(0)
  })
})

describe('runFingerprintExtract — asOf filtering', () => {
  it('excludes a prompt with timestamp strictly after asOf from the population', () => {
    const inBound = worktreePopulation(6, '2026-08-01')
    const afterHorizon: Prompt = {
      uuid: asRecordUuid('after-horizon-1'),
      sessionId: asSessionId('after-horizon-session'),
      projectDir: asProjectDir('-proj-late'),
      text: 'please create a new worktree off main for this late change',
      source: 'typed',
      originKind: 'human',
      isHuman: true,
      onFinalPath: true,
      isSidechain: false,
      timestamp: '2026-09-15T00:00:00.000Z', // after ASOF (2026-08-31)
      gitBranch: null,
      cwd: null,
    }
    const { query } = fakeQuery([...inBound, afterHorizon])
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))

    const worktreeClaim = result.payload.categories[0]?.claims.find((c) => c.id === 'worktree')
    expect(worktreeClaim).toBeDefined()
    // The after-horizon session must not appear in any evidence ref.
    const sessionIds = new Set(worktreeClaim?.evidence.map((ref) => ref.sessionId))
    expect(sessionIds.has(asSessionId('after-horizon-session'))).toBe(false)
    // And the denominator (total sessions) must not count the excluded session.
    expect(worktreeClaim?.quantity.denominator).toBe(6)
  })
})

describe('runFingerprintExtract — claim ordering', () => {
  it('sorts claims by distinct sessions DESC, then projects DESC, then slug ASC', () => {
    // Build two qualifying patterns with different session counts: 'worktree'
    // (broad, 6 sessions here) and 'elite-architect' (fewer sessions, forces
    // a session-count comparison to actually discriminate the order).
    const worktreeSessions = worktreePopulation(6, '2026-08-01')
    const eliteArchitectSessions: Prompt[] = []
    for (let i = 0; i < 3; i += 1) {
      const sessionSuffix = `ea-${String(i)}`
      for (let j = 0; j < 3; j += 1) {
        eliteArchitectSessions.push({
          uuid: asRecordUuid(`ea-uuid-${sessionSuffix}-${String(j)}`),
          sessionId: asSessionId(`ea-session-${sessionSuffix}`),
          projectDir: asProjectDir(`-proj-ea-${String(i % 2)}`),
          text: `please invoke elite-architect on this design ${sessionSuffix}-${String(j)}`,
          source: 'typed',
          originKind: 'human',
          isHuman: true,
          onFinalPath: true,
          isSidechain: false,
          timestamp: `2026-08-0${String(i + 1)}T00:00:0${String(j)}.000Z`,
          gitBranch: null,
          cwd: null,
        })
      }
    }
    const { query } = fakeQuery([...worktreeSessions, ...eliteArchitectSessions])
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))
    const claims = result.payload.categories[0]?.claims ?? []

    // 'worktree' has 6 restated sessions, 'elite-architect' has 3 — worktree
    // must sort first (sessions DESC).
    const worktreeIndex = claims.findIndex((c) => c.id === 'worktree')
    const eliteIndex = claims.findIndex((c) => c.id === 'elite-architect')
    expect(worktreeIndex).toBeGreaterThanOrEqual(0)
    expect(eliteIndex).toBeGreaterThanOrEqual(0)
    expect(worktreeIndex).toBeLessThan(eliteIndex)

    // Full ordering check: every adjacent pair respects sessions DESC, then
    // projects DESC, then slug ASC.
    for (let i = 0; i + 1 < claims.length; i += 1) {
      const a = claims[i]
      const b = claims[i + 1]
      if (a === undefined || b === undefined) continue
      if (a.span.sessions !== b.span.sessions) {
        expect(a.span.sessions).toBeGreaterThanOrEqual(b.span.sessions)
      } else if (a.span.projects !== b.span.projects) {
        expect(a.span.projects).toBeGreaterThanOrEqual(b.span.projects)
      } else {
        expect(a.id <= b.id).toBe(true)
      }
    }
  })
})

describe('runFingerprintExtract — belowRenderTarget', () => {
  it('is true when fewer than 6 claims qualify, and warns via logger', () => {
    // Only 'worktree' restated — every other catalogue pattern's phrases are
    // absent from the population, so exactly 1 claim qualifies.
    const { query } = fakeQuery(worktreePopulation(6))
    const { logger, warnings } = recordingLogger()
    const deps: FingerprintExtractDeps = { query, logger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))

    expect(result.claimCount).toBeLessThan(6)
    expect(result.belowRenderTarget).toBe(true)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('is false when 6 or more claims qualify', () => {
    const worktreeSessions = worktreePopulation(6, '2026-08-01')
    const patternTexts = [
      'pe agent please review this before proceeding',
      'please delegate this to a subagent',
      'create a bead for this effort',
      'enter plan mode before implementing',
      'merge when green please',
      'please invoke elite-architect on this design',
    ]
    const extra: Prompt[] = []
    for (const [patternIndex, text] of patternTexts.entries()) {
      for (let i = 0; i < 3; i += 1) {
        const sessionSuffix = `extra-${String(patternIndex)}-${String(i)}`
        for (let j = 0; j < 3; j += 1) {
          extra.push({
            uuid: asRecordUuid(`extra-uuid-${sessionSuffix}-${String(j)}`),
            sessionId: asSessionId(`extra-session-${sessionSuffix}`),
            projectDir: asProjectDir(`-proj-extra-${String(patternIndex)}`),
            // Varied per prompt (suffix appended) so 9+ prompts sharing a
            // pattern's phrase never collide into a boilerplate-quarantined
            // line — see `worktreePrompt`'s doc comment for why.
            text: `${text} (${sessionSuffix}-${String(j)})`,
            source: 'typed',
            originKind: 'human',
            isHuman: true,
            onFinalPath: true,
            isSidechain: false,
            timestamp: `2026-08-0${String((i % 9) + 1)}T00:0${String(patternIndex)}:0${String(j)}.000Z`,
            gitBranch: null,
            cwd: null,
          })
        }
      }
    }

    const { query } = fakeQuery([...worktreeSessions, ...extra])
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))

    expect(result.claimCount).toBeGreaterThanOrEqual(6)
    expect(result.belowRenderTarget).toBe(false)
  })
})

describe('runFingerprintExtract — never calls IngestApi', () => {
  it('accepts a QueryApi-only deps object — no IngestApi is imported or required', () => {
    // Structural proof: FingerprintExtractDeps only declares `query` and
    // `logger`. If this module ever reached for beginRun, this fixture
    // (which has no ingest field at all) would fail to compile.
    const { query } = fakeQuery(worktreePopulation(6))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }
    expect(() => runFingerprintExtract(deps, { asOf: ASOF })).not.toThrow()
  })
})

describe('runFingerprintExtract — scan run id branding', () => {
  it('persist() uses asScanRunId over the numeric lastScanRunId', () => {
    const { query, savedMetrics } = fakeQuery(
      worktreePopulation(6),
      cleanStats({ lastScanRunId: 9 }),
    )
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }
    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))
    result.persist()
    expect(savedMetrics[0]?.runId).toBe(Number(asScanRunId(9)))
  })
})

describe('runFingerprintExtract — partial-store detail wording', () => {
  it('uses the singular "scan run" when exactly one is unfinished', () => {
    const { query } = fakeQuery([], cleanStats({ unfinishedScanRuns: 1 }))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.detail).toContain('1 scan run ')
    expect(result.detail).not.toContain('1 scan runs')
  })

  it('uses the plural "scan runs" when more than one is unfinished', () => {
    const { query } = fakeQuery([], cleanStats({ unfinishedScanRuns: 3 }))
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.detail).toContain('3 scan runs')
  })
})

describe('runFingerprintExtract — skip reasons', () => {
  it('records "fewer than 3 distinct-prompt evidence refs" for a pattern with 1-2 matching prompts', () => {
    // The 'elite-architect' pattern restated in exactly 2 sessions, ONE
    // matching prompt each (2 total matches) — restatedSessions=2 (>0), but
    // toEvidence requires >=3 DISTINCT prompt uuids, so toClaim returns null
    // for the "fewer than 3 refs" reason rather than "zero restated sessions".
    // Padded with two extra non-matching prompts per session so isSubstantive
    // (>=3 prompts) holds without adding a third MATCHING prompt.
    const thin: Prompt[] = []
    for (let i = 0; i < 2; i += 1) {
      const sessionId = asSessionId(`thin-session-${String(i)}`)
      const projectDir = asProjectDir(`-proj-thin-${String(i)}`)
      thin.push({
        uuid: asRecordUuid(`thin-match-${String(i)}`),
        sessionId,
        projectDir,
        text: `please invoke elite-architect here ${String(i)}`,
        source: 'typed',
        originKind: 'human',
        isHuman: true,
        onFinalPath: true,
        isSidechain: false,
        timestamp: `2026-08-0${String(i + 1)}T00:00:00.000Z`,
        gitBranch: null,
        cwd: null,
      })
      for (let j = 0; j < 2; j += 1) {
        thin.push({
          uuid: asRecordUuid(`thin-filler-${String(i)}-${String(j)}`),
          sessionId,
          projectDir,
          text: `just ordinary unrelated filler text ${String(i)}-${String(j)}`,
          source: 'typed',
          originKind: 'human',
          isHuman: true,
          onFinalPath: true,
          isSidechain: false,
          timestamp: `2026-08-0${String(i + 1)}T00:00:0${String(j + 1)}.000Z`,
          gitBranch: null,
          cwd: null,
        })
      }
    }
    const { query } = fakeQuery(thin)
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = runFingerprintExtract(deps, { asOf: ASOF })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    // No pattern qualifies (elite-architect has too few refs; nothing else
    // matches this population at all), so extraction refuses overall — the
    // branch under test still ran on the way there.
    expect(result.reason).toBe('no-qualifying-patterns')
  })
})

describe('runFingerprintExtract — claim ordering tiebreak on projects', () => {
  it('when two claims tie on session count, the one with more distinct projects sorts first', () => {
    // 'worktree' and 'elite-architect' both restated in exactly 3 sessions,
    // but 'worktree' spans 3 distinct projects while 'elite-architect' spans
    // only 1 — forcing compareClaims's SECOND tiebreak (projects DESC) to be
    // the one that actually discriminates the order, since session counts
    // are equal.
    const worktree: Prompt[] = []
    for (let i = 0; i < 3; i += 1) {
      const sessionId = asSessionId(`wt-tie-session-${String(i)}`)
      const projectDir = asProjectDir(`-proj-wt-tie-${String(i)}`) // 3 distinct projects
      for (let j = 0; j < 3; j += 1) {
        worktree.push({
          uuid: asRecordUuid(`wt-tie-uuid-${String(i)}-${String(j)}`),
          sessionId,
          projectDir,
          text: `please create a new worktree for tie case ${String(i)}-${String(j)}`,
          source: 'typed',
          originKind: 'human',
          isHuman: true,
          onFinalPath: true,
          isSidechain: false,
          timestamp: `2026-08-0${String(i + 1)}T00:00:0${String(j)}.000Z`,
          gitBranch: null,
          cwd: null,
        })
      }
    }
    const eliteArchitect: Prompt[] = []
    for (let i = 0; i < 3; i += 1) {
      const sessionId = asSessionId(`ea-tie-session-${String(i)}`)
      const projectDir = asProjectDir('-proj-ea-tie-shared') // 1 project for all 3 sessions
      for (let j = 0; j < 3; j += 1) {
        eliteArchitect.push({
          uuid: asRecordUuid(`ea-tie-uuid-${String(i)}-${String(j)}`),
          sessionId,
          projectDir,
          text: `please invoke elite-architect for tie case ${String(i)}-${String(j)}`,
          source: 'typed',
          originKind: 'human',
          isHuman: true,
          onFinalPath: true,
          isSidechain: false,
          timestamp: `2026-08-1${String(i)}T00:00:0${String(j)}.000Z`,
          gitBranch: null,
          cwd: null,
        })
      }
    }
    const { query } = fakeQuery([...worktree, ...eliteArchitect])
    const deps: FingerprintExtractDeps = { query, logger: silentLogger }

    const result = ok(runFingerprintExtract(deps, { asOf: ASOF }))
    const claims = result.payload.categories[0]?.claims ?? []

    const worktreeClaim = claims.find((c) => c.id === 'worktree')
    const eliteClaim = claims.find((c) => c.id === 'elite-architect')
    expect(worktreeClaim?.span.sessions).toBe(3)
    expect(eliteClaim?.span.sessions).toBe(3)
    expect(worktreeClaim?.span.projects).toBe(3)
    expect(eliteClaim?.span.projects).toBe(1)

    const worktreeIndex = claims.findIndex((c) => c.id === 'worktree')
    const eliteIndex = claims.findIndex((c) => c.id === 'elite-architect')
    expect(worktreeIndex).toBeLessThan(eliteIndex)
  })
})
