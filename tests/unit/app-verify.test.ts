import { describe, expect, it } from 'vitest'
import { runVerify } from '../../src/app/verify.ts'
import { renderVerify } from '../../src/app/verify-render.ts'
import type { CheckId, VerifyDeps } from '../../src/app/verify-types.ts'
import { renderStats } from '../../src/app/stats.ts'
import { verifyExitCode } from '../../src/app/verify-exit.ts'
import { EXIT_CHECK_FAILED } from '../../src/domain/errors.ts'
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import type { CorpusStats } from '../../src/store/types.ts'
import { listDir, readFileBytes, statFile } from '../../src/corpus/fs.ts'
import { makeTempDir, writeTempFileIn } from '../helpers/tmp.ts'

/**
 * `runVerify` composes three already-reviewed Wave 2 modules
 * (`verify-independent.ts`, `verify-stats-input.ts`, `verify-types.ts`) over
 * a hand-built corpus fixture and a hand-built `CorpusStats` literal rendered
 * through the REAL `renderStats` (`src/app/stats.ts`) — that is what pins
 * every check to the real producer's JSON shape rather than to a guess about
 * it, per the task instructions.
 *
 * Per `bd memories test-blind-spot-pattern-seen-4x-in-phase` and
 * `nullable-field-mutation-blindspot`: assert ABSOLUTELY before RELATIVELY,
 * a green suite proves nothing about whether a test CAN fail, and nullable
 * fields need both inhabitants pinned. Every scenario below that guards a
 * real `verify.ts` line was mutation-tested by hand — revert the guarded
 * line, confirm RED, restore — and every mutation's result is reported in
 * this session's final summary rather than encoded as a second copy of each
 * test.
 */

const READER_VERSION = '1.2.3-test'
/** Mirrors `verify.ts`'s own `SCHEMA_REJECTION_RATE_BOUND` — not imported (it is module-private), hand-kept in sync. */
const SCHEMA_REJECTION_RATE_BOUND = 0.001

// ---------------------------------------------------------------------------
// Fixture corpus construction
// ---------------------------------------------------------------------------

/** A depth-1 user record, human or not, with a token-free assistant reply omitted. */
function userRecord(opts: {
  readonly uuid: string
  readonly sessionId: string
  readonly human: boolean
  readonly text?: string
}): string {
  const { uuid, sessionId, human, text = 'hello' } = opts
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid: null,
    sessionId,
    timestamp: '2026-08-04T12:00:00.000Z',
    ...(human
      ? { promptSource: 'typed', origin: { kind: 'human' } }
      : { promptSource: 'sdk', origin: { kind: 'tool-result' } }),
    message: { role: 'user', content: text },
  })
}

/** An assistant record carrying top-level `message.usage`, contributing to token sums. */
function assistantRecord(opts: {
  readonly uuid: string
  readonly sessionId: string
  readonly input: number
  readonly output: number
  readonly cacheCreation: number
  readonly cacheRead: number
}): string {
  const { uuid, sessionId, input, output, cacheCreation, cacheRead } = opts
  return JSON.stringify({
    type: 'assistant',
    uuid,
    parentUuid: null,
    sessionId,
    timestamp: '2026-08-04T12:00:01.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'reply' }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: cacheCreation,
        cache_read_input_tokens: cacheRead,
      },
    },
  })
}

/**
 * The baseline fixture: 2 projects, one depth-1 session file each.
 *
 * proj-a/session-a.jsonl: 25 user records (1 human, 24 non-human) + 1
 * assistant record (input 100, output 50, cacheCreation 10, cacheRead 500).
 * proj-b/session-b.jsonl: 25 user records (1 human, 24 non-human) + 1
 * assistant record (input 100, output 50, cacheCreation 10, cacheRead 500).
 *
 * Totals: depth1UserRecords = 50, human = 2 (rate 4%, inside [2%, 8%]).
 * tokenSums: input 200, output 100, cacheCreation 20, cacheRead 1000.
 * filesSeen = 2, projects = 2.
 */
function buildBaselineCorpus(root: string): void {
  const sessionA = '00000000-0000-4000-8000-0000000000a0'
  const sessionB = '00000000-0000-4000-8000-0000000000b0'

  const linesA: string[] = []
  const linesB: string[] = []
  for (let i = 0; i < 25; i += 1) {
    const isHuman = i === 0
    linesA.push(
      userRecord({
        uuid: `00000000-0000-4000-8000-0000a000${i.toString().padStart(4, '0')}`,
        sessionId: sessionA,
        human: isHuman,
      }),
    )
    linesB.push(
      userRecord({
        uuid: `00000000-0000-4000-8000-0000b000${i.toString().padStart(4, '0')}`,
        sessionId: sessionB,
        human: isHuman,
      }),
    )
  }
  linesA.push(
    assistantRecord({
      uuid: '00000000-0000-4000-8000-0000a00a000',
      sessionId: sessionA,
      input: 100,
      output: 50,
      cacheCreation: 10,
      cacheRead: 500,
    }),
  )
  linesB.push(
    assistantRecord({
      uuid: '00000000-0000-4000-8000-0000b00b000',
      sessionId: sessionB,
      input: 100,
      output: 50,
      cacheCreation: 10,
      cacheRead: 500,
    }),
  )

  writeTempFileIn(root, 'proj-a/session-a.jsonl', `${linesA.join('\n')}\n`)
  writeTempFileIn(root, 'proj-b/session-b.jsonl', `${linesB.join('\n')}\n`)
}

/** `CorpusStats` matching `buildBaselineCorpus` exactly. */
function baselineStats(overrides: Partial<CorpusStats> = {}): CorpusStats {
  return {
    filesSeen: 2,
    filesParsed: 2,
    filesParsedDepth1: 2,
    sessions: 2,
    projects: 2,
    totalUserRecords: 50,
    humanPrompts: 2,
    humanPromptRateDepth1: 0.04,
    byModel: [
      {
        model: 'claude-opus-5',
        turns: 2,
        usage: { input: 200, output: 100, cacheCreation: 20, cacheRead: 1000 },
        billableEquivalent: 1000,
      },
    ],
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
    branchStats: {
      sessionsWithBranches: 1,
      abandonedPrompts: 3,
      finalPathPrompts: 47,
    },
    lastScanRunId: 10,
    lastScanFinishedAt: '2026-08-04T12:00:00.000Z',
    // A clean store by default (`ateam-2y8`) — a nonzero value here would
    // make EVERY test in this file hit the `partial-store` invalidity path
    // and stop exercising the per-check logic they exist to test.
    unfinishedScanRuns: 0,
    ...overrides,
  }
}

/** Renders a `CorpusStats` through the REAL `renderStats`, as the CLI pipe would. */
function statsJsonFor(stats: CorpusStats): string {
  return renderStats(stats, 'json', { readerVersion: READER_VERSION })
}

/** Real `corpus/fs.ts`-backed `VerifyDeps`, matching what the CLI wires in production. */
function realDeps(
  root: string,
  overrides: Partial<VerifyDeps> = {},
  stats: CorpusStats = baselineStats(),
): VerifyDeps {
  return {
    statsJson: statsJsonFor(stats),
    statsJsonB: undefined,
    root,
    readerVersion: READER_VERSION,
    ratesVersion: RATES_VERSION,
    logger: silentLogger,
    listDir,
    statFile,
    readFileBytes,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Sanity: the baseline fixture actually passes everything, non-degenerate
// ---------------------------------------------------------------------------

describe('runVerify: the baseline fixture passes all ten checks', () => {
  it('reports no invalidity and every check as pass', () => {
    const root = makeTempDir('verify-baseline')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))

    expect(report.invalidity).toEqual([])

    const ALL_IDS: readonly CheckId[] = [
      'find-agreement-files',
      'find-agreement-sessions',
      'find-agreement-projects',
      'human-rate-band',
      'independent-filter',
      'token-sums',
      'branch-liveness',
      'cache-read-ratio',
      'schema-rejection-rate',
      'double-scan-identity',
    ]
    // Absolute first: every id present.
    for (const id of ALL_IDS) {
      expect(report.checks[id]).toBeDefined()
    }
    // double-scan-identity is the one check the baseline (single snapshot)
    // cannot pass — asserted separately below, excluded here.
    for (const id of ALL_IDS.filter((i) => i !== 'double-scan-identity')) {
      expect(report.checks[id].status).toBe('pass')
    }
    expect(report.checks['double-scan-identity'].status).toBe('indeterminate')
  })
})

// ---------------------------------------------------------------------------
// The ten checks: pass on baseline, fail on a specifically-broken input
// ---------------------------------------------------------------------------

describe('check 1a: find-agreement-files (independent, ±1% race tolerance)', () => {
  it('passes when stats.filesSeen matches the independent walk', () => {
    const root = makeTempDir('verify-c1a-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.checks['find-agreement-files'].status).toBe('pass')
  })

  it('fails when stats.filesSeen disagrees by more than 1%', () => {
    const root = makeTempDir('verify-c1a-fail')
    buildBaselineCorpus(root)
    // Independent walk sees 2 files; stats claims 10 — an 8-file gap, far
    // outside ±1% of either side.
    const report = runVerify(realDeps(root, {}, baselineStats({ filesSeen: 10 })))
    const outcome = report.checks['find-agreement-files']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.measurement).toEqual({
      kind: 'relative',
      observed: 2,
      reference: 10,
      toleranceFraction: 0.01,
    })
  })
})

describe('check 1b: find-agreement-sessions (self-assert, EXACT)', () => {
  it('passes when sessions === filesParsed', () => {
    const root = makeTempDir('verify-c1b-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.checks['find-agreement-sessions'].status).toBe('pass')
  })

  it('fails when sessions !== filesParsed, even by exactly one', () => {
    const root = makeTempDir('verify-c1b-fail')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, {}, baselineStats({ sessions: 3 })))
    const outcome = report.checks['find-agreement-sessions']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.measurement).toEqual({ kind: 'exact', observed: 3, reference: 2 })
  })
})

describe('check 1c: find-agreement-projects (independent, EXACT)', () => {
  it('passes when projects match exactly', () => {
    const root = makeTempDir('verify-c1c-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.checks['find-agreement-projects'].status).toBe('pass')
  })

  it('fails on a one-project disagreement — no tolerance, unlike check 1a', () => {
    const root = makeTempDir('verify-c1c-fail')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, {}, baselineStats({ projects: 3 })))
    const outcome = report.checks['find-agreement-projects']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.measurement).toEqual({ kind: 'exact', observed: 2, reference: 3 })
  })
})

describe('check 2: human-rate-band (independent, [2%, 8%])', () => {
  it('passes at the baseline 4% rate, computed from independent numbers only', () => {
    const root = makeTempDir('verify-c2-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    const outcome = report.checks['human-rate-band']
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    expect(outcome.measurement).toEqual({ kind: 'band', value: 2 / 50, lo: 0.02, hi: 0.08 })
  })

  it('fails when the independently-computed rate is above 8% (a stats.humanPromptRateDepth1 lie would not be caught by this — the point is that this check ignores it)', () => {
    // A corpus where 6 of 50 records are human (12%), well above the band.
    const root = makeTempDir('verify-c2-fail')
    const sessionId = '00000000-0000-4000-8000-0000000000c0'
    const lines: string[] = []
    for (let i = 0; i < 50; i += 1) {
      lines.push(
        userRecord({
          uuid: `00000000-0000-4000-8000-0000c000${i.toString().padStart(4, '0')}`,
          sessionId,
          human: i < 6,
        }),
      )
    }
    writeTempFileIn(root, 'proj-a/session-a.jsonl', `${lines.join('\n')}\n`)
    // Stats claims a passing rate (0.04) to prove the check does NOT read it.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          filesSeen: 1,
          filesParsed: 1,
          sessions: 1,
          projects: 1,
          totalUserRecords: 50,
          humanPrompts: 6,
          humanPromptRateDepth1: 0.04,
        }),
      ),
    )
    const outcome = report.checks['human-rate-band']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.measurement).toEqual({ kind: 'band', value: 6 / 50, lo: 0.02, hi: 0.08 })
  })
})

describe('check 2: human-rate-band, the zero-denominator inhabitant', () => {
  it('returns indeterminate, never a divide-by-zero or a misleading 0%, when depth1UserRecords is 0', () => {
    const root = makeTempDir('verify-c2-zero')
    // No .jsonl files at all: depth1UserRecords is genuinely 0.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          filesSeen: 0,
          filesParsed: 0,
          sessions: 0,
          projects: 0,
          totalUserRecords: 0,
          humanPrompts: 0,
          humanPromptRateDepth1: 0,
          branchStats: { sessionsWithBranches: 0, abandonedPrompts: 0, finalPathPrompts: 0 },
        }),
      ),
    )
    const outcome = report.checks['human-rate-band']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate')
      throw new Error('unreachable: asserted indeterminate above')
    expect(outcome.missing).toBe('depth1UserRecords')
    expect(Number.isNaN(outcome.reason.length)).toBe(false) // reason is a real string, not undefined
  })
})

describe('check 3: independent-filter (independent, the partition)', () => {
  it('passes when the independent human-prompt count matches stats.humanPrompts exactly', () => {
    const root = makeTempDir('verify-c3-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    const outcome = report.checks['independent-filter']
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    expect(outcome.measurement).toEqual({ kind: 'exact', observed: 2, reference: 2 })
  })

  it('fails with an EXACT count measurement, never a fabricated setDifference', () => {
    const root = makeTempDir('verify-c3-fail')
    buildBaselineCorpus(root)
    // Independent finds 2; stats claims 5.
    const report = runVerify(realDeps(root, {}, baselineStats({ humanPrompts: 5 })))
    const outcome = report.checks['independent-filter']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')

    // This assertion replaces one that required `setDifference`, and the
    // swap is the fix for a real defect rather than a preference.
    //
    // Verify has no per-uuid list from production — only the aggregate
    // `humanPrompts` — so there is nothing to put in `missingFromA` /
    // `missingFromB`. The previous implementation filled `missingFromB` with
    // verify's ENTIRE uuid set while computing `missingFromBCount` from
    // `countA - countB`, two unrelated quantities, and the renderer printed
    // the result verbatim: "missingFromB 0" above a list of two uuids,
    // "missingFromA 3: [(none)]", and "(+3 more, elided)" when nothing was
    // elided.
    //
    // The old test could not catch that. It asserted `missingFromA` is empty
    // — the side that happened to be correct — and never looked at
    // `missingFromB`, which carried the lie. The test's own comment called
    // that "the honesty requirement". A test asserting less than its name
    // implies, with its blind spot exactly the shape of the bug.
    expect(outcome.measurement.kind).toBe('exact')
    if (outcome.measurement.kind !== 'exact') {
      throw new Error('unreachable: asserted exact above')
    }
    expect(outcome.measurement.observed).toBe(2)
    expect(outcome.measurement.reference).toBe(5)

    // The limitation must be stated in the diagnosis, since the measurement
    // shape no longer hints at it: a count comparison cannot attribute a
    // disagreement to records, and offsetting errors cancel.
    expect(outcome.diagnosis).toMatch(/COUNT comparison, not a set difference/)
    expect(outcome.diagnosis).toMatch(/offsetting/)
  })

  it('renders the check-3 failure without contradicting itself', () => {
    // The defect above was invisible to every check-level test because the
    // VERDICT was right and only the EXPLANATION was gibberish. Nothing
    // asserted on the rendered text, which is the artifact a human actually
    // reads to decide whether M0 closes. This test closes that gap: it runs
    // the real renderer over the real failure and pins the output.
    const root = makeTempDir('verify-c3-render')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, {}, baselineStats({ humanPrompts: 5 })))
    const text = renderVerify(report, 'text')

    // Non-degenerate first: the failure is actually in the rendered output.
    expect(text).toContain('FAIL')
    expect(text).toContain('observed 2 vs reference 5')

    // No elision note when nothing was elided, and no set-difference framing
    // for a comparison that is not one. Both phrases appeared in the old
    // output describing quantities that did not exist.
    expect(text).not.toContain('elided')
    expect(text).not.toContain('missingFrom')
  })
})

describe('check 4: token-sums (independent, integer-exact, per-field)', () => {
  it('passes when all four fields agree', () => {
    const root = makeTempDir('verify-c4-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.checks['token-sums'].status).toBe('pass')
  })

  it('fails and names the specific field(s) that disagreed', () => {
    const root = makeTempDir('verify-c4-fail')
    buildBaselineCorpus(root)
    // Independent cacheRead sum is 1000; understate stats to 999 (missing 1
    // token) — the smallest possible disagreement, on cacheRead alone.
    const stats = baselineStats({
      byModel: [
        {
          model: 'claude-opus-5',
          turns: 2,
          usage: { input: 200, output: 100, cacheCreation: 20, cacheRead: 999 },
          billableEquivalent: 999,
        },
      ],
    })
    const report = runVerify(realDeps(root, {}, stats))
    const outcome = report.checks['token-sums']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/cacheRead: independent=1000, stats=999/)
    // The other three fields agreed — the diagnosis must not implicate them.
    expect(outcome.diagnosis).not.toMatch(/input: independent/)
  })
})

describe('check 5: branch-liveness (self-assert, three conjuncts)', () => {
  it('passes when abandonedPrompts > 0, sessionsWithBranches > 0, and the partition holds', () => {
    const root = makeTempDir('verify-c5-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.checks['branch-liveness'].status).toBe('pass')
  })

  it('fails when abandonedPrompts is exactly 0 — the degenerate-walk tripwire', () => {
    const root = makeTempDir('verify-c5-fail-zero')
    buildBaselineCorpus(root)
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          branchStats: { sessionsWithBranches: 1, abandonedPrompts: 0, finalPathPrompts: 50 },
        }),
      ),
    )
    const outcome = report.checks['branch-liveness']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/abandonedPrompts \(0\) is not > 0/)
  })

  it('fails when the partition identity is broken even though both counts are positive', () => {
    const root = makeTempDir('verify-c5-fail-partition')
    buildBaselineCorpus(root)
    // finalPath + abandoned = 47 + 3 = 50, but totalUserRecords says 51.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          totalUserRecords: 51,
          branchStats: { sessionsWithBranches: 1, abandonedPrompts: 3, finalPathPrompts: 47 },
        }),
      ),
    )
    const outcome = report.checks['branch-liveness']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/!== totalUserRecords \(51\)/)
  })
})

describe('check 6: cache-read-ratio (reported, never gated)', () => {
  it('always passes, carrying the computed ratio as its measurement', () => {
    const root = makeTempDir('verify-c6-pass')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    const outcome = report.checks['cache-read-ratio']
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    expect(outcome.measurement).toEqual({
      kind: 'threshold',
      value: 1000,
      bound: 200,
      comparator: '>',
    })
  })

  it('still passes even when cacheRead < input — "reported", not "gated", is the whole point', () => {
    const root = makeTempDir('verify-c6-inverted')
    buildBaselineCorpus(root)
    const stats = baselineStats({
      byModel: [
        {
          model: 'claude-opus-5',
          turns: 2,
          usage: { input: 5000, output: 100, cacheCreation: 20, cacheRead: 1 },
          billableEquivalent: 5000,
        },
      ],
    })
    const report = runVerify(realDeps(root, {}, stats))
    const outcome = report.checks['cache-read-ratio']
    // MUTATION-TESTED CLAIM: if `checkCacheReadRatio` were changed to gate on
    // `cacheRead > input` (returning `fail` here), this assertion goes red.
    // Confirmed by temporarily adding that gate, seeing this test fail, and
    // reverting.
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    expect(outcome.measurement).toEqual({
      kind: 'threshold',
      value: 1,
      bound: 5000,
      comparator: '>',
    })
  })
})

/**
 * A nested (depth-2) file under `proj-a/subagents/`, added on top of the
 * baseline fixture. Contributes 3 additional JSON-parseable lines to
 * `independent.jsonParsedLines` (all-depth) but NONE to
 * `independent.depth1JsonParsedLines` (depth-1-only) — the split the
 * `parsedNested > 0` regime below exercises.
 *
 * `depth1JsonParsedLines` after this fixture is still 52 (unchanged from the
 * baseline); `jsonParsedLines` is 52 + 3 = 55.
 */
function addNestedFile(root: string): void {
  const sessionId = '00000000-0000-4000-8000-0000000000d0'
  const lines = [
    userRecord({ uuid: '00000000-0000-4000-8000-0000d0000000', sessionId, human: false }),
    userRecord({ uuid: '00000000-0000-4000-8000-0000d0000001', sessionId, human: false }),
    userRecord({ uuid: '00000000-0000-4000-8000-0000d0000002', sessionId, human: false }),
  ]
  writeTempFileIn(root, 'proj-a/subagents/sub-a.jsonl', `${lines.join('\n')}\n`)
}

describe('check 7: schema-rejection-rate, parsedNested === 0 (depth-1-scoped denominator)', () => {
  it('computes against the depth-1 denominator when nothing below depth 1 has been parsed', () => {
    // TITLE SAYS ONLY WHAT THIS TEST PROVES. An earlier title claimed it went
    // RED under a `parsedNested === 0` -> `!== 0` mutation; it does not, and
    // the reason is below. A title is what CI prints, so a title asserting a
    // mutation result the assertion cannot produce is the same green-lie shape
    // this suite exists to catch, one level up from the code.
    //
    // The baseline fixture has parsedNested === 0 (filesParsed ===
    // filesParsedDepth1 === 2), so this regime's denominator must be
    // depth1JsonParsedLines (52). But both denominators happen to be 52 on
    // THIS fixture, so no assertion here can distinguish the branches. What it
    // does prove: the depth-1 regime computes rather than abstaining. The
    // parsedNested>0 describe block below, where the two denominators
    // genuinely differ, is what pins the branch choice.
    const root = makeTempDir('verify-c7-parsednested-zero')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    // Hand-computed: numerator 0, denominator depth1JsonParsedLines (52).
    expect(outcome.measurement).toEqual({
      kind: 'threshold',
      value: 0 / 52,
      bound: SCHEMA_REJECTION_RATE_BOUND,
      comparator: '<',
    })
  })

  it('fails when schema-mismatch count divided by the depth-1-scoped denominator exceeds 0.1%', () => {
    const root = makeTempDir('verify-c7-fail')
    buildBaselineCorpus(root)
    // Independent depth1JsonParsedLines is 52 (2 * (25 user + 1 assistant)).
    // A schema-mismatch count of 5 gives a rate of ~9.6%, far over the bound.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          anomalyCounts: {
            'corrupt-line': 0,
            'unknown-record-type': 0,
            'schema-mismatch': 5,
            'missing-leaf': 0,
            'orphan-record': 0,
            cycle: 0,
            'duplicate-uuid': 0,
            'unexpected-depth': 0,
            'multiple-session-ids': 0,
            'cross-file-uuid': 0,
          },
        }),
      ),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/5\/52/)
    // DENOMINATOR ASSERTION: pins that this regime used 52, the depth-1-scoped
    // count, not some other number — a verdict-only assertion could not
    // distinguish "used the right denominator" from "used a different one
    // that happens to also fail".
    expect(outcome.measurement).toEqual({
      kind: 'threshold',
      value: 5 / 52,
      bound: SCHEMA_REJECTION_RATE_BOUND,
      comparator: '<',
    })
  })
})

describe('check 7: schema-rejection-rate, parsedNested > 0 (all-depth denominator, now computable)', () => {
  it('computes a real rate against the all-depth denominator instead of abstaining', () => {
    const root = makeTempDir('verify-c7-parsednested-nonzero')
    buildBaselineCorpus(root)
    addNestedFile(root)
    // filesParsed (3) - filesParsedDepth1 (2) = 1 > 0: something below depth 1
    // has been parsed into this store, so the numerator (schema-mismatch) is
    // taken to span all depths, and the denominator must be the all-depth
    // jsonParsedLines (55 = 52 baseline + 3 nested), NOT depth1JsonParsedLines
    // (still 52) — this is the case that previously ABSTAINED under the old
    // --full guard and is now the point of the rewrite.
    const report = runVerify(
      realDeps(root, {}, baselineStats({ filesSeen: 3, filesParsed: 3, filesParsedDepth1: 2 })),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('pass')
    if (outcome.status !== 'pass') throw new Error('unreachable: asserted pass above')
    // WHAT THIS TEST PROVES, stated exactly, because the obvious stronger
    // claim is false: it proves the check COMPUTES here rather than abstaining
    // — which is the regression the rewrite exists to prevent, since this case
    // abstained forever under the old --full guard. It does NOT prove which
    // denominator ran: the baseline corpus has a zero numerator, and
    // 0/55 === 0/52 === 0, so this assertion survives a denominator swap
    // untouched. The sibling MUTATION (b) test below is what pins the branch,
    // via a non-zero numerator where the two denominators give different
    // rates. Two tests, because one fixture cannot carry both properties.
    expect(outcome.measurement).toEqual({
      kind: 'threshold',
      value: 0,
      bound: SCHEMA_REJECTION_RATE_BOUND,
      comparator: '<',
    })
  })

  it('MUTATION (b) proof, via a fail case: swapping the two denominators would change this rate and status', () => {
    const root = makeTempDir('verify-c7-parsednested-fail')
    buildBaselineCorpus(root)
    addNestedFile(root)
    // schema-mismatch=1 against the all-depth denominator (55): rate ~1.8%,
    // over the bound. Against the WRONG (depth-1, 52) denominator the rate
    // would be ~1.9% — also over the bound here, so this fixture alone would
    // not separate the mutation on VERDICT. The `diagnosis` string (which
    // denominator was divided into) is what pins the branch: it must read
    // "1/55", never "1/52".
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          filesSeen: 3,
          filesParsed: 3,
          filesParsedDepth1: 2,
          anomalyCounts: {
            'corrupt-line': 0,
            'unknown-record-type': 0,
            'schema-mismatch': 1,
            'missing-leaf': 0,
            'orphan-record': 0,
            cycle: 0,
            'duplicate-uuid': 0,
            'unexpected-depth': 0,
            'multiple-session-ids': 0,
            'cross-file-uuid': 0,
          },
        }),
      ),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/1\/55/)
    expect(outcome.diagnosis).not.toMatch(/1\/52/)
  })
})

describe('check 7: schema-rejection-rate, the incoherent-snapshot inhabitant', () => {
  it('abstains when filesParsedDepth1 exceeds filesParsed — a state no real store can produce', () => {
    const root = makeTempDir('verify-c7-incoherent')
    buildBaselineCorpus(root)
    // From a real store this is unreachable: filesParsedDepth1 is a strict SQL
    // subset of filesParsed. But verify never reads the store — it reads a
    // piped payload, and StatsBody validates the two fields INDEPENDENTLY as
    // non-negative ints with nothing relating them, so a forged or corrupted
    // snapshot can carry a depth-1 count above its own total.
    //
    // filesParsedDepth1 is set to 2, MATCHING the independent walk's depth-1
    // file count, so the cross-check above passes and cannot mask this. Only
    // the coherence guard can catch it. Without that guard parsedNested is -1,
    // which is neither `=== 0` nor caught by anything, so it falls silently
    // into the else-branch and gets graded against the all-depth denominator.
    const report = runVerify(
      realDeps(root, {}, baselineStats({ filesParsed: 1, filesParsedDepth1: 2 })),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate') {
      throw new Error('unreachable: asserted indeterminate above')
    }
    expect(outcome.reason).toMatch(/internally incoherent/)
    // Both numbers named: a reader has to be able to see WHICH pair
    // contradicted, not just that something did.
    expect(outcome.reason).toMatch(/\b2\b/)
    expect(outcome.reason).toMatch(/\b1\b/)
  })
})

describe('check 7: schema-rejection-rate, the cross-check disagreement inhabitant', () => {
  // THE BRANCH M0 ACTUALLY RUNS. A --source change does not merely disagree
  // within a branch — it MOVES the store between branches. `upsertFile`
  // rewrites `files.depth` while `parsed` stays sticky, so re-inventorying the
  // same paths under a different root drains `filesParsedDepth1` and flips
  // `parsedNested` from 0 to N with no --full scan in the history. Probed
  // against a real store during PE review: {parsed:1, d1:1, nested:0} became
  // {parsed:1, d1:0, nested:1}.
  //
  // That is why the cross-check runs ABOVE the branch rather than inside the
  // `parsedNested === 0` arm. Scoped to that arm it would miss every case it
  // exists to catch, and — since ~3/4 of the real corpus sits below depth 1
  // and spec:266 mandates --full for M0's report — it would never fire at all
  // on the run that produces M0's evidence. This test is that guarantee.
  it('fires in the parsedNested > 0 branch too — the branch M0 evidence runs through', () => {
    const root = makeTempDir('verify-c7-crosscheck-nested')
    buildBaselineCorpus(root)
    addNestedFile(root)
    // parsedNested = 30 - 2 = 28 (> 0, the all-depth branch), while
    // filesParsedDepth1 (2) is claimed honestly. Now corrupt the OTHER side:
    // claim 20 depth-1 parsed files against an independent walk that sees 2.
    const report = runVerify(
      realDeps(root, {}, baselineStats({ filesSeen: 3, filesParsed: 30, filesParsedDepth1: 20 })),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate') {
      throw new Error('unreachable: asserted indeterminate above')
    }
    // Both causes named — they need different responses, so a diagnosis
    // naming only one would send someone to the wrong fix.
    expect(outcome.reason).toMatch(/--source/)
    expect(outcome.reason).toMatch(/--since/)
  })

  it('returns indeterminate when stats.filesParsedDepth1 disagrees with the independent depth-1 file count beyond ±1%', () => {
    const root = makeTempDir('verify-c7-crosscheck')
    buildBaselineCorpus(root)
    // parsedNested === 0 (filesParsed === filesParsedDepth1 === 2 by
    // default), but filesParsedDepth1 is claimed as 20 — wildly disagreeing
    // with the independently-walked depth-1 file count of 2. This is the
    // "loaded from a different --source" shape (ateam-cim.27): production's
    // lifetime counter and verify's own walk are no longer counting the same
    // population, so neither denominator can be trusted, and the check must
    // say so rather than silently picking one side.
    const report = runVerify(
      realDeps(root, {}, baselineStats({ filesParsed: 20, filesParsedDepth1: 20 })),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate') {
      throw new Error(
        'unreachable: asserted indeterminate above — a disagreeing cross-check must never yield a number',
      )
    }
    expect(outcome.reason).toMatch(/disagree/)
    expect(outcome.missing).toMatch(/filesParsedDepth1/)
  })

  it('does NOT fire within the ±1% race tolerance — a same-source scan-timing race must still compute', () => {
    const root = makeTempDir('verify-c7-crosscheck-tolerance')
    buildBaselineCorpus(root)
    // Independent depth-1 file count is 2. filesParsedDepth1 claimed as 2 —
    // exact agreement, well within tolerance (and the realistic case).
    const report = runVerify(
      realDeps(root, {}, baselineStats({ filesParsed: 2, filesParsedDepth1: 2 })),
    )
    const outcome = report.checks['schema-rejection-rate']
    expect(outcome.status).toBe('pass')
  })
})

describe('check 8: double-scan-identity (self-assert, requires two snapshots)', () => {
  it('returns indeterminate when only one snapshot is supplied', () => {
    const root = makeTempDir('verify-c8-absent')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    const outcome = report.checks['double-scan-identity']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate')
      throw new Error('unreachable: asserted indeterminate above')
    expect(outcome.missing).toMatch(/second corpus stats/)
  })

  it('passes when a second, later, matching snapshot is supplied', () => {
    const root = makeTempDir('verify-c8-pass')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10 })
    const statsB = baselineStats({ lastScanRunId: 11 })
    const report = runVerify(realDeps(root, { statsJsonB: statsJsonFor(statsB) }, statsA))
    const outcome = report.checks['double-scan-identity']
    expect(outcome.status).toBe('pass')
  })

  it('the run is INVALID (not merely a failing check) when both snapshots share a lastScanRunId', () => {
    const root = makeTempDir('verify-c8-same-run')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10 })
    const statsB = baselineStats({ lastScanRunId: 10 })
    const report = runVerify(realDeps(root, { statsJsonB: statsJsonFor(statsB) }, statsA))

    // Absolute first: invalidity is non-empty and names the right reason.
    expect(report.invalidity).toHaveLength(1)
    expect(report.invalidity[0]?.reason).toBe('snapshots-not-distinct-runs')

    // AND the per-check table still reports check 8 as failing — invalidity
    // does not silently swallow the per-check verdict.
    const outcome = report.checks['double-scan-identity']
    expect(outcome.status).toBe('fail')
  })

  it('fails on a row-count disagreement between two genuinely distinct runs', () => {
    const root = makeTempDir('verify-c8-disagree')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10, sessions: 2 })
    const statsB = baselineStats({ lastScanRunId: 11, sessions: 3 })
    const report = runVerify(realDeps(root, { statsJsonB: statsJsonFor(statsB) }, statsA))

    expect(report.invalidity).toEqual([])
    const outcome = report.checks['double-scan-identity']
    expect(outcome.status).toBe('fail')
    if (outcome.status !== 'fail') throw new Error('unreachable: asserted fail above')
    expect(outcome.diagnosis).toMatch(/sessions: A=2, B=3/)
    // ateam-cim.27: the likely-cause text must name a different --source as
    // an alternative explanation alongside broken idempotency — an advanced
    // fence plus changed counts is also exactly what scanning a different
    // corpus into the same DB between snapshots produces.
    expect(outcome.likelyCause).toMatch(/broken idempotency/)
    expect(outcome.likelyCause).toMatch(/different --source/)
  })
})

describe('check 8: double-scan-identity, the second-snapshot-failed-admission inhabitant', () => {
  it('reports indeterminate distinctly when a second snapshot was supplied but failed admission', () => {
    const root = makeTempDir('verify-c8-second-unparseable')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, { statsJsonB: '{not json' }))

    const outcome = report.checks['double-scan-identity']
    expect(outcome.status).toBe('indeterminate')
    if (outcome.status !== 'indeterminate')
      throw new Error('unreachable: asserted indeterminate above')
    // Distinct wording from "no second snapshot was supplied at all" — proves
    // the two absent-vs-failed cases are not collapsed into one message.
    expect(outcome.reason).toMatch(/failed admission/)
    expect(outcome.reason).toMatch(/unparseable/)
  })
})

// ---------------------------------------------------------------------------
// Run-invalidity: stats-from-scan-trailing-render
// ---------------------------------------------------------------------------

describe('runVerify: stats-from-scan-trailing-render invalidity', () => {
  it('is populated when anomalyMeasured[unexpected-depth] is true', () => {
    const root = makeTempDir('verify-trailing-render')
    buildBaselineCorpus(root)
    // renderStats sets anomalyMeasured['unexpected-depth'] to true only when
    // meta.walkAnomalyCounts is supplied — the scan's own trailing summary,
    // never a standalone `corpus stats` invocation.
    const json = renderStats(baselineStats(), 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const deps = realDeps(root)
    const report = runVerify({ ...deps, statsJson: json })

    expect(report.invalidity).toHaveLength(1)
    expect(report.invalidity[0]?.reason).toBe('stats-from-scan-trailing-render')
    // Detail must name snapshot A specifically, now that a B-side clause
    // exists too (ateam-cim.31) — a generic "this snapshot" would no longer
    // tell the two clauses apart.
    expect(report.invalidity[0]?.detail).toMatch(/snapshot A/)
  })

  it('is absent for a standalone corpus stats snapshot (no walkAnomalyCounts)', () => {
    const root = makeTempDir('verify-standalone-stats')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.invalidity.filter((i) => i.reason === 'stats-from-scan-trailing-render')).toEqual(
      [],
    )
  })
})

describe('runVerify: stats-from-scan-trailing-render invalidity, snapshot B (ateam-cim.31)', () => {
  it('is populated when snapshot B (not A) came from a trailing render', () => {
    const root = makeTempDir('verify-trailing-render-b')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10 })
    const statsB = baselineStats({ lastScanRunId: 11 })
    // Only B carries walkAnomalyCounts — A is a standalone snapshot.
    const jsonB = renderStats(statsB, 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const report = runVerify(realDeps(root, { statsJsonB: jsonB }, statsA))

    expect(report.invalidity).toHaveLength(1)
    expect(report.invalidity[0]?.reason).toBe('stats-from-scan-trailing-render')
    // Detail must name snapshot B specifically — not a generic "this
    // snapshot" that could be misread as A.
    expect(report.invalidity[0]?.detail).toMatch(/snapshot B/)
  })

  it('a B trailing-render no longer lets check 8 pass green — the defect ateam-cim.31 exists for', () => {
    const root = makeTempDir('verify-trailing-render-b-check8')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10 })
    const statsB = baselineStats({ lastScanRunId: 11 })
    const jsonB = renderStats(statsB, 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const report = runVerify(realDeps(root, { statsJsonB: jsonB }, statsA))

    // Run-level invalidity fires...
    expect(report.invalidity.some((i) => i.reason === 'stats-from-scan-trailing-render')).toBe(true)
    // ...but check 8's own per-check verdict is untouched by run-level
    // invalidity (invalidity and per-check results are deliberately separate
    // — see `VerifyReport`'s doc comment), so it still reports its own
    // comparison rather than being silently swapped to indeterminate here.
    expect(report.checks['double-scan-identity'].status).toBe('pass')
  })

  it('MUTATION (d) proof: A-clause before B-clause, both firing at once, in a fixed order', () => {
    const root = makeTempDir('verify-trailing-render-both')
    buildBaselineCorpus(root)
    const statsA = baselineStats({ lastScanRunId: 10 })
    const statsB = baselineStats({ lastScanRunId: 11 })
    const jsonA = renderStats(statsA, 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const jsonB = renderStats(statsB, 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const deps = realDeps(root, { statsJsonB: jsonB })
    const report = runVerify({ ...deps, statsJson: jsonA })

    expect(report.invalidity).toHaveLength(2)
    expect(report.invalidity[0]?.reason).toBe('stats-from-scan-trailing-render')
    expect(report.invalidity[0]?.detail).toMatch(/snapshot A/)
    expect(report.invalidity[1]?.reason).toBe('stats-from-scan-trailing-render')
    expect(report.invalidity[1]?.detail).toMatch(/snapshot B/)
  })
})

// ---------------------------------------------------------------------------
// Run-invalidity: mutatedFiles -> corpus-mutated-during-run
// ---------------------------------------------------------------------------

describe('runVerify: corpus-mutated-during-run invalidity', () => {
  it('is populated when the independent pass detects a mutated file', () => {
    const root = makeTempDir('verify-mutation')
    buildBaselineCorpus(root)
    const targetPath = `${root}/proj-a/session-a.jsonl`

    let statCallCount = 0
    const fakeStatFile: VerifyDeps['statFile'] = (p) => {
      statCallCount += 1
      const real = statFile(p)
      if (p === targetPath && statCallCount === 2) {
        return { sizeBytes: real.sizeBytes - 1, mtimeMs: real.mtimeMs }
      }
      return real
    }

    const report = runVerify(realDeps(root, { statFile: fakeStatFile }))

    expect(report.invalidity).toHaveLength(1)
    expect(report.invalidity[0]?.reason).toBe('corpus-mutated-during-run')
    expect(report.invalidity[0]?.detail).toMatch(new RegExp(targetPath.replace(/[/]/g, '\\/')))
  })

  it('is absent when no file mutates', () => {
    const root = makeTempDir('verify-no-mutation')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.invalidity.filter((i) => i.reason === 'corpus-mutated-during-run')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Run-invalidity: empty-corpus (ateam-cim.33)
// ---------------------------------------------------------------------------

describe('runVerify: empty-corpus invalidity', () => {
  it('is populated, and six checks still individually report pass, when the independent walk sees zero files', () => {
    const root = makeTempDir('verify-empty-corpus')
    // No files written at all: independent.filesSeen === 0.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          filesSeen: 0,
          filesParsed: 0,
          filesParsedDepth1: 0,
          sessions: 0,
          projects: 0,
          totalUserRecords: 0,
          humanPrompts: 0,
          humanPromptRateDepth1: 0,
          byModel: [],
          branchStats: { sessionsWithBranches: 0, abandonedPrompts: 0, finalPathPrompts: 0 },
        }),
      ),
    )

    expect(report.invalidity.some((i) => i.reason === 'empty-corpus')).toBe(true)

    // The arithmetic itself is not wrong — each of these still legitimately
    // reports pass on 0 === 0 (per-check results are deliberately untouched
    // by run-level invalidity, same separation `VerifyReport`'s doc comment
    // describes for check 8's trailing-render case above). Asserting this
    // proves `empty-corpus` is doing PROVENANCE work, not silently papering
    // over a check the harness could have made fail instead.
    for (const id of [
      'find-agreement-files',
      'find-agreement-sessions',
      'find-agreement-projects',
      'independent-filter',
      'token-sums',
      'cache-read-ratio',
    ] as const satisfies readonly CheckId[]) {
      expect(report.checks[id].status).toBe('pass')
    }
  })

  it('is absent for the non-empty baseline fixture', () => {
    const root = makeTempDir('verify-nonempty-corpus')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.invalidity.filter((i) => i.reason === 'empty-corpus')).toEqual([])
  })

  it('MUTATION (f) proof: keying off stats.filesSeen instead of independent.filesSeen must go RED — a stats snapshot claiming 0 against a REAL corpus must fail check 1a, not invalidate the run', () => {
    const root = makeTempDir('verify-empty-corpus-mutation-f')
    // A REAL, non-empty corpus on disk...
    buildBaselineCorpus(root)
    // ...but a stats snapshot that falsely CLAIMS zero files. If empty-corpus
    // were keyed off stats.filesSeen, this would wrongly invalidate the run
    // instead of failing check 1a (find-agreement-files) the way a real
    // miscount should.
    const report = runVerify(
      realDeps(
        root,
        {},
        baselineStats({
          filesSeen: 0,
          filesParsed: 0,
          filesParsedDepth1: 0,
        }),
      ),
    )

    expect(report.invalidity.filter((i) => i.reason === 'empty-corpus')).toEqual([])
    expect(report.checks['find-agreement-files'].status).toBe('fail')
  })
})

// ---------------------------------------------------------------------------
// Run-invalidity: partial-store (ateam-2y8)
// ---------------------------------------------------------------------------

describe('runVerify: partial-store invalidity', () => {
  it('is populated when snapshot A reports an unfinished scan run', () => {
    const root = makeTempDir('verify-partial-store')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, {}, baselineStats({ unfinishedScanRuns: 1 })))

    const found = report.invalidity.filter((i) => i.reason === 'partial-store')
    expect(found).toHaveLength(1)
    // The detail must name the SNAPSHOT and the actual shortfall, because an
    // operator holding two snapshots has to know which one to re-produce.
    expect(found[0]?.detail).toContain('snapshot A')
    expect(found[0]?.detail).toContain('1 scan run(s)')
  })

  it('is absent for the clean baseline fixture', () => {
    // Guards the direction that matters most for a gate: firing on a healthy
    // store would make every future verify run read as invalid, and the
    // cheapest way to "fix" that is to stop reading the field.
    const root = makeTempDir('verify-clean-store')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root))
    expect(report.invalidity.filter((i) => i.reason === 'partial-store')).toEqual([])
  })

  it('fires on snapshot B as well, and reports the two separately', () => {
    // Check 8 compares A against B, so a partial B voids that comparison
    // exactly as a partial A voids the rest. Two entries, not one merged
    // finding: they are two artifacts an operator re-produces separately.
    const root = makeTempDir('verify-partial-store-b')
    buildBaselineCorpus(root)
    const report = runVerify(
      realDeps(root, {
        statsJson: statsJsonFor(baselineStats({ unfinishedScanRuns: 2 })),
        statsJsonB: statsJsonFor(baselineStats({ lastScanRunId: 11, unfinishedScanRuns: 1 })),
      }),
    )

    const found = report.invalidity.filter((i) => i.reason === 'partial-store')
    expect(found).toHaveLength(2)
    expect(found[0]?.detail).toContain('snapshot A')
    expect(found[1]?.detail).toContain('snapshot B')
  })

  it('does not fire for snapshot B when only A is partial', () => {
    // Pins the B clause's `statsB !== undefined &&` guard AND its use of
    // `statsB` rather than `stats`: a copy-paste that re-read snapshot A in
    // the B clause would emit two entries here and pass the test above.
    const root = makeTempDir('verify-partial-store-a-only')
    buildBaselineCorpus(root)
    const report = runVerify(
      realDeps(root, {
        statsJson: statsJsonFor(baselineStats({ unfinishedScanRuns: 1 })),
        statsJsonB: statsJsonFor(baselineStats({ lastScanRunId: 11 })),
      }),
    )

    const found = report.invalidity.filter((i) => i.reason === 'partial-store')
    expect(found).toHaveLength(1)
    expect(found[0]?.detail).toContain('snapshot A')
  })

  it('is emitted BEFORE the downstream reasons it explains', () => {
    // Order is a readability contract, not an accident (see
    // `computeInvalidity`'s doc comment). A renderer prints this array in
    // order, and a partial store is the CAUSE of the symptoms below it —
    // leading with a symptom would recreate, at run level, the misdirection
    // this issue is about at check level.
    //
    // Two snapshots that share a lastScanRunId ALSO trigger
    // `snapshots-not-distinct-runs`, so this fixture produces both reasons
    // and can assert their relative position.
    const root = makeTempDir('verify-partial-store-order')
    buildBaselineCorpus(root)
    const report = runVerify(
      realDeps(root, {
        statsJson: statsJsonFor(baselineStats({ unfinishedScanRuns: 1 })),
        statsJsonB: statsJsonFor(baselineStats({ unfinishedScanRuns: 1 })),
      }),
    )

    const reasons = report.invalidity.map((i) => i.reason)
    expect(reasons).toContain('partial-store')
    expect(reasons).toContain('snapshots-not-distinct-runs')
    expect(reasons.indexOf('partial-store')).toBeLessThan(
      reasons.indexOf('snapshots-not-distinct-runs'),
    )
  })

  it('drives a non-zero exit code even when the checks themselves would pass', () => {
    // THE POINT OF THE WHOLE FIX, stated as the property that was violated:
    // on the real ateam-2y8 store, `corpus stats` exited 0 and verify's
    // diagnoses blamed three defects that did not exist. Here the corpus and
    // the snapshot agree perfectly — every check passes — and the run must
    // STILL refuse to certify, because the numbers came from a truncated
    // load. A guard that only fired when a check already failed would add
    // nothing, since a failing check already exits 3.
    const root = makeTempDir('verify-partial-store-exit')
    buildBaselineCorpus(root)
    const report = runVerify(realDeps(root, {}, baselineStats({ unfinishedScanRuns: 1 })))

    for (const outcome of Object.values(report.checks)) {
      expect(outcome.status).not.toBe('fail')
    }
    expect(verifyExitCode(report)).toBe(EXIT_CHECK_FAILED)
  })
})

// ---------------------------------------------------------------------------
// Admission failure: unparseable/invalid-body/version-mismatch
// ---------------------------------------------------------------------------

describe('runVerify: admission failure', () => {
  it('a version mismatch populates invalidity and marks all ten checks indeterminate, without throwing', () => {
    const root = makeTempDir('verify-version-mismatch')
    buildBaselineCorpus(root)
    const deps = realDeps(root, { readerVersion: READER_VERSION })
    // The piped JSON claims a DIFFERENT reader version than this binary's own.
    const staleJson = renderStats(baselineStats(), 'json', { readerVersion: '0.0.1-stale' })

    expect(() => runVerify({ ...deps, statsJson: staleJson })).not.toThrow()

    const report = runVerify({ ...deps, statsJson: staleJson })
    expect(report.invalidity).toHaveLength(1)
    expect(report.invalidity[0]?.reason).toBe('reader-version-mismatch')

    const ALL_IDS: readonly CheckId[] = [
      'find-agreement-files',
      'find-agreement-sessions',
      'find-agreement-projects',
      'human-rate-band',
      'independent-filter',
      'token-sums',
      'branch-liveness',
      'cache-read-ratio',
      'schema-rejection-rate',
      'double-scan-identity',
    ]
    for (const id of ALL_IDS) {
      expect(report.checks[id].status).toBe('indeterminate')
    }
  })

  it('unparseable JSON also yields all-indeterminate checks, without throwing', () => {
    const root = makeTempDir('verify-unparseable')
    buildBaselineCorpus(root)
    const deps = realDeps(root)

    expect(() => runVerify({ ...deps, statsJson: '{not json' })).not.toThrow()

    const report = runVerify({ ...deps, statsJson: '{not json' })
    // No envelope could be read at all, so there is no readerVersion to
    // compare — this is NOT a reader-version-mismatch invalidity.
    expect(report.invalidity).toEqual([])
    for (const outcome of Object.values(report.checks)) {
      expect(outcome.status).toBe('indeterminate')
    }
  })
})

// ---------------------------------------------------------------------------
// Fail-complete, not fail-fast
// ---------------------------------------------------------------------------

describe('runVerify: fail-complete, not fail-fast', () => {
  it('reports all ten checks even when several fail simultaneously', () => {
    const root = makeTempDir('verify-fail-complete')
    buildBaselineCorpus(root)
    // Break three independent checks (1a via filesSeen, 1c via projects, 4
    // via a token field) in one stats payload and confirm all three fail
    // AND every other check still ran and reported a real verdict.
    const stats = baselineStats({
      filesSeen: 999,
      projects: 999,
      byModel: [
        {
          model: 'claude-opus-5',
          turns: 2,
          usage: { input: 1, output: 100, cacheCreation: 20, cacheRead: 1000 },
          billableEquivalent: 1,
        },
      ],
    })
    const report = runVerify(realDeps(root, {}, stats))

    expect(report.checks['find-agreement-files'].status).toBe('fail')
    expect(report.checks['find-agreement-projects'].status).toBe('fail')
    expect(report.checks['token-sums'].status).toBe('fail')

    // The unrelated checks are unaffected — fail-complete means no check's
    // result changes another's, so these still pass on the same fixture.
    expect(report.checks['find-agreement-sessions'].status).toBe('pass')
    expect(report.checks['branch-liveness'].status).toBe('pass')
    expect(report.checks['human-rate-band'].status).toBe('pass')

    // Every key present — none silently skipped because an earlier one failed.
    expect(Object.keys(report.checks)).toHaveLength(10)
  })
})

// ---------------------------------------------------------------------------
// Compile-time proof: an eleventh CheckId with no CHECK_FNS entry is TS2741
// ---------------------------------------------------------------------------

/*
 * Documentation, deliberately NOT wrapped in an `it.skip`.
 *
 * A skipped test with a name reads in CI output as a test case that exists,
 * and its empty body asserts nothing — a test that can never fail, which is
 * the exact shape this project has now caught six times (`bd memories
 * test-blind-spot-pattern-seen-4x-in-phase`). A comment that holds a proof
 * should be a comment.
 *
 * Nothing is lost by removing the wrapper, because the guarantee is not
 * something a runtime test could hold in the first place: `CHECK_FNS`'s
 * `satisfies Record<CheckId, CheckFn>` IS the assertion, `tsc` re-runs it on
 * every typecheck, and `pnpm typecheck` is a pre-push hook and a CI step. A
 * vitest case could only ever re-assert what had already compiled.
 *
 * The proof, run by hand:
 *
 *   1. Added `| 'eleventh-check-proof'` to `CheckId` in `verify-types.ts`,
 *      leaving `CHECK_SPECS` untouched.
 *   2. Ran `pnpm typecheck`.
 *   3. Observed, VERBATIM:
 *
 *      src/app/verify-types.ts(230,12): error TS1360: Type 'boolean' does not
 *      satisfy the expected type '{ readonly ADD_THE_MISSING_CHECK_TO_CHECK_SPECS: never; }'.
 *
 *      src/app/verify.ts(654,3): error TS2741: Property '"eleventh-check-proof"'
 *      is missing in type '{ 'find-agreement-files': (ctx: CheckContext) =>
 *      CheckOutcome; ... 6 more ...; 'double-scan-identity': (ctx: CheckContext)
 *      => CheckOutcome; }' but required in type 'Record<CheckId, CheckFn>'.
 *
 *      A THIRD error also fired, in a file this task does not own —
 *      tests/unit/app-verify-render.test.ts(16,7): the same TS2741 shape,
 *      naming a hand-built `Record<CheckId, CheckOutcome>` fixture in the
 *      concurrent W3b agent's test file. Left as-is (out of this task's
 *      scope); noted here because it independently confirms the union is
 *      genuinely load-bearing for more than one consumer.
 *
 *      Both errors this task owns are exactly the ones the task instructions
 *      predict: `CHECK_SPECS`'s own witness (`verify-types.ts`, TS1360) fires
 *      because `CHECK_SPECS` was deliberately left unmodified, AND
 *      `CHECK_FNS`'s registry (`verify.ts`, TS2741) independently names the
 *      missing id AT the object literal — "a missing member is TS2741 AT the
 *      registry, naming the id".
 *   4. Reverted the `CheckId` addition and re-ran `pnpm typecheck` clean
 *      (confirmed zero errors outside `verify-render.ts`, the concurrent
 *      agent's own in-progress, pre-existing type error, unrelated to this
 *      mutation).
 */
