import { describe, expect, it } from 'vitest'
import { runScan, type ScanDeps, type ScanSink } from '../../src/app/scan.ts'
import { FatalError } from '../../src/domain/errors.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import {
  asProjectDir,
  asScanRunId,
  asSessionId,
  type CorpusFile,
  type ScanEvent,
  type ScanOptions,
  type ScanSummary,
  type SessionBundle,
} from '../../src/domain/index.ts'

/**
 * `runScan` unit tests: a FAKE sink recording every call, and SCRIPTED event
 * sources — no database, no filesystem, per the driver's own seam design
 * (see `src/app/scan.ts`'s module doc comment).
 */

function makeFile(path: string, overrides: Partial<CorpusFile> = {}): CorpusFile {
  return {
    path,
    projectDir: asProjectDir('-home-fixture-proj'),
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: 100,
    mtimeMs: 1000,
    ...overrides,
  }
}

function makeBundle(file: CorpusFile, sessionId = 's-1'): SessionBundle {
  return {
    file,
    sessionId: asSessionId(sessionId),
    claudeCodeVersion: null,
    leafUuid: null,
    records: [],
    prompts: [],
    turns: [],
    unknownTypeCounts: {},
    anomalies: [],
  }
}

const EMPTY_ANOMALY_COUNTS: ScanSummary['anomalyCounts'] = {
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
}

function makeSummary(overrides: Partial<ScanSummary> = {}): ScanSummary {
  return {
    filesSeen: 0,
    filesParsed: 0,
    filesSkipped: 0,
    filesByDepth: {},
    sessions: 0,
    projects: 0,
    humanPrompts: 0,
    totalUserRecords: 0,
    unknownTypeCounts: {},
    anomalyCounts: EMPTY_ANOMALY_COUNTS,
    elapsedMs: 0,
    ...overrides,
  }
}

const RUN_ID = asScanRunId(42)

/**
 * Every call the fake sink observed, in order, tagged by method name.
 *
 * `runId` is captured on every method that takes one — `beginRun` is the sole
 * source of that id, and nothing downstream should ever see a different
 * value. A PE review found this fake originally discarded the parameter
 * (named `_runId`, unread) on `recordInventory`, `loadSession`, and
 * `finishRun`: replacing every runId the driver passed with a bogus literal
 * left all 11 tests green, because nothing compared the recorded value
 * against what `beginRun` returned. Capturing it here and asserting on it
 * below is the fix.
 */
type RecordedCall =
  | { readonly method: 'beginRun'; readonly readerVersion: string; readonly argsJson: string }
  | { readonly method: 'shouldParse'; readonly path: string }
  | { readonly method: 'recordInventory'; readonly runId: number; readonly path: string }
  | { readonly method: 'loadSession'; readonly runId: number; readonly path: string }
  | { readonly method: 'prune'; readonly paths: readonly string[] }
  | { readonly method: 'finishRun'; readonly runId: number; readonly summary: ScanSummary }

interface FakeSink extends ScanSink {
  readonly calls: RecordedCall[]
}

function makeFakeSink(options: { readonly shouldParseResult?: boolean } = {}): FakeSink {
  const calls: RecordedCall[] = []
  const shouldParseResult = options.shouldParseResult ?? true
  return {
    calls,
    beginRun(meta) {
      calls.push({ method: 'beginRun', readerVersion: meta.readerVersion, argsJson: meta.argsJson })
      return RUN_ID
    },
    shouldParse(file) {
      calls.push({ method: 'shouldParse', path: file.path })
      return shouldParseResult
    },
    recordInventory(runId, file) {
      calls.push({ method: 'recordInventory', runId: Number(runId), path: file.path })
    },
    loadSession(runId, bundle) {
      calls.push({ method: 'loadSession', runId: Number(runId), path: bundle.file.path })
    },
    finishRun(runId, summary) {
      calls.push({ method: 'finishRun', runId: Number(runId), summary })
    },
    pruneMissingFiles(presentPaths) {
      calls.push({ method: 'prune', paths: [...presentPaths].sort() })
      return presentPaths.size
    },
  }
}

function baseDeps(sink: ScanSink, source: ScanDeps['source']): ScanDeps {
  return {
    sink,
    source,
    readerVersion: 'test-reader-1',
    argsJson: '{"root":"/x"}',
    logger: silentLogger,
  }
}

const OPTIONS: ScanOptions = { root: '/corpus', parseSubagents: false, concurrency: 8 }

async function* scriptedSource(events: readonly ScanEvent[]): AsyncGenerator<ScanEvent> {
  for (const event of events) {
    // Scripted fakes still yield across a microtask, same as a real async
    // producer would — keeps `require-await` honest rather than suppressed.
    await Promise.resolve()
    yield event
  }
}

describe('runScan — call sequence', () => {
  it('calls beginRun first, all recordInventory before any loadSession, prune before finishRun, finishRun last', async () => {
    const sink = makeFakeSink()
    const fileA = makeFile('/corpus/a.jsonl')
    const fileB = makeFile('/corpus/b.jsonl')
    const summary = makeSummary({ filesSeen: 2, filesParsed: 1, filesSkipped: 1 })
    const events: ScanEvent[] = [
      { kind: 'inventory', file: fileA },
      { kind: 'inventory', file: fileB },
      { kind: 'session', bundle: makeBundle(fileA) },
      { kind: 'done', summary },
    ]
    const deps = baseDeps(sink, () => scriptedSource(events))

    await runScan(deps, OPTIONS)

    const methods = sink.calls.map((c) => c.method)
    // Safe BY CONSTRUCTION, not by luck: `indexOf`/`lastIndexOf` both return
    // -1 for an absent method, and -1 < -1 is false, so index-math alone
    // would pass even if `loadSession` or `prune` never fired at all. A PE
    // review confirmed this file relied on that -1 coincidence rather than
    // an explicit check. Assert presence first.
    expect(methods).toContain('beginRun')
    expect(methods).toContain('recordInventory')
    expect(methods).toContain('loadSession')
    expect(methods).toContain('prune')
    expect(methods).toContain('finishRun')

    expect(methods[0]).toBe('beginRun')
    expect(methods[methods.length - 1]).toBe('finishRun')

    const lastRecordInventoryIdx = methods.lastIndexOf('recordInventory')
    const firstLoadSessionIdx = methods.indexOf('loadSession')
    expect(lastRecordInventoryIdx).toBeLessThan(firstLoadSessionIdx)

    const pruneIdx = methods.indexOf('prune')
    const finishRunIdx = methods.indexOf('finishRun')
    expect(pruneIdx).toBeLessThan(finishRunIdx)

    // ITEM 1: runId threading. `beginRun` is the sole source of the run id;
    // every subsequent write must carry the SAME value it returned, not a
    // fresh or bogus one. A PE review replaced every runId passed to the sink
    // with `999 as unknown as ScanRunId` and all 11 tests still passed —
    // nothing compared the recorded value against `beginRun`'s return. These
    // assertions close that gap for the three sink methods that take a runId.
    const expectedRunId = Number(RUN_ID)
    for (const call of sink.calls) {
      if (call.method === 'recordInventory' || call.method === 'loadSession') {
        expect(call.runId, `${call.method} runId`).toBe(expectedRunId)
      }
    }
    const finishRunCall = sink.calls.find((c) => c.method === 'finishRun')
    expect(finishRunCall?.method).toBe('finishRun')
    if (finishRunCall?.method === 'finishRun') {
      expect(finishRunCall.runId).toBe(expectedRunId)
      // ITEM 2: the summary handed to finishRun is the scan_runs row's actual
      // content — a PE review replaced it with `{ ...summary, filesSeen: 0,
      // filesParsed: 0 }` and all 11 tests passed, because nothing asserted
      // on what finishRun actually received versus what the source emitted.
      expect(finishRunCall.summary).toEqual(summary)
    }
  })
})

describe('runScan — presentPaths built from inventory, never session (PROPERTY 1)', () => {
  it('prune receives ALL inventory paths even when only one file is parsed', async () => {
    const sink = makeFakeSink()
    const fileA = makeFile('/corpus/a.jsonl')
    const fileB = makeFile('/corpus/b.jsonl')
    const fileC = makeFile('/corpus/c.jsonl')
    // 3 inventory events, only 1 session event — the asymmetry a real corpus
    // has at scale (inventory unconditional, session only for parsed files).
    const events: ScanEvent[] = [
      { kind: 'inventory', file: fileA },
      { kind: 'inventory', file: fileB },
      { kind: 'inventory', file: fileC },
      { kind: 'session', bundle: makeBundle(fileB) },
      { kind: 'done', summary: makeSummary({ filesSeen: 3, filesParsed: 1, filesSkipped: 2 }) },
    ]
    const deps = baseDeps(sink, () => scriptedSource(events))

    const result = await runScan(deps, OPTIONS)

    const pruneCall = sink.calls.find((c) => c.method === 'prune')
    expect(pruneCall?.method).toBe('prune')
    // ABSOLUTE first: a test comparing prune's paths only against the
    // inventory paths (both non-empty) would pass even if presentPaths were
    // built from session events into a happens-to-match-3 set by accident.
    // Assert the count is nonzero and exactly 3 BEFORE any relative check —
    // this is the "assert absolutely before asserting relatively" rule from
    // the task: two empty sets compare equal and prove nothing.
    if (pruneCall?.method === 'prune') {
      expect(pruneCall.paths.length).toBeGreaterThan(0)
      expect(pruneCall.paths).toEqual(['/corpus/a.jsonl', '/corpus/b.jsonl', '/corpus/c.jsonl'])
    }

    // ITEM 3: prunedCount propagation. A PE review hardcoded `runScan`'s
    // returned `prunedCount` to 0 and all 11 tests passed — nothing checked
    // that the driver's return value actually carries the sink's own report
    // of how many rows it removed, as opposed to some other number (or none).
    // The fake's `pruneMissingFiles` returns `presentPaths.size`, so this
    // pins it to the 3 paths scripted above.
    expect(result.prunedCount).toBe(3)
  })
})

describe('runScan — abort propagation (PROPERTY 3)', () => {
  async function* abortingSource(): AsyncGenerator<ScanEvent> {
    await Promise.resolve()
    yield { kind: 'inventory', file: makeFile('/corpus/a.jsonl') }
    throw new FatalError('io-failure', 'io-failure')
  }

  it('propagates the error and never calls finishRun', async () => {
    const sink = makeFakeSink()
    const deps = baseDeps(sink, () => abortingSource())

    await expect(runScan(deps, OPTIONS)).rejects.toThrow(FatalError)
    await expect(runScan(deps, OPTIONS)).rejects.toThrow('io-failure')

    expect(sink.calls.some((c) => c.method === 'finishRun')).toBe(false)
  })

  // Pinned SEPARATELY from the finishRun assertion above: these are two
  // different consequences (a committed-but-truncated run record, vs.
  // permanently deleting files that still exist), and a refactor could
  // regress one without regressing the other.
  it('never calls prune', async () => {
    const sink = makeFakeSink()
    const deps = baseDeps(sink, () => abortingSource())

    await expect(runScan(deps, OPTIONS)).rejects.toThrow(FatalError)

    expect(sink.calls.some((c) => c.method === 'prune')).toBe(false)
  })
})

describe('runScan — missing done event (PROPERTY 4)', () => {
  async function* noDoneSource(): AsyncGenerator<ScanEvent> {
    await Promise.resolve()
    yield { kind: 'inventory', file: makeFile('/corpus/a.jsonl') }
    // Completes normally with no `done` — a producer bug, not a real abort.
  }

  it('throws FatalError(invariant-violation)', async () => {
    const sink = makeFakeSink()
    const deps = baseDeps(sink, () => noDoneSource())

    let caught: unknown
    try {
      await runScan(deps, OPTIONS)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(FatalError)
    expect((caught as FatalError).code).toBe('invariant-violation')
  })

  it('never calls finishRun when the invariant fires', async () => {
    const sink = makeFakeSink()
    const deps = baseDeps(sink, () => noDoneSource())

    await expect(runScan(deps, OPTIONS)).rejects.toThrow(FatalError)

    expect(sink.calls.some((c) => c.method === 'finishRun')).toBe(false)
  })
})

describe('runScan — two `done` events (ITEM 4, low severity)', () => {
  // A real `scanCorpus` cannot emit two `done`s — its `finally` runs exactly
  // once (see normalize.ts). This pins current behavior anyway: `summary =
  // event.summary` is unguarded assignment, so the LAST `done` wins. That is
  // an implementation accident, not a documented contract, and exactly the
  // kind of line a future maintainer "cleans up" into `summary ??= event.summary`
  // (first wins) without noticing the behavior change. Pinning with a test,
  // rather than only a comment, catches that refactor.
  async function* twoDoneSource(): AsyncGenerator<ScanEvent> {
    await Promise.resolve()
    yield { kind: 'done', summary: makeSummary({ filesSeen: 1 }) }
    yield { kind: 'done', summary: makeSummary({ filesSeen: 2 }) }
  }

  it('the second done overwrites the first — last-done-wins', async () => {
    const sink = makeFakeSink()
    const deps = baseDeps(sink, () => twoDoneSource())

    const result = await runScan(deps, OPTIONS)

    expect(result.summary.filesSeen).toBe(2)
  })
})

describe('runScan — session event before any inventory (ITEM 5)', () => {
  // The driver must NOT re-implement the store's own guard — `loadSession`
  // throwing FatalError('invariant-violation') when `recordInventory` never
  // ran for that file is the STORE's responsibility (store/db.ts), not this
  // driver's. What IS this driver's responsibility, and what this test
  // actually pins, is that such a throw propagates out of `runScan` per
  // PROPERTY 3, and — same as any other abort — never reaches `prune` or
  // `finishRun`.
  it('a loadSession throw propagates and never reaches prune or finishRun', async () => {
    const sink = makeFakeSink()
    const throwingSink: ScanSink = {
      ...sink,
      loadSession() {
        throw new FatalError(
          'invariant-violation',
          'recordInventory was never called for this file',
        )
      },
    }
    const events: ScanEvent[] = [
      { kind: 'session', bundle: makeBundle(makeFile('/corpus/orphan.jsonl')) },
      { kind: 'done', summary: makeSummary() },
    ]
    const deps = baseDeps(throwingSink, () => scriptedSource(events))

    await expect(runScan(deps, OPTIONS)).rejects.toThrow(FatalError)

    expect(sink.calls.some((c) => c.method === 'prune')).toBe(false)
    expect(sink.calls.some((c) => c.method === 'finishRun')).toBe(false)
  })
})

describe('runScan — shouldParse before recordInventory (PROPERTY 5)', () => {
  it('calls shouldParse then recordInventory for the same file, in that order', async () => {
    const sink = makeFakeSink()
    const file = makeFile('/corpus/a.jsonl')
    const events: ScanEvent[] = [
      { kind: 'inventory', file },
      { kind: 'done', summary: makeSummary({ filesSeen: 1, filesSkipped: 1 }) },
    ]
    const deps = baseDeps(sink, () => scriptedSource(events))

    await runScan(deps, OPTIONS)

    const relevant = sink.calls.filter(
      (c): c is Extract<RecordedCall, { method: 'shouldParse' | 'recordInventory' }> =>
        (c.method === 'shouldParse' || c.method === 'recordInventory') && c.path === file.path,
    )
    expect(relevant.map((c) => c.method)).toEqual(['shouldParse', 'recordInventory'])
  })

  it('reports the unchanged count correctly', async () => {
    const sink = makeFakeSink({ shouldParseResult: false })
    const fileA = makeFile('/corpus/a.jsonl')
    const fileB = makeFile('/corpus/b.jsonl')
    const events: ScanEvent[] = [
      { kind: 'inventory', file: fileA },
      { kind: 'inventory', file: fileB },
      { kind: 'done', summary: makeSummary({ filesSeen: 2, filesSkipped: 2 }) },
    ]
    const deps = baseDeps(sink, () => scriptedSource(events))

    const result = await runScan(deps, OPTIONS)

    // Absolute first: both files reported unchanged, not merely "some".
    expect(result.unchangedCount).toBeGreaterThan(0)
    expect(result.unchangedCount).toBe(2)
  })

  it('reports zero unchanged when every file is new', async () => {
    const sink = makeFakeSink({ shouldParseResult: true })
    const events: ScanEvent[] = [
      { kind: 'inventory', file: makeFile('/corpus/a.jsonl') },
      { kind: 'done', summary: makeSummary({ filesSeen: 1, filesSkipped: 1 }) },
    ]
    const deps = baseDeps(sink, () => scriptedSource(events))

    const result = await runScan(deps, OPTIONS)

    expect(result.unchangedCount).toBe(0)
  })
})

describe('runScan — argsJson and readerVersion reach beginRun verbatim', () => {
  it('passes both through unmodified', async () => {
    const sink = makeFakeSink()
    const events: ScanEvent[] = [{ kind: 'done', summary: makeSummary() }]
    const deps: ScanDeps = {
      ...baseDeps(sink, () => scriptedSource(events)),
      readerVersion: 'reader-xyz',
      argsJson: '{"canonical":true}',
    }

    await runScan(deps, OPTIONS)

    const beginCall = sink.calls.find((c) => c.method === 'beginRun')
    expect(beginCall?.method).toBe('beginRun')
    if (beginCall?.method === 'beginRun') {
      expect(beginCall.readerVersion).toBe('reader-xyz')
      expect(beginCall.argsJson).toBe('{"canonical":true}')
    }
  })
})

describe('runScan — result shape', () => {
  it('returns the summary intact, so the CLI can feed walkAnomalyCounts to renderStats', async () => {
    const sink = makeFakeSink()
    const summary = makeSummary({
      filesSeen: 10,
      filesParsed: 4,
      filesSkipped: 6,
      anomalyCounts: { ...EMPTY_ANOMALY_COUNTS, 'unexpected-depth': 3 },
    })
    const events: ScanEvent[] = [{ kind: 'done', summary }]
    const deps = baseDeps(sink, () => scriptedSource(events))

    const result = await runScan(deps, OPTIONS)

    expect(result.summary).toEqual(summary)
    expect(result.summary.anomalyCounts['unexpected-depth']).toBe(3)
    expect(result.runId).toBe(RUN_ID)
  })
})
