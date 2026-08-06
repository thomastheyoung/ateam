import { describe, expect, it } from 'vitest'
import type { AnomalyKind } from '../../src/domain/index.ts'
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import { renderStats } from '../../src/app/stats.ts'
import type { CorpusStats } from '../../src/store/types.ts'

/**
 * Hand-built `CorpusStats` literals only. NO database, NO filesystem —
 * `renderStats` is pure, per its own doc comment, and these tests exist to
 * prove that purity is exploitable: every scenario below is a literal, not a
 * fixture read off disk.
 */

const ALL_KINDS: readonly AnomalyKind[] = [
  'corrupt-line',
  'unknown-record-type',
  'schema-mismatch',
  'missing-leaf',
  'orphan-record',
  'cycle',
  'duplicate-uuid',
  'unexpected-depth',
  'multiple-session-ids',
  'cross-file-uuid',
]

const ZERO_STATS: CorpusStats = {
  filesSeen: 0,
  filesParsed: 0,
  filesParsedDepth1: 0,
  sessions: 0,
  projects: 0,
  totalUserRecords: 0,
  humanPrompts: 0,
  humanPromptRateDepth1: 0,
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
  branchStats: {
    sessionsWithBranches: 0,
    abandonedPrompts: 0,
    finalPathPrompts: 0,
  },
  lastScanRunId: null,
  lastScanFinishedAt: null,
  // A clean store by default (`ateam-2y8`): every pre-existing test in this
  // file asserts the NON-degraded rendering, so the baseline must be the
  // no-unfinished-run case. Partial-store tests override this explicitly.
  unfinishedScanRuns: 0,
}

function realisticStats(overrides: Partial<CorpusStats> = {}): CorpusStats {
  return {
    filesSeen: 2501,
    filesParsed: 597,
    // Equal to `filesParsed`: this baseline fixture models a store nothing
    // below depth 1 has ever been parsed into (`sessions: 597` below is the
    // same figure, for the same reason). Tests exercising the nested case —
    // `filesParsedDepth1 < filesParsed` — override both explicitly; see
    // 'filesParsedDepth1' below.
    filesParsedDepth1: 597,
    sessions: 597,
    projects: 40,
    totalUserRecords: 27831,
    humanPrompts: 1011,
    humanPromptRateDepth1: 0.0363,
    byModel: [
      {
        model: 'claude-opus-5',
        turns: 4821,
        usage: { input: 30566, output: 11150089, cacheCreation: 64204319, cacheRead: 4167860540 },
        billableEquivalent: 4_500_000_000,
      },
      {
        model: 'claude-opus-4-8',
        turns: 2310,
        usage: {
          input: 3170107,
          output: 18955386,
          cacheCreation: 134667809,
          cacheRead: 5765728654,
        },
        billableEquivalent: 6_400_000_000,
      },
    ],
    ratesVersion: RATES_VERSION,
    unknownTypeCounts: { 'agent-name': 42, 'frame-link': 3 },
    anomalyCounts: {
      'corrupt-line': 7,
      'unknown-record-type': 1653,
      'schema-mismatch': 4,
      'missing-leaf': 12,
      'orphan-record': 2,
      cycle: 1,
      'duplicate-uuid': 5,
      'unexpected-depth': 0, // structurally always 0 from the store alone — cim.10
      'multiple-session-ids': 0,
      // Nonzero on purpose: this fixture models a REAL corpus, and the live
      // one carries 132 (ateam-sns — one file pair sharing 132 uuids). A 0
      // here would make every renderer test that uses this fixture exercise
      // only the zero-omitted path for this kind, which is the branch that
      // hides it from the text output entirely.
      'cross-file-uuid': 132,
    },
    rejectionsByField: [
      { field: 'timestamp', count: 3 },
      { field: 'uuid', count: 1 },
    ],
    branchStats: {
      sessionsWithBranches: 88,
      abandonedPrompts: 214,
      finalPathPrompts: 797,
    },
    lastScanRunId: 42,
    lastScanFinishedAt: '2026-08-01T00:00:00.000Z',
    // Clean store — see `ZERO_STATS`'s note (`ateam-2y8`).
    unfinishedScanRuns: 0,
    ...overrides,
  }
}

const META = { readerVersion: '3.1.0-wave2b' }

describe('renderStats — defensive densify', () => {
  it('never prints undefined or NaN when anomalyCounts is sparse', () => {
    // Cast a deliberately sparse object to the frozen dense type — simulating
    // an upstream contract violation, which is exactly the case this
    // defensive densify exists for.
    const sparse = { 'corrupt-line': 9 } as unknown as Readonly<Record<AnomalyKind, number>>
    const stats: CorpusStats = { ...ZERO_STATS, anomalyCounts: sparse }

    const text = renderStats(stats, 'text', META)
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('NaN')

    const json = renderStats(stats, 'json', META)
    expect(json).not.toContain('undefined')
    expect(json).not.toContain('NaN')
  })

  it('mutation check: removing the densify step must fail this test', () => {
    // Documented so the mutation-test protocol in the task can locate the
    // exact behavior it needs to break: densifyAnomalyCounts's `?? 0` fallback.
    // See PROMPT's mutation-test section for the manual revert-and-confirm-red
    // step; this test is what goes red when that happens.
    const sparse = { cycle: 1 } as unknown as Readonly<Record<AnomalyKind, number>>
    const stats: CorpusStats = { ...ZERO_STATS, anomalyCounts: sparse }
    const text = renderStats(stats, 'text', META)
    expect(text).not.toMatch(/undefined|NaN/)
  })
})

describe('renderStats — JSON completeness', () => {
  it('parses, and has every AnomalyKind key with numeric values', () => {
    const stats = realisticStats()
    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { anomalyCounts: Record<string, unknown> }

    expect(Object.keys(parsed.anomalyCounts).sort()).toEqual([...ALL_KINDS].sort())
    for (const kind of ALL_KINDS) {
      expect(typeof parsed.anomalyCounts[kind]).toBe('number')
      expect(Number.isNaN(parsed.anomalyCounts[kind])).toBe(false)
    }
  })

  it('is canonical: rendering twice is byte-identical, and keys are sorted', () => {
    const stats = realisticStats()
    const first = renderStats(stats, 'json', META)
    const second = renderStats(stats, 'json', META)
    expect(first).toBe(second)

    const parsed = JSON.parse(first) as Record<string, unknown>
    const keys = Object.keys(parsed)
    const sortedKeys = [...keys].sort()
    expect(keys).toEqual(sortedKeys)
  })
})

describe('renderStats — files seen vs files parsed (criterion 1)', () => {
  it('renders as two distinct labelled numbers, never a single collapsed total', () => {
    const stats = realisticStats({ filesSeen: 2501, filesParsed: 597 })
    const text = renderStats(stats, 'text', META)

    expect(text).toContain('2,501')
    expect(text).toContain('597')
    // The collapsed sum must never appear as a standalone figure.
    expect(text).not.toContain(String(2501 + 597))
    expect(text).not.toMatch(/\bfiles:\s*2,?501\s*$/m)
  })

  it('includes the ratio annotation', () => {
    const stats = realisticStats({ filesSeen: 2501, filesParsed: 597 })
    const text = renderStats(stats, 'text', META)
    expect(text).toMatch(/ratio/i)
    expect(text).toContain('1 : 4.19')
  })

  it('mutation check: removing the ratio annotation must fail this test', () => {
    const stats = realisticStats({ filesSeen: 2501, filesParsed: 597 })
    const text = renderStats(stats, 'text', META)
    expect(text).toMatch(/1\s*:\s*4\.19/)
  })
})

describe('renderStats — filesParsedDepth1 (ateam-cim.36)', () => {
  // Pinned at zero: a store with no completed scan has parsed nothing at any
  // depth, so the depth-1 slice is zero same as `filesParsed` itself.
  it('is 0 for a store with nothing parsed', () => {
    const json = renderStats(ZERO_STATS, 'json', META)
    const parsed = JSON.parse(json) as { filesParsedDepth1: number }
    expect(parsed.filesParsedDepth1).toBe(0)
  })

  // Pinned at a nonzero value EQUAL to filesParsed: models a store nothing
  // below depth 1 has ever been parsed into. A fixture that always has
  // filesParsedDepth1 === filesParsed cannot catch a scoping regression (a
  // mutant that hardcodes the field to `stats.filesParsed` would pass this
  // alone) — see the next case for the one that catches exactly that.
  it('equals filesParsed for a store with only depth-1 files ever parsed', () => {
    const stats = realisticStats({ filesSeen: 2501, filesParsed: 597, filesParsedDepth1: 597 })
    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { filesParsed: number; filesParsedDepth1: number }
    expect(parsed.filesParsedDepth1).toBe(597)
    expect(parsed.filesParsedDepth1).toBe(parsed.filesParsed)
  })

  // Pinned STRICTLY LESS than filesParsed: models a store that has, at some
  // point in its lifetime, been scanned with --full — nested (depth 3/5)
  // files were parsed in addition to depth-1 ones, so the two counts diverge.
  // This is the case that proves the query is actually scoped by `depth = 1`
  // and not silently equal to `filesParsed` (see ateam-cim.36).
  it('is strictly less than filesParsed for a store with nested files ever parsed', () => {
    const stats = realisticStats({ filesSeen: 2501, filesParsed: 597, filesParsedDepth1: 220 })
    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { filesParsed: number; filesParsedDepth1: number }
    expect(parsed.filesParsedDepth1).toBe(220)
    expect(parsed.filesParsedDepth1).toBeLessThan(parsed.filesParsed)
  })
})

describe('renderStats — corrupt-line vs schema-mismatch (ADR-0003, requirement 2)', () => {
  it('appear on separate lines under separate headings, sum never shown', () => {
    const stats = realisticStats({
      anomalyCounts: {
        ...realisticStats().anomalyCounts,
        'corrupt-line': 7,
        'schema-mismatch': 4,
      },
    })
    const text = renderStats(stats, 'text', META)

    expect(text).toMatch(/corrupt lines.*\n.*corrupt-line:\s*7/is)
    expect(text).toMatch(/schema mismatches.*\n.*schema-mismatch:\s*4/is)

    const corruptHeadingIdx = text.indexOf('Anomalies — corrupt lines')
    const schemaHeadingIdx = text.indexOf('Anomalies — schema mismatches')
    expect(corruptHeadingIdx).toBeGreaterThanOrEqual(0)
    expect(schemaHeadingIdx).toBeGreaterThan(corruptHeadingIdx)

    // The sum (11) must never appear as a bare figure inside the anomalies
    // section — scoped to that section (not the whole report) because 11
    // can coincidentally appear as a substring of an unrelated token-count
    // figure elsewhere (e.g. "11,150,089"), which would be a false positive
    // unrelated to this requirement.
    const anomaliesSection = text.slice(corruptHeadingIdx)
    expect(anomaliesSection).not.toMatch(/\b11\b/)
  })
})

describe('renderStats — rejectionsByField ordering', () => {
  it('preserves given order (count-descending, non-alphabetical), truncates nothing', () => {
    const stats = realisticStats({
      rejectionsByField: [
        { field: 'zebra', count: 40 },
        { field: 'apple', count: 12 },
        { field: 'middle', count: 3 },
        { field: 'aardvark', count: 1 },
      ],
    })
    const text = renderStats(stats, 'text', META)

    const zebraIdx = text.indexOf('zebra:')
    const appleIdx = text.indexOf('apple:')
    const middleIdx = text.indexOf('middle:')
    const aardvarkIdx = text.indexOf('aardvark:')

    expect(zebraIdx).toBeGreaterThanOrEqual(0)
    expect(appleIdx).toBeGreaterThan(zebraIdx)
    expect(middleIdx).toBeGreaterThan(appleIdx)
    expect(aardvarkIdx).toBeGreaterThan(middleIdx)

    // Nothing truncated: all four fields present.
    for (const f of ['zebra', 'apple', 'middle', 'aardvark']) {
      expect(text).toContain(f)
    }

    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { rejectionsByField: { field: string; count: number }[] }
    expect(parsed.rejectionsByField.map((r) => r.field)).toEqual([
      'zebra',
      'apple',
      'middle',
      'aardvark',
    ])
  })
})

describe('renderStats — readerVersion and ratesVersion', () => {
  it('present in both formats', () => {
    const stats = realisticStats()
    const text = renderStats(stats, 'text', { readerVersion: '9.9.9-test' })
    expect(text).toContain('9.9.9-test')
    expect(text).toContain(RATES_VERSION)

    const json = renderStats(stats, 'json', { readerVersion: '9.9.9-test' })
    const parsed = JSON.parse(json) as { readerVersion: string; ratesVersion: string }
    expect(parsed.readerVersion).toBe('9.9.9-test')
    expect(parsed.ratesVersion).toBe(RATES_VERSION)
  })
})

describe('renderStats — scan-run fence (verify check 8)', () => {
  it('json emits lastScanRunId and lastScanFinishedAt from the stats object', () => {
    const stats = realisticStats({
      lastScanRunId: 7,
      lastScanFinishedAt: '2026-08-03T12:00:00.000Z',
    })
    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as {
      lastScanRunId: unknown
      lastScanFinishedAt: unknown
    }

    // Non-null values present, not merely "the key exists" — a key present
    // with `undefined` (dropped by JSON.stringify) would pass a `'key' in
    // parsed` check while emitting nothing usable as a fence.
    expect(parsed.lastScanRunId).toBe(7)
    expect(parsed.lastScanFinishedAt).toBe('2026-08-03T12:00:00.000Z')
  })
})

describe('renderStats — zero-corpus case', () => {
  it('renders without dividing by zero', () => {
    const text = renderStats(ZERO_STATS, 'text', META)
    expect(text).not.toContain('NaN')
    expect(text).not.toContain('Infinity')
    expect(text).toContain('0')

    const json = renderStats(ZERO_STATS, 'json', META)
    expect(json).not.toContain('NaN')
    expect(json).not.toContain('Infinity')
    const parsed = JSON.parse(json) as { filesSeenToParsedRatio: unknown }
    expect(parsed.filesSeenToParsedRatio).toBeNull()
  })
})

describe('renderStats — branch stats always render (requirement 5)', () => {
  it('abandonedPrompts 0 still renders the label', () => {
    const stats = realisticStats({
      branchStats: { sessionsWithBranches: 0, abandonedPrompts: 0, finalPathPrompts: 500 },
    })
    const text = renderStats(stats, 'text', META)
    expect(text).toContain('abandoned prompts:')
    expect(text).toMatch(/abandoned prompts:\s*0\b/)
  })
})

describe('renderStats — cim.10 walk-anomaly merge', () => {
  it('reports meta.walkAnomalyCounts value even when the stats object says 0', () => {
    const stats = realisticStats({
      anomalyCounts: { ...realisticStats().anomalyCounts, 'unexpected-depth': 0 },
    })
    const text = renderStats(stats, 'text', {
      readerVersion: META.readerVersion,
      walkAnomalyCounts: { 'unexpected-depth': 3 },
    })
    expect(text).toMatch(/unexpected-depth:\s*3\b/)

    const json = renderStats(stats, 'json', {
      readerVersion: META.readerVersion,
      walkAnomalyCounts: { 'unexpected-depth': 3 },
    })
    const parsed = JSON.parse(json) as { anomalyCounts: Record<string, number> }
    expect(parsed.anomalyCounts['unexpected-depth']).toBe(3)
  })

  it('without meta.walkAnomalyCounts, honestly marks unexpected-depth as unmeasured rather than a silent 0', () => {
    const stats = realisticStats({
      anomalyCounts: { ...realisticStats().anomalyCounts, 'unexpected-depth': 0 },
    })
    const text = renderStats(stats, 'text', META)
    expect(text).toMatch(/unexpected-depth:\s*0.*not measured/i)

    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { anomalyMeasured: Record<string, boolean> }
    expect(parsed.anomalyMeasured['unexpected-depth']).toBe(false)
  })

  it('mutation check: removing the merge must fail this test', () => {
    const stats = realisticStats({
      anomalyCounts: { ...realisticStats().anomalyCounts, 'unexpected-depth': 0 },
    })
    const text = renderStats(stats, 'text', {
      readerVersion: META.readerVersion,
      walkAnomalyCounts: { 'unexpected-depth': 3 },
    })
    expect(text).toMatch(/unexpected-depth:\s*3\b/)
    expect(text).not.toMatch(/unexpected-depth:\s*0\b/)
  })
})

describe('renderStats — zero-count anomaly kinds omitted from text, not JSON', () => {
  it('text notes the omission count; JSON keeps every kind', () => {
    const stats = realisticStats({
      anomalyCounts: {
        'corrupt-line': 7,
        'unknown-record-type': 0,
        'schema-mismatch': 4,
        'missing-leaf': 0,
        'orphan-record': 0,
        cycle: 0,
        'duplicate-uuid': 0,
        'unexpected-depth': 0,
        'multiple-session-ids': 0,
        'cross-file-uuid': 0,
      },
    })
    const text = renderStats(stats, 'text', META)
    expect(text).toMatch(/\(\d+ kinds with zero omitted\)/)

    const json = renderStats(stats, 'json', META)
    const parsed = JSON.parse(json) as { anomalyCounts: Record<string, number> }
    expect(Object.keys(parsed.anomalyCounts).sort()).toEqual([...ALL_KINDS].sort())
  })
})

describe('renderStats — partial-store banner (ateam-2y8)', () => {
  it('prints no banner for a clean store', () => {
    // The negative case first: a banner that fires on a healthy store trains
    // an operator to ignore it, which costs more than never having built it.
    const text = renderStats(realisticStats(), 'text', META)
    expect(text).not.toContain('DEGRADED')
    expect(text).not.toContain('PARTIAL')
    // The report must still start with its own header, not a blank line left
    // behind by a suppressed banner.
    expect(text.startsWith('corpus stats  (reader ')).toBe(true)
  })

  it('leads with the banner when a scan never finished', () => {
    const text = renderStats(realisticStats({ unfinishedScanRuns: 1 }), 'text', META)

    // ABOVE the numbers, asserted positionally rather than by mere presence.
    // A `toContain` alone passes for a banner appended at the very end —
    // which is the rendering this issue exists to prevent, since a warning
    // below 45 lines of confident figures is one the reader meets after
    // having already believed them.
    expect(text.startsWith('!! DEGRADED')).toBe(true)
    expect(text.indexOf('DEGRADED')).toBeLessThan(text.indexOf('seen (find-equivalent)'))

    // Says what to DO, not merely that something is wrong.
    expect(text).toContain('scan --full')
    // Names the corpus as truncated, in the reader's vocabulary.
    expect(text).toContain('TRUNCATED')
  })

  it('reports the run count, and pluralizes it', () => {
    // Three crashes is a reproducible failure; one is a fluke. The count is
    // the only thing in the banner that lets an operator tell them apart, so
    // a banner that hardcoded "a scan run" would lose the distinction.
    const one = renderStats(realisticStats({ unfinishedScanRuns: 1 }), 'text', META)
    expect(one).toContain('1 scan run started and never finished')

    const three = renderStats(realisticStats({ unfinishedScanRuns: 3 }), 'text', META)
    expect(three).toContain('3 scan runs started and never finished')
  })

  it('still renders the full report under the banner', () => {
    // The banner degrades the report, it does not replace it: the numbers are
    // what an operator debugging the crash actually needs. (`corpus verify`
    // makes the opposite call for its check table — see verify-render.ts's
    // REQUIREMENT-2 RULING — because there the numbers are verdicts a reader
    // can mistake for a green run, and here they are raw counts.)
    const text = renderStats(realisticStats({ unfinishedScanRuns: 1 }), 'text', META)
    expect(text).toContain('seen (find-equivalent)')
    expect(text).toContain('Branch stats')
    expect(text).toContain('Unknown record types')
  })

  it('carries unfinishedScanRuns into JSON, whether zero or not', () => {
    // The ONLY route this fact has to `corpus verify`, which never opens a
    // store. Both directions asserted: emitting the field only when nonzero
    // would make it indistinguishable from an absent key at the consumer, and
    // verify's schema requires it unconditionally.
    const partial = JSON.parse(
      renderStats(realisticStats({ unfinishedScanRuns: 2 }), 'json', META),
    ) as Record<string, unknown>
    expect(partial.unfinishedScanRuns).toBe(2)

    const clean = JSON.parse(renderStats(realisticStats(), 'json', META)) as Record<string, unknown>
    expect(clean.unfinishedScanRuns).toBe(0)
  })

  it('does not put the banner in JSON', () => {
    // Text gets prose for a human; JSON gets the number for a machine. A
    // banner string in the payload would be an unparsed second encoding of
    // the same fact, and `canonicalJson` byte-comparability is the property
    // that would quietly pay for it.
    const json = renderStats(realisticStats({ unfinishedScanRuns: 1 }), 'json', META)
    expect(json).not.toContain('DEGRADED')
  })
})
