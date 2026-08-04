import { describe, expect, it, vi } from 'vitest'
import type { ScanEvent, ScanOptions, ScanSummary } from '../../src/domain/index.ts'
import { DEFAULT_CONCURRENCY } from '../../src/domain/index.ts'
import { scanCorpus } from '../../src/corpus/normalize.ts'
import { fixturePath, readFixture } from '../helpers/fixtures.ts'
import { listDir } from '../../src/corpus/fs.ts'
import { makeTempDir, writeTempFileIn } from '../helpers/tmp.ts'

/**
 * `scanCorpus` (ateam-ktc.3): the driver that turns `walkCorpus` + `normalizeFile`
 * into the `ScanEvent` stream the CLI consumes.
 *
 * `fixtures/corpus/*.jsonl` sits FLAT — thirteen files directly under
 * `fixtures/corpus/`, no project subdirectory — so walking `fixtures/corpus/`
 * itself puts every one of them at depth 0 (`unexpected-depth`), not depth 1.
 * `fixtures/corpus/nested-depths/` is the one fixture tree actually shaped
 * like a real corpus (`<project>/<session>...`), which is why the task brief
 * names it for depth-gating coverage.
 *
 * So this file uses two roots: `NESTED_ROOT` directly against the frozen
 * fixture tree, unmodified, for everything depth-shaped; and a TEMP root this
 * file builds by copying the thirteen flat fixtures' bytes (via `readFixture`,
 * read-only) into a proper `<project>/<session>.jsonl` layout, for tests that
 * want many real, varied session bundles at a clean, single depth. Copying
 * bytes into a temp dir is not "touching a fixture" — nothing under
 * `fixtures/` is written, and the frozen files are read exactly as
 * `corpus-store-seam.test.ts` already reads them.
 */

const NESTED_ROOT = fixturePath('corpus', 'nested-depths')

/** Every `*.jsonl` directly under `fixtures/corpus/` (the flat, non-nested set). */
function flatFixtureNames(): string[] {
  return listDir(fixturePath('corpus'))
    .filter((entry) => entry.isFile && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Builds a temp `<root>/<project>/<name>` tree from the flat fixtures, so
 * `walkCorpus` sees proper depth-1 session files rather than the depth-0
 * layout `fixtures/corpus/` has on disk. Returns the root and the count
 * copied, so tests assert against the real count rather than a hardcoded one.
 */
function buildFlatFixtureRoot(): { readonly root: string; readonly names: readonly string[] } {
  const root = makeTempDir('scan-flat-fixtures')
  const names = flatFixtureNames()
  for (const name of names) {
    writeTempFileIn(root, `proj/${name}`, readFixture('corpus', name))
  }
  return { root, names }
}

function baseOpts(root: string, overrides: Partial<ScanOptions> = {}): ScanOptions {
  return {
    root,
    parseSubagents: false,
    concurrency: DEFAULT_CONCURRENCY,
    ...overrides,
  }
}

/** Drains a scan into its three event buckets, for assertions that want the whole shape. */
async function drain(opts: ScanOptions): Promise<{
  readonly inventory: readonly Extract<ScanEvent, { kind: 'inventory' }>[]
  readonly sessions: readonly Extract<ScanEvent, { kind: 'session' }>[]
  readonly done: readonly Extract<ScanEvent, { kind: 'done' }>[]
}> {
  const inventory: Extract<ScanEvent, { kind: 'inventory' }>[] = []
  const sessions: Extract<ScanEvent, { kind: 'session' }>[] = []
  const done: Extract<ScanEvent, { kind: 'done' }>[] = []

  for await (const event of scanCorpus(opts)) {
    if (event.kind === 'inventory') inventory.push(event)
    else if (event.kind === 'session') sessions.push(event)
    else done.push(event)
  }

  return { inventory, sessions, done }
}

/** `ScanSummary` minus the one field the task brief documents as nondeterministic. */
function withoutElapsed(summary: ScanSummary): Omit<ScanSummary, 'elapsedMs'> {
  return {
    filesSeen: summary.filesSeen,
    filesParsed: summary.filesParsed,
    filesSkipped: summary.filesSkipped,
    filesByDepth: summary.filesByDepth,
    sessions: summary.sessions,
    projects: summary.projects,
    humanPrompts: summary.humanPrompts,
    totalUserRecords: summary.totalUserRecords,
    unknownTypeCounts: summary.unknownTypeCounts,
    anomalyCounts: summary.anomalyCounts,
  }
}

describe('scanCorpus: event ordering', () => {
  it('emits every inventory event before any session event', async () => {
    const { root } = buildFlatFixtureRoot()
    const kinds: string[] = []
    for await (const event of scanCorpus(baseOpts(root))) {
      kinds.push(event.kind)
    }

    const lastInventoryIndex = kinds.lastIndexOf('inventory')
    const firstSessionIndex = kinds.indexOf('session')
    expect(lastInventoryIndex).toBeGreaterThanOrEqual(0)
    expect(firstSessionIndex).toBeGreaterThanOrEqual(0)
    expect(lastInventoryIndex).toBeLessThan(firstSessionIndex)
  })

  it('emits exactly one inventory event per file on disk, regardless of parseSubagents', async () => {
    // Criterion 1: "files seen" must match an independent walk of the same
    // tree even when parsing is depth-gated — inventory is never gated.
    const { inventory } = await drain(baseOpts(NESTED_ROOT, { parseSubagents: false }))
    expect(inventory).toHaveLength(3)
    const depths = inventory.map((e) => e.file.depth).sort((a, b) => a - b)
    expect(depths).toEqual([1, 3, 5])
  })

  it('done yields exactly once, last, and carries a summary', async () => {
    const { root } = buildFlatFixtureRoot()
    const events = []
    for await (const event of scanCorpus(baseOpts(root))) {
      events.push(event)
    }
    const doneEvents = events.filter((e) => e.kind === 'done')
    expect(doneEvents).toHaveLength(1)
    expect(events.at(-1)?.kind).toBe('done')
  })
})

describe('scanCorpus: early consumer break still gets a summary', () => {
  it('a for-await break still runs the finally cleanup without hanging or throwing', async () => {
    const { root } = buildFlatFixtureRoot()
    // `for await ... break` calls the generator's `.return()` under the hood,
    // which runs the `finally` block — but the VALUE that block yields is
    // discarded by the language, because the loop already exited before that
    // yield could be observed. So the property provable from inside a normal
    // consuming loop is narrower than "I saw a done event": it is "breaking
    // early terminates cleanly", which this asserts by requiring the awaited
    // for-await to actually finish (rather than hang) after only 2 events.
    let iterations = 0
    await expect(
      (async () => {
        for await (const event of scanCorpus(baseOpts(root))) {
          void event
          iterations += 1
          if (iterations === 2) break
        }
      })(),
    ).resolves.toBeUndefined()
    expect(iterations).toBe(2)
  })

  it('driving the generator directly shows the finally-block done is real, not skipped', async () => {
    // Requirement 3, proven at the generator-protocol level rather than
    // through for-await's early exit (which by design cannot observe a
    // value yielded during cleanup — see the test above). Calling `.return()`
    // explicitly is the one way to see that `finally` really does yield
    // `{ kind: 'done' }` rather than swallowing it: per the async generator
    // spec, a `finally` block that itself yields intercepts `.return()` and
    // delivers that yield as an ordinary `{ value, done: false }` result;
    // only the NEXT call reports `done: true`.
    const { root } = buildFlatFixtureRoot()
    const gen = scanCorpus(baseOpts(root))

    const first = await gen.next()
    expect(first.done).toBe(false)

    const afterReturn = await gen.return(undefined)
    expect(afterReturn.done).toBe(false)
    expect(afterReturn.value?.kind).toBe('done')
    if (afterReturn.value?.kind === 'done') {
      // Only one file was ever fully inventoried before the early return, so
      // filesSeen must be less than the full flat-fixture count — proving
      // the summary reflects a genuinely EARLY stop, not a completed scan
      // that happened to be labeled "done" at the end.
      expect(afterReturn.value.summary.filesSeen).toBeLessThan(flatFixtureNames().length)
    }

    const final = await gen.next()
    expect(final.done).toBe(true)
  })
})

describe('scanCorpus: depth gating', () => {
  it('parseSubagents: false parses only depth-1 files', async () => {
    const { sessions, done } = await drain(baseOpts(NESTED_ROOT, { parseSubagents: false }))
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.bundle.file.depth).toBe(1)

    const summary = done[0]?.summary
    expect(summary?.filesSeen).toBe(3)
    expect(summary?.filesParsed).toBe(1)
    expect(summary?.filesSkipped).toBe(2)
  })

  it('parseSubagents: true parses every depth', async () => {
    const { sessions, done } = await drain(baseOpts(NESTED_ROOT, { parseSubagents: true }))
    expect(sessions).toHaveLength(3)
    const depths = sessions.map((e) => e.bundle.file.depth).sort((a, b) => a - b)
    expect(depths).toEqual([1, 3, 5])

    const summary = done[0]?.summary
    expect(summary?.filesSeen).toBe(3)
    expect(summary?.filesParsed).toBe(3)
    expect(summary?.filesSkipped).toBe(0)
  })

  it('filesByDepth counts every depth regardless of parsing', async () => {
    const { done } = await drain(baseOpts(NESTED_ROOT, { parseSubagents: false }))
    expect(done[0]?.summary.filesByDepth).toEqual({ 1: 1, 3: 1, 5: 1 })
  })
})

describe('scanCorpus: since filtering', () => {
  // `CorpusFile` carries no parse-time information before a file is opened,
  // so `since` is checked against `mtimeMs` — the only signal available
  // pre-parse. Documented on `shouldParse` in normalize.ts; this proves the
  // behavior black-box against a temp tree this test controls the mtimes of
  // (by controlling write ORDER — see the comment below on why not an
  // explicit utime call).
  function writeSinceFixture(root: string, sessionId: string): void {
    writeTempFileIn(
      root,
      `proj/${sessionId}.jsonl`,
      JSON.stringify({
        type: 'user',
        uuid: '00000000-0000-4000-8000-0000000000aa',
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-01T00:00:00.000Z',
        cwd: '/home/fixture/proj',
        promptSource: 'typed',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'since-filter fixture' },
      }) + '\n',
    )
  }

  it('a file older than since is still inventoried but not parsed', async () => {
    const root = makeTempDir('scan-since')
    writeSinceFixture(root, 's-old')
    // Real time gap so the two files' mtimes are ordered, not merely written
    // in sequence — same-millisecond writes on a fast filesystem could tie.
    // `tests/helpers/tmp.ts` exposes no `utimesSync`, and this file may not
    // add a second way to touch mtime beyond that helper and
    // `src/corpus/fs.ts` (neither exposes one), so write order plus a real
    // delay is the only lever available.
    await new Promise((resolve) => setTimeout(resolve, 15))
    const cutoff = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, 15))
    writeSinceFixture(root, 's-new')

    const { inventory, sessions, done } = await drain(
      baseOpts(root, { parseSubagents: false, since: cutoff }),
    )

    // Inventory is unconditional: `since` gates parsing, not discovery.
    expect(inventory).toHaveLength(2)

    const parsedIds = sessions.map((e) => e.bundle.sessionId).sort()
    expect(parsedIds).toEqual(['s-new'])

    const summary = done[0]?.summary
    expect(summary?.filesSeen).toBe(2)
    expect(summary?.filesParsed).toBe(1)
    expect(summary?.filesSkipped).toBe(1)
  })

  it('an omitted since parses every depth-1 file', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const { sessions } = await drain(baseOpts(root, { parseSubagents: false }))
    expect(sessions).toHaveLength(names.length)
  })
})

describe('scanCorpus: walk anomalies', () => {
  it('unexpected-depth from walkCorpus is folded into anomalyCounts, not attached to a session', async () => {
    const root = makeTempDir('scan-unexpected-depth')
    // Depth 0 below root: a `.jsonl` sitting directly in the project
    // directory (no session file), which is not {1,3,5} — walkCorpus reports
    // unexpected-depth for exactly this shape (see the module doc comment's
    // ground-truth walk of fixtures/corpus/ itself).
    writeTempFileIn(root, 'x.jsonl', '{"type":"x-fixture-note","note":"depth probe"}\n')

    const { done } = await drain(baseOpts(root, { parseSubagents: true }))
    const summary = done[0]?.summary
    expect(summary?.anomalyCounts['unexpected-depth']).toBe(1)
  })

  it('anomalyCounts carries every AnomalyKind as a key, zero when absent', async () => {
    const { root } = buildFlatFixtureRoot()
    const { done } = await drain(baseOpts(root, { parseSubagents: false }))
    const counts = done[0]?.summary.anomalyCounts
    const expectedKinds = [
      'corrupt-line',
      'unknown-record-type',
      'schema-mismatch',
      'missing-leaf',
      'orphan-record',
      'cycle',
      'duplicate-uuid',
      'unexpected-depth',
      'multiple-session-ids',
    ]
    for (const kind of expectedKinds) {
      expect(counts, kind).toHaveProperty(kind)
      expect(typeof counts?.[kind as keyof typeof counts]).toBe('number')
    }
    // The flat fixtures copied into a proper depth-1 layout produce zero
    // unexpected-depth anomalies — a real assertion, not just key presence,
    // proving the temp layout this file builds is actually depth-1-shaped.
    expect(counts?.['unexpected-depth']).toBe(0)
  })
})

describe('scanCorpus: ScanSummary tallies', () => {
  it('matches independently-computed totals over the flat fixture set', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const { sessions, done } = await drain(baseOpts(root, { parseSubagents: false }))
    const summary = done[0]?.summary
    if (summary === undefined) throw new Error('no done event')

    expect(summary.filesSeen).toBe(names.length)
    expect(summary.filesParsed).toBe(names.length)
    expect(summary.filesSkipped).toBe(0)
    expect(summary.sessions).toBe(names.length)

    // Independently recomputed from the actual bundles the scan produced —
    // not a hardcoded expectation — so this test tracks fixture content
    // rather than needing hand-updated numbers whenever a fixture changes.
    let expectedHuman = 0
    let expectedTotalUserRecords = 0
    const expectedUnknownTypes: Record<string, number> = {}
    for (const { bundle } of sessions) {
      expectedTotalUserRecords += bundle.prompts.length
      expectedHuman += bundle.prompts.filter((p) => p.isHuman).length
      for (const [type, count] of Object.entries(bundle.unknownTypeCounts)) {
        expectedUnknownTypes[type] = (expectedUnknownTypes[type] ?? 0) + count
      }
    }

    expect(summary.humanPrompts).toBe(expectedHuman)
    expect(summary.totalUserRecords).toBe(expectedTotalUserRecords)
    expect(summary.unknownTypeCounts).toEqual(expectedUnknownTypes)

    // ADR-0004 pins totalUserRecords as rows in `prompts`, i.e. every user
    // record including machine-authored ones — never just the human subset.
    expect(summary.totalUserRecords).toBeGreaterThan(summary.humanPrompts)
  })

  it('projects counts distinct projectDir values, not file count', async () => {
    const { root } = buildFlatFixtureRoot()
    // All thirteen files were copied under one `proj/` directory, so they
    // share exactly one projectDir — a real assertion, not a tautology: a bug
    // that counted per-FILE instead of per-project would report 13, not 1.
    const { done } = await drain(baseOpts(root, { parseSubagents: false }))
    expect(done[0]?.summary.projects).toBe(1)
  })
})

describe('scanCorpus: determinism (criterion 3)', () => {
  it('scanning the same fixture tree twice yields identical summaries modulo elapsedMs', async () => {
    const { root } = buildFlatFixtureRoot()
    const first = await drain(baseOpts(root, { parseSubagents: false }))
    const second = await drain(baseOpts(root, { parseSubagents: false }))

    const firstSummary = first.done[0]?.summary
    const secondSummary = second.done[0]?.summary
    if (firstSummary === undefined || secondSummary === undefined) {
      throw new Error('no done event')
    }

    expect(firstSummary.elapsedMs).toBeTypeOf('number')
    expect(secondSummary.elapsedMs).toBeTypeOf('number')
    expect(withoutElapsed(firstSummary)).toEqual(withoutElapsed(secondSummary))
  })

  it('scanning twice yields identical bundles modulo scan-order (sorted by sessionId)', async () => {
    const { root } = buildFlatFixtureRoot()
    const first = await drain(baseOpts(root, { parseSubagents: false }))
    const second = await drain(baseOpts(root, { parseSubagents: false }))

    // Session events arrive in COMPLETION order, not file order — deliberately
    // (see scanCorpus's doc comment) — so a raw positional comparison would be
    // flaky by design. Sorting by sessionId first is what makes "identical
    // bundles" a meaningful, order-independent comparison.
    const bySessionId = (events: typeof first.sessions) =>
      [...events].sort((a, b) => (a.bundle.sessionId < b.bundle.sessionId ? -1 : 1))

    expect(bySessionId(first.sessions)).toEqual(bySessionId(second.sessions))
  })

  it('inventory events are identical in content across two scans (order not asserted)', async () => {
    const { root } = buildFlatFixtureRoot()
    const first = await drain(baseOpts(root, { parseSubagents: false }))
    const second = await drain(baseOpts(root, { parseSubagents: false }))

    const byPath = (events: typeof first.inventory) =>
      [...events].sort((a, b) => (a.file.path < b.file.path ? -1 : 1))

    expect(byPath(first.inventory)).toEqual(byPath(second.inventory))
  })
})

describe('scanCorpus: bounded pool', () => {
  it('never has more than `concurrency` reads in flight at once', async () => {
    // `readFileBytes` is CONTRACTUALLY synchronous (fs.ts) and
    // `readAndNormalize` never awaits it, so a mock returning a Promise is not
    // a faithful double — it breaks `splitLines`, which needs a real `Buffer`.
    // That rules out the usual "hold every call open, measure the peak"
    // technique.
    //
    // What works without touching that contract: increment on entry, return
    // the real synchronous Buffer, and schedule the decrement on a LATER
    // microtask. Each read is dispatched by `launch` as
    // `Promise.resolve().then(() => readAndNormalize(file))`, so the two-tick
    // delay keeps a read counted as in-flight across exactly the window the
    // pool considers it occupied — making `inFlight.size` observable from
    // outside rather than inferred.
    //
    // An earlier version measured `started - consumed` instead. That proxy is
    // one greater than the true in-flight count whenever the pool refills
    // before yielding the completed bundle — which is exactly what
    // `scanCorpus` does, and must do, so a consumer's per-file work does not
    // drain the pool (see the refill comment in normalize.ts). The proxy was
    // therefore measuring the thing the correct implementation perturbs.
    //
    // If scanCorpus used `mapWithConcurrency` (materializes via
    // `Readable.map`) or an unbounded `Promise.all`, every file's read would
    // run before the first `session` event, and the peak would be the full
    // file count.
    vi.resetModules()
    const root = makeTempDir('scan-bounded-pool')
    const fileCount = 12
    for (let i = 0; i < fileCount; i += 1) {
      const sessionId = `s-${String(i).padStart(2, '0')}`
      writeTempFileIn(
        root,
        `proj/${sessionId}.jsonl`,
        JSON.stringify({
          type: 'user',
          uuid: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-08-01T00:00:00.000Z',
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'bounded-pool fixture' },
        }) + '\n',
      )
    }

    const concurrency = 3
    let started = 0
    let sessions = 0
    let inFlight = 0
    let maxOutstanding = 0
    let boundViolatedAt: number | null = null

    vi.doMock('../../src/corpus/fs.ts', async () => {
      const actual =
        await vi.importActual<typeof import('../../src/corpus/fs.ts')>('../../src/corpus/fs.ts')
      return {
        ...actual,
        readFileBytes: (path: string): Buffer => {
          started += 1
          inFlight += 1
          maxOutstanding = Math.max(maxOutstanding, inFlight)
          // TWO microtask ticks, not one. `launch` dispatches each read as
          // `Promise.resolve().then(() => readAndNormalize(file))`, so a
          // single-tick decrement would free the slot before the pool
          // considers it free and under-report the peak. Nested
          // `queueMicrotask` states that delay explicitly.
          queueMicrotask(() => {
            queueMicrotask(() => {
              inFlight -= 1
            })
          })
          if (inFlight > concurrency && boundViolatedAt === null) {
            boundViolatedAt = started
          }
          // Still a real, synchronous Buffer — the mock only observes calls,
          // it does not change what readFileBytes hands back.
          return actual.readFileBytes(path)
        },
      }
    })

    try {
      const { scanCorpus: mockedScanCorpus } = await import('../../src/corpus/normalize.ts')
      const opts = baseOpts(root, { parseSubagents: false, concurrency })

      for await (const event of mockedScanCorpus(opts)) {
        if (event.kind === 'session') sessions += 1
      }

      expect(started).toBe(fileCount)
      // Every file that was read also reached the consumer: a pool that
      // bounds correctly but drops work would satisfy the peak assertions
      // below while silently losing sessions.
      expect(sessions).toBe(fileCount)
      expect(boundViolatedAt).toBeNull()
      expect(maxOutstanding).toBeLessThanOrEqual(concurrency)
      // The pool actually reached its configured bound at some point — not
      // just "stayed under an unreached ceiling", which would also be true
      // of a implementation that (incorrectly) processed one file at a time.
      // This is what proves `concurrency` is being exploited, not merely
      // respected as an unused upper limit.
      expect(maxOutstanding).toBe(concurrency)
    } finally {
      vi.doUnmock('../../src/corpus/fs.ts')
      vi.resetModules()
    }
  })

  it('a concurrency of 1 processes files one at a time (the boundary case)', async () => {
    const root = makeTempDir('scan-bounded-pool-serial')
    for (let i = 0; i < 4; i += 1) {
      const sessionId = `s-${String(i)}`
      writeTempFileIn(
        root,
        `proj/${sessionId}.jsonl`,
        JSON.stringify({
          type: 'user',
          uuid: `00000000-0000-4000-8000-00000000000${String(i)}`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-08-01T00:00:00.000Z',
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'serial fixture' },
        }) + '\n',
      )
    }

    const { sessions } = await drain(baseOpts(root, { parseSubagents: false, concurrency: 1 }))
    expect(sessions).toHaveLength(4)
  })
})

describe('scanCorpus: a file vanishing between walk and read (requirement 9)', () => {
  function makeOneFileRoot(): string {
    const root = makeTempDir('scan-vanish')
    writeTempFileIn(
      root,
      'proj/s-vanish.jsonl',
      JSON.stringify({
        type: 'user',
        uuid: '00000000-0000-4000-8000-000000000abc',
        parentUuid: null,
        sessionId: 's-vanish',
        timestamp: '2026-08-01T00:00:00.000Z',
        cwd: '/home/fixture/proj',
        promptSource: 'typed',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'vanish fixture' },
      }) + '\n',
    )
    return root
  }

  it('ENOENT is Zone 1: the file is inventoried, counted skipped, and the scan completes', async () => {
    // walkCorpus already treats a directory disappearing mid-listing
    // (ENOENT/ENOTDIR) as corpus data, not a failure — see walk.ts. This
    // proves scanCorpus applies the same rule one level down, for a FILE
    // that walkCorpus already listed but that is gone by the time
    // readFileBytes tries to open it (Claude Code compacting its own
    // transcripts mid-scan is the real-world trigger named in the code
    // comment this test is pinning).
    vi.resetModules()
    const root = makeOneFileRoot()

    vi.doMock('../../src/corpus/fs.ts', async () => {
      const actual =
        await vi.importActual<typeof import('../../src/corpus/fs.ts')>('../../src/corpus/fs.ts')
      return {
        ...actual,
        readFileBytes: (): Buffer => {
          const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException
          error.code = 'ENOENT'
          throw error
        },
      }
    })

    try {
      const { scanCorpus: mockedScanCorpus } = await import('../../src/corpus/normalize.ts')
      const opts = baseOpts(root, { parseSubagents: false })

      const inventory: unknown[] = []
      const sessions: unknown[] = []
      let summary: ScanSummary | undefined
      for await (const event of mockedScanCorpus(opts)) {
        if (event.kind === 'inventory') inventory.push(event)
        else if (event.kind === 'session') sessions.push(event)
        else summary = event.summary
      }

      expect(inventory).toHaveLength(1) // still inventoried — walkCorpus saw it
      expect(sessions).toHaveLength(0) // never parsed — it was gone by read time
      expect(summary?.filesSeen).toBe(1)
      expect(summary?.filesParsed).toBe(0)
      expect(summary?.filesSkipped).toBe(1) // not a silent drop
    } finally {
      vi.doUnmock('../../src/corpus/fs.ts')
      vi.resetModules()
    }
  })

  it('EACCES (a genuine I/O failure, not corpus data) propagates rather than being swallowed', async () => {
    // The opposite decision from ENOENT, deliberately: walk.ts's own doc
    // comment on EACCES explains why — swallowing it risks the exact silent
    // undercount criterion 1 guards against. This proves scanCorpus does NOT
    // catch it and convert it into a skip.
    vi.resetModules()
    const root = makeOneFileRoot()

    vi.doMock('../../src/corpus/fs.ts', async () => {
      const actual =
        await vi.importActual<typeof import('../../src/corpus/fs.ts')>('../../src/corpus/fs.ts')
      return {
        ...actual,
        readFileBytes: (): Buffer => {
          const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException
          error.code = 'EACCES'
          throw error
        },
      }
    })

    try {
      const { scanCorpus: mockedScanCorpus } = await import('../../src/corpus/normalize.ts')
      const opts = baseOpts(root, { parseSubagents: false })

      await expect(async () => {
        for await (const event of mockedScanCorpus(opts)) {
          void event // draining until the throw
        }
      }).rejects.toThrow('EACCES')
    } finally {
      vi.doUnmock('../../src/corpus/fs.ts')
      vi.resetModules()
    }
  })
})
