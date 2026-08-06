import { PassThrough, Readable } from 'node:stream'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { DEFAULT_CONCURRENCY } from '../../src/domain/index.ts'
import { scanCorpus } from '../../src/corpus/normalize.ts'
import * as dbModule from '../../src/store/db.ts'
import { openStore } from '../../src/store/db.ts'
import { runScan, type ScanDeps, type ScanSink } from '../../src/app/scan.ts'
import { renderStats } from '../../src/app/stats.ts'
import { canonicalJson } from '../../src/domain/canonical.ts'
import { READER_VERSION, buildArgsJson } from '../../src/app/reader-version.ts'
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import { fixturePath, readFixture } from '../helpers/fixtures.ts'
import {
  makeTempDbPath,
  makeTempDir,
  removeTempFile,
  withUnreadableDir,
  writeTempFileIn,
  appendTempFile,
} from '../helpers/tmp.ts'
import { listDir, readFileBytes, statFile } from '../../src/corpus/fs.ts'
import type { ScanOptions } from '../../src/domain/corpus.ts'
import { runCorpus } from '../../src/cli/corpus.ts'
import {
  EXIT_CHECK_FAILED,
  EXIT_FATAL,
  EXIT_OK,
  EXIT_USAGE,
  FatalError,
} from '../../src/domain/errors.ts'
import type { CorpusStats } from '../../src/store/types.ts'

/**
 * Integration coverage for the wiring `src/cli/corpus.ts` performs: a real
 * `openStore` (real SQLite) driven by the real `scanCorpus`, through
 * `runScan` — the same call sequence the CLI itself makes.
 *
 * These properties are invisible to a fake sink: they hold only because a
 * real schema enforces them (FK ordering) or because the driver's contract
 * with a real store must survive two independent processes touching the same
 * file (idempotency, pruning). `tests/integration/corpus-store-seam.test.ts`
 * already proves per-bundle FK survival; this file proves the STREAM-WIDE
 * ordering contract `runScan` depends on, end to end.
 */

const NESTED_ROOT = fixturePath('corpus', 'nested-depths')

function baseOpts(root: string, overrides: Partial<ScanOptions> = {}): ScanOptions {
  return {
    root,
    parseSubagents: false,
    concurrency: DEFAULT_CONCURRENCY,
    ...overrides,
  }
}

/** Every `*.jsonl` directly under `fixtures/corpus/` (the flat, non-nested set). */
function flatFixtureNames(): string[] {
  return listDir(fixturePath('corpus'))
    .filter((entry) => entry.isFile && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Builds a temp `<root>/proj/<name>` tree from the flat fixtures, copying
 * bytes only — nothing under `fixtures/` is written. Same idiom as
 * `tests/integration/corpus-scan.test.ts`.
 */
function buildFlatFixtureRoot(): { readonly root: string; readonly names: readonly string[] } {
  const root = makeTempDir('cli-flat-fixtures')
  const names = flatFixtureNames()
  for (const name of names) {
    writeTempFileIn(root, `proj/${name}`, readFixture('corpus', name))
  }
  return { root, names }
}

/** Builds `ScanDeps` from a real, open `Store` — the same assembly `src/cli/corpus.ts` does. */
function depsFor(store: ReturnType<typeof openStore>, options: ScanOptions): ScanDeps {
  const sink: ScanSink = {
    ...store.ingest,
    pruneMissingFiles: store.query.pruneMissingFiles.bind(store.query),
  }
  return {
    sink,
    source: scanCorpus,
    readerVersion: READER_VERSION,
    argsJson: buildArgsJson(options),
    logger: silentLogger,
  }
}

describe('corpus CLI wiring: FK ordering end to end', () => {
  it('loadSession succeeds only because recordInventory ran first for every file in the stream', async () => {
    // A fake sink accepts any call order; only real SQLite's foreign key on
    // sessions.file_id enforces the stream-wide contract runScan depends on
    // (every inventory event before any session event — normalize.ts's doc
    // comment on scanCorpus). This is that enforcement, exercised for real.
    const { root, names } = buildFlatFixtureRoot()
    const store = openStore({ path: makeTempDbPath() })
    try {
      const options = baseOpts(root)
      await expect(runScan(depsFor(store, options), options)).resolves.toMatchObject({
        summary: { filesSeen: names.length, filesParsed: names.length },
      })
    } finally {
      store.close()
    }
  })
})

describe('corpus CLI wiring: scan twice is idempotent (criterion 3)', () => {
  it('filesSeen, filesParsed, sessions, projects, and anomalyCounts match across two scans into the same db', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)

    const store1 = openStore({ path: dbPath })
    let firstStats
    try {
      await runScan(depsFor(store1, options), options)
      firstStats = store1.query.corpusStats()
    } finally {
      store1.close()
    }

    // ANCHOR, before the equality assertions below: two EMPTY runs are also
    // equal to each other, so a driver that pumps the event stream and writes
    // nothing would pass every `secondStats.x === firstStats.x` check that
    // follows. This is the fourth occurrence of that exact class of bug (the
    // Wave 1 bug) — asserting a real, non-degenerate value FIRST is what
    // makes the equality checks below mean "identical AND correct" rather
    // than merely "identical".
    expect(firstStats.filesSeen).toBe(names.length)
    expect(firstStats.filesParsed).toBeGreaterThan(0)
    expect(firstStats.sessions).toBeGreaterThan(0)

    const store2 = openStore({ path: dbPath })
    let secondStats
    let secondResult
    try {
      secondResult = await runScan(depsFor(store2, options), options)
      secondStats = store2.query.corpusStats()
    } finally {
      store2.close()
    }

    expect(secondStats.filesSeen).toBe(firstStats.filesSeen)
    expect(secondStats.filesParsed).toBe(firstStats.filesParsed)
    expect(secondStats.sessions).toBe(firstStats.sessions)
    expect(secondStats.projects).toBe(firstStats.projects)
    expect(secondStats.anomalyCounts).toEqual(firstStats.anomalyCounts)

    // `unchangedCount` has no coverage anywhere else: app-scan.test.ts drives
    // `runScan` against a FAKE sink, and this count depends on
    // `IngestApi.shouldParse` comparing real `size_bytes`/`mtime_ms` columns
    // written by the FIRST scan against the real file stats the SECOND scan
    // reads off disk — a fake sink cannot model that comparison at all. Its
    // own doc comment (app/scan.ts) names "zero unchanged on a rescan" as a
    // bug signal nothing else in M0 would catch; asserting the real,
    // non-degenerate number here is that catch, and it doubles as this
    // test's own non-degenerate anchor for `secondResult`.
    expect(secondResult.unchangedCount).toBe(names.length)
  })

  it('byte-identical `corpus stats --json` across two scans (criterion 3 as a one-line diff)', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)

    const store1 = openStore({ path: dbPath })
    let firstJson: string
    try {
      await runScan(depsFor(store1, options), options)
      firstJson = renderStats(store1.query.corpusStats(), 'json', { readerVersion: READER_VERSION })
    } finally {
      store1.close()
    }

    // Same anchor as the test above, applied to the JSON rendering: an empty
    // corpus renders identically to itself too, so the byte-identity check
    // below must be preceded by proof this run actually ingested something.
    const firstParsed = JSON.parse(firstJson) as { filesSeen: number; sessions: number }
    expect(firstParsed.filesSeen).toBe(names.length)
    expect(firstParsed.sessions).toBeGreaterThan(0)

    const store2 = openStore({ path: dbPath })
    let secondJson: string
    try {
      await runScan(depsFor(store2, options), options)
      secondJson = renderStats(store2.query.corpusStats(), 'json', {
        readerVersion: READER_VERSION,
      })
    } finally {
      store2.close()
    }

    // `lastScanRunId`/`lastScanFinishedAt` are the verify check-8 fence
    // (types.ts's doc comment on `CorpusStats.lastScanRunId`) and are
    // SUPPOSED to differ across two real scans — that is the entire point of
    // the fence, and the reason this test could not simply assert
    // `secondJson === firstJson` unmodified once the fence exists. Comparing
    // the two payloads with the fence fields stripped keeps this test's
    // original claim (everything else about the corpus is byte-identical
    // across an idempotent rescan) while asserting separately, below, that
    // the fence itself did move — otherwise a fence that silently stopped
    // updating would make this "diff" pass having again proven nothing.
    // Re-serialized through `canonicalJson` so this stays a BYTE comparison,
    // which is what the comment above still calls it and what criterion 3
    // actually says. `toEqual` on the two parsed objects is structural
    // equality — a strictly weaker claim than the `toBe` this test made
    // before the fence existed, and weakening an assertion as a side effect
    // of adding a field is how a test quietly stops testing what it is named
    // for.
    //
    // Honesty about what this does NOT buy: it does not catch a
    // `canonicalJson` that stopped sorting keys. Both payloads are built by
    // the same code in the same process, so their key order agrees either
    // way — verified by mutation, sorting disabled, still green. Key-order
    // stability is a cross-BUILD property and needs the golden files, not
    // this test.
    const stripFence = (json: string): string => {
      const parsed = JSON.parse(json) as Record<string, unknown>
      const { lastScanRunId, lastScanFinishedAt, ...rest } = parsed
      void lastScanRunId
      void lastScanFinishedAt
      return canonicalJson(rest)
    }
    expect(stripFence(secondJson)).toBe(stripFence(firstJson))

    const firstFence = JSON.parse(firstJson) as { lastScanRunId: number }
    const secondFence = JSON.parse(secondJson) as { lastScanRunId: number }
    expect(typeof firstFence.lastScanRunId).toBe('number')
    expect(secondFence.lastScanRunId).toBeGreaterThan(firstFence.lastScanRunId)
  })
})

describe('removeTempFile: restricted to tmpdir()', () => {
  it('refuses a path outside tmpdir(), restoring the isolation guard tests/helpers/tmp.ts exists for', () => {
    expect(() => {
      removeTempFile('/etc/hosts')
    }).toThrow(/tmpdir/)
  })
})

describe('corpus CLI wiring: pruneMissingFiles end to end', () => {
  it('deleting a file and rescanning drops filesSeen by exactly one and removes the row', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)

    const store1 = openStore({ path: dbPath })
    try {
      const result1 = await runScan(depsFor(store1, options), options)
      expect(result1.summary.filesSeen).toBe(names.length)
    } finally {
      store1.close()
    }

    const firstName = names[0]
    if (firstName === undefined) throw new Error('no fixtures copied')
    removeTempFile(`${root}/proj/${firstName}`)

    const store2 = openStore({ path: dbPath })
    try {
      const result2 = await runScan(depsFor(store2, options), options)
      expect(result2.summary.filesSeen).toBe(names.length - 1)
      expect(result2.prunedCount).toBe(1)
      expect(store2.query.corpusStats().filesSeen).toBe(names.length - 1)
    } finally {
      store2.close()
    }
  })
})

describe('corpus CLI wiring: beginRun writes both NOT NULL columns', () => {
  it('reader_version and args_json are non-empty, and args_json round-trips to the effective options', async () => {
    const { root } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)

    const store = openStore({ path: dbPath })
    try {
      await runScan(depsFor(store, options), options)
    } finally {
      store.close()
    }

    // Reopen with a raw handle to inspect columns `Store` does not expose —
    // the same idiom `tests/integration/store-ingest.test.ts` uses to pin
    // `scan_runs` directly, after closing the Store that wrote them.
    const raw = new Database(dbPath, { readonly: true })
    try {
      const row = raw
        .prepare<[], { readonly reader_version: string; readonly args_json: string }>(
          'SELECT reader_version, args_json FROM scan_runs ORDER BY id DESC LIMIT 1',
        )
        .get()
      expect(row?.reader_version).toBeTruthy()
      expect(row?.args_json).toBeTruthy()
      expect(JSON.parse(row?.args_json ?? '')).toEqual(options)
    } finally {
      raw.close()
    }
  })
})

describe('corpus CLI wiring: cim.10 walk-anomaly merge is actually reached from scan', () => {
  it("the scan path's stats render unexpected-depth as MEASURED; a standalone stats call still reports it unmeasured", async () => {
    // Pins the exact call shape src/cli/corpus.ts's scan branch uses:
    // renderStats fed `walkAnomalyCounts: result.summary.anomalyCounts` right
    // after runScan returns, in the SAME process, before the store closes —
    // as opposed to a bare `corpus stats` invocation, which never has a
    // ScanSummary to hand it. Both halves of cim.10's honesty signal
    // (measured vs never-had-a-chance-to-measure) must be live, not just
    // unit-tested against a hand-built meta object.
    const root = makeTempDir('cli-unexpected-depth')
    // A `.jsonl` directly in the project directory (no session file) is not
    // depth {1,3,5} — walkCorpus reports `unexpected-depth` for exactly this
    // shape (see corpus-scan.test.ts's own walk-anomaly fixture).
    writeTempFileIn(root, 'x.jsonl', '{"type":"x-fixture-note","note":"depth probe"}\n')
    const dbPath = makeTempDbPath()
    const options = baseOpts(root, { parseSubagents: true })

    const store = openStore({ path: dbPath })
    let scanJson: string
    try {
      const result = await runScan(depsFor(store, options), options)
      expect(result.summary.anomalyCounts['unexpected-depth']).toBe(1)
      scanJson = renderStats(store.query.corpusStats(), 'json', {
        readerVersion: READER_VERSION,
        walkAnomalyCounts: result.summary.anomalyCounts,
      })
    } finally {
      store.close()
    }
    const scanParsed = JSON.parse(scanJson) as { anomalyMeasured: Record<string, boolean> }
    expect(scanParsed.anomalyMeasured['unexpected-depth']).toBe(true)

    // Reopen and render stats standalone — no ScanSummary in hand, the exact
    // shape `corpus stats` (no preceding scan in this process) is in.
    const standaloneStore = openStore({ path: dbPath })
    let standaloneJson: string
    try {
      standaloneJson = renderStats(standaloneStore.query.corpusStats(), 'json', {
        readerVersion: READER_VERSION,
      })
    } finally {
      standaloneStore.close()
    }
    const standaloneParsed = JSON.parse(standaloneJson) as {
      anomalyMeasured: Record<string, boolean>
    }
    expect(standaloneParsed.anomalyMeasured['unexpected-depth']).toBe(false)
  })
})

describe('corpus CLI wiring: filesParsed < filesSeen on a default scan (criterion 1)', () => {
  it('over fixtures/corpus/nested-depths (depths 1/3/5), a default scan parses fewer files than it sees', async () => {
    const store = openStore({ path: makeTempDbPath() })
    try {
      const options = baseOpts(NESTED_ROOT, { parseSubagents: false })
      const result = await runScan(depsFor(store, options), options)
      expect(result.summary.filesSeen).toBe(3)
      expect(result.summary.filesParsed).toBeLessThan(result.summary.filesSeen)
      expect(result.summary.filesParsed).toBe(1)
    } finally {
      store.close()
    }
  })
})

// -----------------------------------------------------------------------------
// corpus verify: CLI wiring (ateam-cim.22 / W4)
// -----------------------------------------------------------------------------

/**
 * `corpus verify`'s CLI branch is exercised IN-PROCESS, never a subprocess —
 * `tests/setup.ts`'s HOME sandbox and module-scope guards are monkey-patches
 * a child process would escape entirely (`tests/integration/cli-main.test.ts`
 * states this explicitly), so this suite drives `runCorpus` directly, the
 * same idiom every other describe block in this file already uses for
 * `scan`/`stats`.
 */

function captureStreams(): {
  readonly stderr: () => string
  readonly stdout: () => string
  readonly restore: () => void
} {
  const stderrChunks: string[] = []
  const stdoutChunks: string[] = []
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(String(chunk))
      return true
    })
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(String(chunk))
      return true
    })
  return {
    stderr: () => stderrChunks.join(''),
    stdout: () => stdoutChunks.join(''),
    restore: () => {
      stderrSpy.mockRestore()
      stdoutSpy.mockRestore()
    },
  }
}

/**
 * Replaces `process.stdin` for the duration of `body`, then restores the
 * original descriptor. `isTTY` is set via `Object.defineProperty` because
 * `process.stdin.isTTY` is normally a read-only-by-convention property Node
 * sets once at startup depending on the real terminal — tests need to force
 * both states (`true` for the hang guard, absent/`undefined` for a pipe) on
 * demand, in the same process, without an actual terminal or pipe attached.
 */
function withStdin<T>(stream: NodeJS.ReadStream, body: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true })
  return body().finally(() => {
    if (original !== undefined) Object.defineProperty(process, 'stdin', original)
  })
}

/** A readable stream standing in for a piped `corpus stats --json`, with `isTTY` unset (the pipe/redirect state). */
function pipedStdin(text: string): NodeJS.ReadStream {
  const stream = Readable.from([Buffer.from(text, 'utf8')]) as unknown as NodeJS.ReadStream
  return stream
}

/**
 * An interactive terminal: `isTTY: true` and a stream that NEVER ENDS.
 *
 * The never-ending part is the test, not a detail. An earlier version used
 * `Readable.from([])` — an empty but readable stream — and that made the TTY
 * guard's own removal undetectable: measured, DELETING THE GUARD ENTIRELY
 * left the suite at 20/20 green, because `readStdin` drained the empty
 * stream instantly to `''`, admission rejected it, and the run returned 3
 * for an unrelated reason. The `expect(readSpy).not.toHaveBeenCalled()`
 * assertion could not catch it either: `for await` iterates via
 * `Symbol.asyncIterator` and never routes through `.read()`, so the spy was
 * vacuous in exactly the direction that mattered.
 *
 * A `PassThrough` with nothing written and no `end()` models a real terminal
 * honestly — a human who has typed nothing. Deleting the guard now makes the
 * test HANG and time out rather than pass, which is the correct failure for
 * a guard whose entire purpose is preventing a hang.
 */
function ttyStdin(): NodeJS.ReadStream {
  const stream = new PassThrough() as unknown as NodeJS.ReadStream
  Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
  return stream
}

/** Depth-1 human and non-human user records plus one assistant record with token usage, minimal but non-degenerate. */
function verifyFixtureCorpus(root: string): void {
  const sessionId = '00000000-0000-4000-8000-000000000abc'
  const lines: string[] = []
  // 24 non-human + 1 human = 25 depth-1 user records, human rate 4% (inside [2%, 8%]).
  for (let i = 0; i < 25; i += 1) {
    const uuid = `00000000-0000-4000-8000-0000c000${i.toString().padStart(4, '0')}`
    const isHuman = i === 0
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-04T12:00:00.000Z',
        ...(isHuman
          ? { promptSource: 'typed', origin: { kind: 'human' } }
          : { promptSource: 'sdk', origin: { kind: 'tool-result' } }),
        message: { role: 'user', content: 'hello' },
      }),
    )
  }
  lines.push(
    JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000c00c000',
      parentUuid: null,
      sessionId,
      timestamp: '2026-08-04T12:00:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'reply' }],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 500,
        },
      },
    }),
  )
  writeTempFileIn(root, 'proj/session.jsonl', `${lines.join('\n')}\n`)
}

/** `CorpusStats` matching `verifyFixtureCorpus` exactly — every check should pass against it. */
function verifyFixtureStats(overrides: Partial<CorpusStats> = {}): CorpusStats {
  return {
    filesSeen: 1,
    filesParsed: 1,
    filesParsedDepth1: 1,
    sessions: 1,
    projects: 1,
    totalUserRecords: 25,
    humanPrompts: 1,
    humanPromptRateDepth1: 0.04,
    byModel: [
      {
        model: 'claude-opus-5',
        turns: 1,
        usage: { input: 100, output: 50, cacheCreation: 10, cacheRead: 500 },
        billableEquivalent: 500,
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
      finalPathPrompts: 22,
    },
    lastScanRunId: 10,
    lastScanFinishedAt: '2026-08-04T12:00:00.000Z',
    // Clean store by default (`ateam-2y8`); partial-store cases override it.
    unfinishedScanRuns: 0,
    ...overrides,
  }
}

function verifyFixtureStatsJson(overrides: Partial<CorpusStats> = {}): string {
  return renderStats(verifyFixtureStats(overrides), 'json', { readerVersion: READER_VERSION })
}

describe('corpus stats: a partial store is not reported as authoritative (ateam-2y8)', () => {
  /**
   * Leaves the store in the exact state a crashed scan does: a real scan runs
   * to completion, then a second `beginRun` is opened and never finished —
   * `runScan`'s abort path (app/scan.ts PROPERTY 2, where `prune` and
   * `finishRun` both sit after the loop, so a throw skips both).
   *
   * The FINISHED run comes first deliberately. It is the harder case and the
   * one that motivated `unfinishedScanRuns`: the store then reports a healthy
   * non-null `lastScanRunId` while carrying a crashed run's partial writes,
   * so a guard written against the check-8 fence passes here.
   */
  async function makePartialStore(): Promise<string> {
    const { root } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)

    const store = openStore({ path: dbPath })
    try {
      await runScan(depsFor(store, options), options)
      store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
    } finally {
      store.close()
    }
    return dbPath
  }

  it('exits 3 and leads with the banner, while still printing the numbers', async () => {
    const dbPath = await makePartialStore()
    const streams = captureStreams()
    try {
      const code = await runCorpus(['stats', '--db', dbPath])
      // The whole defect in one assertion: this exited 0 before the fix.
      expect(code).toBe(EXIT_CHECK_FAILED)

      const out = streams.stdout()
      expect(out).toContain('DEGRADED')
      // Positional, not merely present — a banner below 45 lines of confident
      // figures is one the reader meets after already believing them.
      expect(out.indexOf('DEGRADED')).toBeLessThan(out.indexOf('seen (find-equivalent)'))
      // Degraded, not suppressed: the counts are what an operator debugging
      // the crash actually needs.
      expect(out).toContain('seen (find-equivalent)')
    } finally {
      streams.restore()
    }
  })

  it('exits 0 with no banner once no unfinished run remains', async () => {
    // The control. Without it, a `return EXIT_CHECK_FAILED` hardcoded on the
    // stats branch passes the test above, and every clean store would start
    // reporting itself degraded.
    const { root } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const options = baseOpts(root)
    const store = openStore({ path: dbPath })
    try {
      await runScan(depsFor(store, options), options)
    } finally {
      store.close()
    }

    const streams = captureStreams()
    try {
      const code = await runCorpus(['stats', '--db', dbPath])
      expect(code).toBe(EXIT_OK)
      expect(streams.stdout()).not.toContain('DEGRADED')
    } finally {
      streams.restore()
    }
  })

  it('carries the fact into --json, where corpus verify can reach it', async () => {
    // `corpus verify` never opens a store, so this pipe is its only route to
    // "did the scan that produced these numbers finish".
    const dbPath = await makePartialStore()
    const streams = captureStreams()
    try {
      const code = await runCorpus(['stats', '--db', dbPath, '--json'])
      expect(code).toBe(EXIT_CHECK_FAILED)

      const parsed = JSON.parse(streams.stdout()) as Record<string, unknown>
      expect(parsed.unfinishedScanRuns).toBe(1)
      // JSON must stay machine-parseable: the banner is text-only, and a
      // stray prose line prepended to the payload would break every consumer.
      expect(streams.stdout()).not.toContain('DEGRADED')
    } finally {
      streams.restore()
    }
  })

  it('a scan that completes into a previously-crashed store still reports the store degraded', async () => {
    // The `scan` branch carries the same guard as the `stats` branch, and
    // this is why: THIS scan finished, but it ran against a store already
    // holding a crashed run's rows, which a default-depth scan does not
    // necessarily overwrite. Its trailing render is a full stats report and
    // is misleading in exactly the same way.
    const { root } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()

    const crashed = openStore({ path: dbPath })
    try {
      crashed.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
    } finally {
      crashed.close()
    }

    const streams = captureStreams()
    try {
      const code = await runCorpus(['scan', '--db', dbPath, '--source', root])
      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(streams.stdout()).toContain('DEGRADED')
      // The successful scan's own summary line must survive — the run did
      // happen, and the banner describes the STORE, not this invocation.
      expect(streams.stdout()).toContain('scan complete:')
    } finally {
      streams.restore()
    }
  })
})

describe('corpus verify: every check passing exits 0', () => {
  it('a piped snapshot A plus a fenced --snapshot-b (all ten checks pass) exits EXIT_OK and prints a report to stdout', async () => {
    const root = makeTempDir('verify-cli-pass')
    verifyFixtureCorpus(root)
    // double-scan-identity (check 8) needs a SECOND, fenced snapshot to ever
    // read `pass` rather than `indeterminate` — see verify-types.ts's own doc
    // comment on `statsJsonB`. Without `--snapshot-b`, this fixture is only
    // ever a NINE-pass-one-indeterminate run (verified directly against
    // `runVerify` while building this fixture), which belongs to the
    // indeterminate-check scenario below, not this one.
    const snapshotBFile = writeTempFileIn(
      root,
      '../snapshot-b.json',
      verifyFixtureStatsJson({ lastScanRunId: 11 }),
    )
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(verifyFixtureStatsJson()), () =>
        runCorpus(['verify', '--source', root, '--snapshot-b', snapshotBFile]),
      )
      // Absolute anchor before the exit-code assertion: the report the CLI
      // printed actually has zero failures and zero uncomputable checks, so
      // EXIT_OK below is verified against a report that earned it, not
      // merely asserted in isolation.
      expect(streams.stdout()).toContain('Summary: 10 passed, 0 failed, 0 uncomputable')
      expect(code).toBe(EXIT_OK)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 1 (verify-exit.ts / verifyExitCode's pass path): reverting the
  // final `return EXIT_OK` to `return EXIT_CHECK_FAILED` turns this test RED
  // (expected 0, got 3) — confirmed by hand, then restored.
})

describe('corpus verify: a failing check exits 3', () => {
  it('a stats snapshot with a deliberately wrong count exits EXIT_CHECK_FAILED, isolated from any indeterminate check', async () => {
    const root = makeTempDir('verify-cli-fail')
    verifyFixtureCorpus(root)
    // filesSeen disagrees with the independent walk (1) by far more than the
    // ±1% race tolerance check 1a allows — a genuine, deliberate check
    // failure. `--snapshot-b` is supplied (fenced, and carrying the SAME
    // filesSeen override so double-scan-identity's row-count comparison still
    // agrees) specifically so THIS scenario isolates the 'fail' path from
    // 'indeterminate' — without it, double-scan-identity would read
    // indeterminate too (no second snapshot), and this test would pass under
    // MUTATION 2 below for the wrong reason, the same blind spot the
    // integration suite's first draft had before this fix.
    const badStatsJson = verifyFixtureStatsJson({ filesSeen: 50 })
    const snapshotBFile = writeTempFileIn(
      root,
      '../snapshot-b.json',
      verifyFixtureStatsJson({ filesSeen: 50, lastScanRunId: 11 }),
    )
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(badStatsJson), () =>
        runCorpus(['verify', '--source', root, '--snapshot-b', snapshotBFile]),
      )
      // Absolute anchor: exactly one check failed (find-agreement-files) and
      // none is indeterminate — proves this scenario actually isolates the
      // 'fail' path rather than riding along on double-scan-identity's
      // indeterminate verdict the way the pre-fix version of this test did.
      expect(streams.stdout()).toContain('Summary: 9 passed, 1 failed, 0 uncomputable')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 2 (verify-exit.ts's `outcome.status === 'fail'` disjunct):
  // deleting that disjunct (leaving only the indeterminate check) turned this
  // RED (expected 3, got 0) — confirmed by hand, then restored. Distinct
  // mutation from MUTATION 3 below, per the task's "test this separately"
  // instruction. Getting this isolation right took two attempts: the first
  // draft supplied no --snapshot-b, so double-scan-identity's indeterminate
  // verdict alone kept this test green under mutation 2, catching nothing.
})

describe('corpus verify: an indeterminate check exits 3, tested separately from a failing check', () => {
  it('a single snapshot with no --snapshot-b leaves double-scan-identity indeterminate and exits EXIT_CHECK_FAILED', async () => {
    const root = makeTempDir('verify-cli-indeterminate')
    verifyFixtureCorpus(root)
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(verifyFixtureStatsJson()), () =>
        runCorpus(['verify', '--source', root]),
      )
      // Absolute anchor: the report actually contains an indeterminate verdict
      // and no failing one, so this test is exercising the INDETERMINATE path
      // specifically and not silently reusing MUTATION 2's failing-check case.
      expect(streams.stdout()).toContain('UNCOMPUTABLE')
      expect(streams.stdout()).not.toContain('FAIL      ')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 3 (verify-exit.ts's `outcome.status === 'indeterminate'`
  // disjunct): deleting that disjunct (leaving only the fail check) turned
  // this RED (expected 3, got 0) — confirmed by hand, then restored.
})

describe('corpus verify: non-empty invalidity exits 3 even when every check passes', () => {
  it('a scan-trailing-render snapshot (every check independently passes) still exits EXIT_CHECK_FAILED', async () => {
    // Deliberately NOT the "two snapshots share a lastScanRunId" invalidity
    // case: that shape makes check 8 (double-scan-identity) independently
    // return 'fail' too (checkDoubleScanIdentity's own fence), so a report
    // built that way exits 3 via the ALREADY-TESTED 'fail' path (MUTATION 2)
    // regardless of whether invalidity's own short-circuit works at all —
    // exactly the same masking bug this file's MUTATION-2 fix (the failing
    // check test, above) already had to correct once. This scenario instead
    // sets `anomalyMeasured['unexpected-depth']` true via `walkAnomalyCounts`
    // — `computeInvalidity` reads that flag as
    // 'stats-from-scan-trailing-render' (a snapshot from `scan`'s own
    // trailing render rather than a standalone `corpus stats`), and NO check
    // reads `unexpected-depth` at all, so every one of the ten checks reads
    // its ordinary verdict against this otherwise-unmodified fixture,
    // completely independent of invalidity.
    const root = makeTempDir('verify-cli-invalidity')
    verifyFixtureCorpus(root)
    const snapshotA = renderStats(verifyFixtureStats(), 'json', {
      readerVersion: READER_VERSION,
      walkAnomalyCounts: { 'unexpected-depth': 0 },
    })
    const snapshotBFile = writeTempFileIn(
      root,
      '../snapshot-b.json',
      verifyFixtureStatsJson({ lastScanRunId: 11 }),
    )
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(snapshotA), () =>
        runCorpus(['verify', '--source', root, '--snapshot-b', snapshotBFile]),
      )
      // Absolute anchor: the banner fired for the reason this scenario
      // targets, not some other invalidity finding.
      expect(streams.stdout()).toContain('RUN INVALID')
      expect(streams.stdout()).toContain('stats-from-scan-trailing-render')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 4 (verify-exit.ts's `report.invalidity.length > 0` guard):
  // reverting it to `report.invalidity.length > 1` turned this RED (expected
  // 3, got 0 — one invalidity finding no longer trips it) — confirmed by
  // hand, then restored. Getting the isolation right took two attempts: the
  // first draft used two snapshots sharing one lastScanRunId, which also
  // makes double-scan-identity independently 'fail' — that version stayed
  // GREEN under this exact mutation, catching nothing, for the same reason
  // the failing-check test above did on its first draft.
})

describe('corpus verify: a malformed flag exits 2 and never opens a store', () => {
  it('an unknown flag exits EXIT_USAGE without calling openStore', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    const streams = captureStreams()
    try {
      await expect(runCorpus(['verify', '--bogus-flag'])).rejects.toThrow(/usage|bogus/i)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      streams.restore()
    }
  })

  it('main() maps that same malformed flag to EXIT_USAGE end to end', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    const streams = captureStreams()
    try {
      const { main } = await import('../../src/cli/index.ts')
      const code = await main(['corpus', 'verify', '--bogus-flag'])
      expect(code).toBe(EXIT_USAGE)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      streams.restore()
    }
  })

  // MUTATION 5: none applicable — parseVerifyArgs's UsageError-on-unknown-flag
  // behavior is `node:util`'s own `strict: true` enforcement, already pinned
  // by parseScanArgs's/parseStatsArgs's identical tests; the property unique
  // to THIS test is "and never opens a store", covered by requirement 6 below.
})

describe('corpus verify: the branch never calls openStore, enforced directly rather than trusted from a comment', () => {
  it('a real, non-degenerate verify run never calls openStore even once', async () => {
    const root = makeTempDir('verify-cli-no-store')
    verifyFixtureCorpus(root)
    const spy = vi.spyOn(dbModule, 'openStore')
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(verifyFixtureStatsJson()), () =>
        runCorpus(['verify', '--source', root]),
      )
      // Absolute anchor: a real report was produced (nine passes, one
      // indeterminate — this fixture's single-snapshot shape, pinned above),
      // not a degenerate empty run that happened to never reach a store call
      // for an unrelated reason (e.g. throwing before getting anywhere near
      // one).
      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(streams.stdout()).toContain('Summary: 9 passed, 0 failed, 1 uncomputable')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      streams.restore()
    }
  })

  // MUTATION 6: temporarily inserted `openStore({ path: "/tmp/mutation-test.db",
  // logger })` (unused result) at the top of runVerifySubcommand — this test
  // turned RED (spy called once) as expected; the insertion was reverted
  // immediately after confirming RED. This is the test that would catch a
  // future edit "restoring" the store the module comment warns against, independent of
  // the comment being read.
})

describe('corpus verify: both stdin inhabitants', () => {
  it('piped input is read to EOF and produces a real report (the documented pipe shape)', async () => {
    const root = makeTempDir('verify-cli-piped')
    verifyFixtureCorpus(root)
    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(verifyFixtureStatsJson()), () =>
        runCorpus(['verify', '--source', root]),
      )
      // Not EXIT_OK: this single-snapshot fixture leaves double-scan-identity
      // indeterminate by construction (no --snapshot-b here) — the point of
      // THIS test is that the piped bytes were read to completion and turned
      // into a real, fully-populated report, which the exact "9 passed... 1
      // uncomputable" summary proves far more precisely than a bare
      // length-greater-than-zero check would.
      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(streams.stdout()).toContain('Summary: 9 passed, 0 failed, 1 uncomputable')
    } finally {
      streams.restore()
    }
  })

  it('a TTY with no --stats-json exits EXIT_USAGE printing verifyUsage, without reading stdin or opening a store', async () => {
    const root = makeTempDir('verify-cli-tty')
    verifyFixtureCorpus(root)
    const tty = ttyStdin()
    const readSpy = vi.spyOn(tty, 'read')
    const storeSpy = vi.spyOn(dbModule, 'openStore')
    const streams = captureStreams()
    try {
      const code = await withStdin(tty, () => runCorpus(['verify', '--source', root]))
      expect(code).toBe(EXIT_USAGE)
      expect(streams.stderr()).toContain('usage: ateam corpus verify')
      // Absolute, not merely relative: pins that the guard fired BEFORE any
      // attempt to consume the stream, not merely that the process eventually
      // exited 2 for an unrelated reason.
      expect(readSpy).not.toHaveBeenCalled()
      expect(storeSpy).not.toHaveBeenCalled()
    } finally {
      storeSpy.mockRestore()
      streams.restore()
    }
  })

  it('--stats-json on a TTY bypasses the hang guard entirely (the file, not stdin, is read)', async () => {
    const root = makeTempDir('verify-cli-tty-file')
    verifyFixtureCorpus(root)
    const statsFile = writeTempFileIn(root, '../stats-a.json', verifyFixtureStatsJson())
    const tty = ttyStdin()
    const readSpy = vi.spyOn(tty, 'read')
    const streams = captureStreams()
    try {
      const code = await withStdin(tty, () =>
        runCorpus(['verify', '--source', root, '--stats-json', statsFile]),
      )
      // Not EXIT_OK: no --snapshot-b, so double-scan-identity is
      // indeterminate by construction (same fixture shape as the piped tests
      // above). The property THIS test exists to pin is that the run
      // actually happened — proven by the exact summary — rather than
      // hanging or short-circuiting on the TTY guard, which `readSpy` proves
      // directly: nothing here ever called `.read()` on the terminal stream.
      expect(streams.stdout()).toContain('Summary: 9 passed, 0 failed, 1 uncomputable')
      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(readSpy).not.toHaveBeenCalled()
    } finally {
      streams.restore()
    }
  })

  // MUTATION 7 (the TTY guard's `options.statsJsonFile === undefined &&
  // process.stdin.isTTY` condition): dropping the `statsJsonFile === undefined`
  // conjunct (leaving only the isTTY check) turned the THIRD test above RED
  // — expected EXIT_OK, got EXIT_USAGE, since a real TTY with --stats-json
  // supplied would then incorrectly hit the guard. Confirmed by hand, then
  // restored. Dropping the `isTTY` conjunct entirely (leaving only
  // `statsJsonFile === undefined`) turned the FIRST test above RED — a piped
  // run with no --stats-json would incorrectly hit the guard and exit 2
  // instead of running. Both confirmed by hand, then restored.
})

describe('corpus verify: an unreadable --source exits 1 via FatalError', () => {
  it('a --source directory made unreadable throws FatalError(io-failure), the exit 1 the CLI maps it to', async () => {
    // `--stats-json`, not a piped stdin: `readIoFile` and every step up to
    // `runVerifyIndependent`'s first `listDir(root)` call run SYNCHRONOUSLY
    // with no `await` in between (verify.ts / verify-independent.ts contain
    // no `await` at all — confirmed by grep). An `async function` still
    // ALWAYS returns a Promise even when it throws before its first `await`
    // — the throw becomes a rejection, not a synchronous throw to the
    // caller — so what matters for `withUnreadableDir`'s synchronous `body`
    // is only that the THROW ITSELF (which fixes the rejection's value)
    // happens while the chmod is in effect; the promise is captured here and
    // awaited AFTER `withUnreadableDir` returns, once the `.catch` callback
    // below has had a chance to run on a later microtask. Permissions are
    // already restored by the time that `await` resolves, but the value was
    // already determined synchronously above — restoring permissions first
    // does not change what already happened.
    const root = makeTempDir('verify-cli-unreadable-source')
    const statsFile = writeTempFileIn(root, '../stats-a.json', verifyFixtureStatsJson())
    let result: Promise<number> | undefined

    const ran = withUnreadableDir(root, () => {
      result = runCorpus(['verify', '--source', root, '--stats-json', statsFile])
    })
    if (!ran) return // root user / permission-bit-ignoring filesystem — nothing to test.

    await expect(result).rejects.toMatchObject({ name: 'FatalError', code: 'io-failure' })
  })

  it('main() maps that same FatalError to EXIT_FATAL with io-failure on stderr, end to end', async () => {
    const root = makeTempDir('verify-cli-unreadable-source-main')
    const statsFile = writeTempFileIn(root, '../stats-a.json', verifyFixtureStatsJson())
    const streams = captureStreams()
    try {
      const { main } = await import('../../src/cli/index.ts')
      let result: Promise<number> | undefined
      const ran = withUnreadableDir(root, () => {
        // Same reasoning as the test above: the promise is captured here,
        // while the chmod is in effect, and awaited afterward — `main`'s own
        // try/catch (cli/index.ts) turns the FatalError into EXIT_FATAL
        // during that same synchronous prefix, so the eventual resolution is
        // already fixed by the time this callback returns.
        result = main(['corpus', 'verify', '--source', root, '--stats-json', statsFile])
      })
      if (!ran) return
      await expect(result).resolves.toBe(EXIT_FATAL)
      expect(streams.stderr()).toContain('io-failure')
    } finally {
      streams.restore()
    }
  })
})

describe('corpus verify: error identity survives the I/O translation', () => {
  // Both tests below pin the SAME rule from two directions: the verify
  // branch's `catch` may only re-diagnose a genuine Node I/O error. It found
  // its way into the code as a bare `catch (error)`, which relabelled
  // EVERYTHING as `io-failure` — including a `FatalError` raised underneath,
  // in direct contradiction of `errors.ts`'s "no other module catches it;
  // catching a FatalError to continue is always wrong".
  //
  // The failure this prevents lands at the worst possible moment. The first
  // 1.2GB scan is the run this whole harness exists for, and a real bug in
  // verify's own arithmetic — on a record shape no fixture carries — would
  // have printed `io-failure: corpus root is not a readable directory:
  // ~/.claude/projects`. The author checks permissions on a directory that is
  // perfectly readable, finds nothing, and the actual defect stays hidden
  // behind a diagnosis pointing the wrong way.

  it('a FatalError raised under runVerify keeps its own code, never relabelled io-failure', async () => {
    const root = makeTempDir('verify-cli-fatal-passthrough')
    const statsFile = writeTempFileIn(root, '../stats-a.json', verifyFixtureStatsJson())

    // `listDir` is the first thing `runVerifyIndependent` calls, and it is
    // injected, so throwing from it stands in for any FatalError raised
    // anywhere beneath `runVerify`.
    const verifyModule = await import('../../src/app/verify.ts')
    const spy = vi.spyOn(verifyModule, 'runVerify').mockImplementation(() => {
      throw new FatalError('invariant-violation', 'a bug in verify itself, not the filesystem')
    })
    try {
      await expect(
        runCorpus(['verify', '--source', root, '--stats-json', statsFile]),
      ).rejects.toMatchObject({
        name: 'FatalError',
        // The assertion that bites: the ORIGINAL code, not 'io-failure'.
        code: 'invariant-violation',
        message: 'a bug in verify itself, not the filesystem',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('a TypeError under runVerify propagates as itself, so Node prints a stack', async () => {
    // `cli/index.ts` deliberately rethrows what it does not recognise so a
    // programming error produces a stack trace. Laundering one into a
    // diagnosed FatalError destroys the only artifact that would locate it.
    const root = makeTempDir('verify-cli-typeerror-passthrough')
    const statsFile = writeTempFileIn(root, '../stats-a.json', verifyFixtureStatsJson())

    const verifyModule = await import('../../src/app/verify.ts')
    const spy = vi.spyOn(verifyModule, 'runVerify').mockImplementation(() => {
      throw new TypeError('cannot read properties of undefined')
    })
    try {
      const rejection = await runCorpus([
        'verify',
        '--source',
        root,
        '--stats-json',
        statsFile,
      ]).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(rejection).toBeInstanceOf(TypeError)
      // Absolutely, not just "not a FatalError": a FatalError would also
      // fail `toBeInstanceOf(TypeError)`, but only this pins the identity.
      expect((rejection as Error).message).toBe('cannot read properties of undefined')
    } finally {
      spy.mockRestore()
    }
  })

  it('a stdin read error exits 1 with io-failure, not an uncaught rejection', async () => {
    // `readStdin` uses `for await`, which REJECTS on a stream `error` event.
    // Nothing caught it: `main` recognises only UsageError and FatalError and
    // rethrows the rest, so this surfaced as an unhandled top-level rejection
    // — a bare exit 1 with a stack trace, indistinguishable to a caller from
    // a real FatalError and impossible for a CI script to branch on.
    //
    // Not exotic: this is the DOCUMENTED invocation. In
    // `corpus stats --json | corpus verify`, anything that kills the upstream
    // process mid-write (a SQLite lock, an OOM on the 1.2GB corpus, a Ctrl-C)
    // arrives here as EPIPE.
    const root = makeTempDir('verify-cli-stdin-error')
    const failing = new PassThrough() as unknown as NodeJS.ReadStream
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')
    Object.defineProperty(process, 'stdin', { value: failing, configurable: true })
    try {
      const promise = runCorpus(['verify', '--source', root])
      // Emitted after the read is underway, so `for await` is what rejects.
      setImmediate(() => {
        failing.destroy(Object.assign(new Error('EPIPE simulated'), { code: 'EPIPE' }))
      })
      await expect(promise).rejects.toMatchObject({
        name: 'FatalError',
        code: 'io-failure',
        message: 'failed reading the stats snapshot from stdin',
      })
    } finally {
      if (original !== undefined) Object.defineProperty(process, 'stdin', original)
    }
  })
})

// -----------------------------------------------------------------------------
// corpus verify: check 7's two denominators, proved through real scans (S5)
// -----------------------------------------------------------------------------

/**
 * `verify.ts`'s `checkSchemaRejectionRate` picks its denominator from
 * `parsedNested = stats.filesParsed - stats.filesParsedDepth1`: zero routes to
 * `independent.depth1JsonParsedLines`, non-zero to `independent.jsonParsedLines`
 * (see that function's own doc comment for the full argument). Everything
 * below drives that branch through `runCorpus(['verify', ...])` against a
 * store built by a REAL `runScan`, never a hand-built `CorpusStats` literal —
 * so a wrong assumption about how `parseSubagents`, `markFileParsed`'s sticky
 * column, and `filesParsedDepth1`'s SQL actually compose would surface here
 * even though every one of those pieces already has unit coverage in
 * isolation.
 *
 * A deliberately malformed line (a `user` record with an invalid
 * `message.role`) forces a real `schema-mismatch` anomaly, so the numerator is
 * non-zero. That is not incidental: with a zero numerator, `0/depth1JsonParsedLines`
 * and `0/jsonParsedLines` are BOTH `0`, and the rendered rate cannot
 * distinguish which denominator actually ran — a test asserting only "PASS"
 * against a zero-numerator fixture would pass under MUTATION 8 below just as
 * readily as it would with the ternary intact. Forcing the numerator to 1
 * makes the two branches' rates literally different numbers
 * (`checkSchemaRejectionRate`'s FAIL diagnosis prints `numerator/denominator`
 * verbatim), so the denominator actually used is legible in the assertion,
 * not inferred from a verdict both branches would share.
 */
function fullScanOpts(root: string): ScanOptions {
  return baseOpts(root, { parseSubagents: true })
}

/** A well-formed depth-1 `user` line — passes the Zod schema cleanly. */
function validUserLine(sessionId: string, uuid: string): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid: null,
    sessionId,
    timestamp: '2026-08-01T00:00:00.000Z',
    promptSource: 'typed',
    origin: { kind: 'human' },
    message: { role: 'user', content: 'hello' },
  })
}

/** A `user` line with an invalid `message.role` — fails the Zod schema, counted as `schema-mismatch`, field `message.role`. */
function malformedUserLine(sessionId: string, uuid: string): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid: null,
    sessionId,
    timestamp: '2026-08-01T00:00:00.000Z',
    message: { role: 'not-a-real-role', content: 'hello' },
  })
}

describe('corpus verify: check 7 denominator selection over real scans', () => {
  it('a default scan (parsedNested = 0) rates against depth1JsonParsedLines, not jsonParsedLines', async () => {
    const root = makeTempDir('check7-default')
    writeTempFileIn(
      root,
      'proj/session.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a001')}\n${malformedUserLine('sess-a', '00000000-0000-4000-8000-00000000a002')}\n`,
    )
    // Present on disk, but a DEFAULT scan (parseSubagents: false) never
    // parses it — so filesParsed/filesParsedDepth1 (and parsedNested) are
    // unaffected by this file. verify's OWN independent walk parses every
    // depth regardless of --full (verify-independent.ts's module doc), so
    // these two extra lines land in independent.jsonParsedLines but NOT in
    // independent.depth1JsonParsedLines. Without this file, jsonParsedLines
    // and depth1JsonParsedLines would both equal 2 in this fixture, and the
    // rendered rate could not distinguish which one check 7 actually used —
    // exactly the blind spot the first draft of this test had (see MUTATION
    // 8's note below).
    writeTempFileIn(
      root,
      'proj/session/subagents/agent-outer.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a003')}\n${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a004')}\n`,
    )
    const dbPath = makeTempDbPath()
    const store = openStore({ path: dbPath })
    let statsJson: string
    try {
      const options = baseOpts(root, { parseSubagents: false })
      await runScan(depsFor(store, options), options)
      const stats = store.query.corpusStats()
      // Absolute anchor on the branch condition itself, not just the
      // eventual rate: this store's parsedNested is exactly 0 (the depth-3
      // file was seen but never parsed), so this test is really exercising
      // the `parsedNested === 0` arm, not merely landing there by accident.
      expect(stats.filesParsed).toBe(1)
      expect(stats.filesParsed - stats.filesParsedDepth1).toBe(0)
      expect(stats.anomalyCounts['schema-mismatch']).toBe(1)
      statsJson = renderStats(stats, 'json', { readerVersion: READER_VERSION })
    } finally {
      store.close()
    }

    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', root]),
      )
      // 1/2: the numerator (1 schema-mismatch) over depth1JsonParsedLines
      // (2 — both lines sit in the one depth-1 file). NOT 1/4, which is what
      // this same fixture would render if jsonParsedLines (4 — the depth-1
      // pair plus the unparsed depth-3 pair verify's own walk still reads)
      // were picked instead — the two denominators genuinely differ here, so
      // this assertion actually pins which one ran.
      expect(streams.stdout()).toContain(
        'diagnosis: schema-rejection rate 50.0000% (1/2) is not < 0.1%',
      )
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  it('a --full scan (parsedNested > 0) rates against jsonParsedLines: the same 1 schema-mismatch over all 4 parsed lines, not abstaining', async () => {
    const root = makeTempDir('check7-full')
    writeTempFileIn(
      root,
      'proj/session.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a001')}\n${malformedUserLine('sess-a', '00000000-0000-4000-8000-00000000a002')}\n`,
    )
    // A depth-3 subagent transcript with two more well-formed lines — present
    // only so jsonParsedLines (4) differs from depth1JsonParsedLines (2).
    writeTempFileIn(
      root,
      'proj/session/subagents/agent-outer.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a003')}\n${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a004')}\n`,
    )
    const dbPath = makeTempDbPath()
    const store = openStore({ path: dbPath })
    let statsJson: string
    try {
      const options = fullScanOpts(root)
      await runScan(depsFor(store, options), options)
      const stats = store.query.corpusStats()
      // Absolute anchor: --full actually parsed something below depth 1 on
      // THIS store, so parsedNested > 0 here is a fact about this run, not an
      // assumption carried over from the task brief.
      expect(stats.filesParsed - stats.filesParsedDepth1).toBeGreaterThan(0)
      expect(stats.anomalyCounts['schema-mismatch']).toBe(1)
      statsJson = renderStats(stats, 'json', { readerVersion: READER_VERSION })
    } finally {
      store.close()
    }

    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', root]),
      )
      // The OLD guard (`stats.filesParsed > depth1FileCount`) would have
      // reported UNCOMPUTABLE here forever after this exact scan shape —
      // that is ateam-cim.32/.36, and spec:266 mandates --full for M0's
      // report, so this was the COMMON case, not a corner one. The replaced
      // guard COMPUTES instead: 1/4, the same numerator over the all-depth
      // denominator (2 depth-1 lines + 2 depth-3 lines), never 1/2 — proving
      // the branch actually switched denominators rather than reusing the
      // depth-1-scoped one.
      expect(streams.stdout()).toContain(
        'diagnosis: schema-rejection rate 25.0000% (1/4) is not < 0.1%',
      )
      expect(streams.stdout()).not.toContain('UNCOMPUTABLE  Schema-rejection rate')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 8 (verify.ts's checkSchemaRejectionRate denominator ternary):
  // flipping `parsedNested === 0 ? depth1JsonParsedLines : jsonParsedLines` to
  // its opposite turned the FIRST test above RED (rate printed `1/4`, not
  // `1/2`) and the SECOND test above RED too (rate printed `1/2`, not `1/4`).
  // Confirmed by hand, then restored via `git stash` (not `git checkout`,
  // which would have discarded this file's other unstaged edits).
})

/**
 * THE REGRESSION THAT MATTERS MOST (task brief). `files.parsed` is sticky —
 * never reset (`store/db.ts`'s `markFileParsed` doc comment, db.ts:205-219) —
 * so a `--full` scan followed by a DEFAULT rescan into the SAME store leaves
 * `filesParsed` unchanged (still counting the depth-3 file parsed by the
 * FIRST scan) while `filesParsedDepth1` also stays put. The OLD guard
 * (`stats.filesParsed > depth1FileCount`, comparing a LIFETIME store count
 * against a CURRENT-DISK walk) latched permanently the moment the --full scan
 * ran and never released, even once every subsequent scan was a plain default
 * scan — check 7 would abstain FOREVER on that store. spec:266 mandates
 * --full for M0's report, so a --full scan followed by ordinary default
 * rescans (someone re-running `corpus scan` day to day after the initial
 * --full baseline) is exactly the routine case, not a corner one.
 */
describe('corpus verify: check 7 survives a --full scan then a default rescan into the same store', () => {
  it('parsedNested stays > 0 after the default rescan, so check 7 still computes rather than abstaining', async () => {
    const root = makeTempDir('check7-regression')
    writeTempFileIn(
      root,
      'proj/session.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a001')}\n${malformedUserLine('sess-a', '00000000-0000-4000-8000-00000000a002')}\n`,
    )
    writeTempFileIn(
      root,
      'proj/session/subagents/agent-outer.jsonl',
      `${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a003')}\n${validUserLine('sess-a', '00000000-0000-4000-8000-00000000a004')}\n`,
    )
    const dbPath = makeTempDbPath()

    const store1 = openStore({ path: dbPath })
    try {
      const fullOptions = fullScanOpts(root)
      await runScan(depsFor(store1, fullOptions), fullOptions)
    } finally {
      store1.close()
    }

    const store2 = openStore({ path: dbPath })
    let statsJson: string
    try {
      const defaultOptions = baseOpts(root, { parseSubagents: false })
      await runScan(depsFor(store2, defaultOptions), defaultOptions)
      const stats = store2.query.corpusStats()
      // Absolute anchor, the sticky-column claim itself: filesParsed is still
      // 2 (the --full scan's count survives the default rescan below it),
      // filesParsedDepth1 is still 1, so parsedNested is still > 0 — proving
      // the STICKINESS this scenario exists to exercise, not merely
      // asserting the eventual check-7 outcome and hoping the mechanism
      // behind it was this one.
      expect(stats.filesParsed).toBe(2)
      expect(stats.filesParsedDepth1).toBe(1)
      expect(stats.filesParsed - stats.filesParsedDepth1).toBeGreaterThan(0)
      expect(stats.anomalyCounts['schema-mismatch']).toBe(1)
      statsJson = renderStats(stats, 'json', { readerVersion: READER_VERSION })
    } finally {
      store2.close()
    }

    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', root]),
      )
      // The property under test: NOT indeterminate/uncomputable, and rated
      // against the ALL-DEPTH denominator (1/4) carried over from the --full
      // scan, unaffected by the intervening default rescan. The old guard
      // would have abstained here forever.
      expect(streams.stdout()).toContain(
        'diagnosis: schema-rejection rate 25.0000% (1/4) is not < 0.1%',
      )
      expect(streams.stdout()).not.toContain('UNCOMPUTABLE  Schema-rejection rate')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 9 (verify.ts's checkSchemaRejectionRate): reverting to the OLD
  // guard shape (`ctx.stats.filesParsed > ctx.depth1FileCount ?
  // ctx.independent.jsonParsedLines : ctx.independent.depth1JsonParsedLines`,
  // with an early `return indeterminate(...)` substituted for the old
  // abstention path) turned this test RED — schema-rejection-rate printed
  // UNCOMPUTABLE instead of the 1/4 diagnosis, since depth1FileCount (1,
  // verify's own shallow walk over this root) sits below filesParsed (2) on a
  // store shape that never changes across the default rescan, latching the
  // abstention forever exactly as the task brief describes. Confirmed by
  // hand, then restored via `git stash` (not `git checkout`, which would have
  // discarded this file's other unstaged edits).
})

// -----------------------------------------------------------------------------
// corpus verify: the hoisted cross-check runs above the branch (S5)
// -----------------------------------------------------------------------------

/**
 * `checkSchemaRejectionRate`'s cross-check (`stats.filesParsedDepth1` vs
 * verify's own `countDepth1Files` walk over `--source`) runs UNCONDITIONALLY,
 * before `parsedNested` is even computed — see that function's own doc
 * comment on why scoping it to the `parsedNested === 0` arm would let exactly
 * the corruption it exists to catch escape by construction. A `--source`
 * change into the same store is the concrete mechanism: `upsertFile` rewrites
 * `files.depth` on every scan while `parsed` stays sticky (store/db.ts), so
 * re-inventorying the SAME absolute file paths under a DIFFERENT root moves
 * rows out of the depth-1 slice with no `--full` scan anywhere in the
 * history.
 *
 * The tree below is hand-built rather than reusing `NESTED_ROOT`, because the
 * mechanism needs one absolute file path visited under two different roots —
 * `container/sub/proj/session.jsonl` is depth 1 under `container/sub` and
 * depth 2 under `container` itself (its parent), with nothing else under
 * `container` to make `filesSeen` noisy or non-deterministic. Probed by hand
 * before writing this test (temporary scratch script, discarded): scanning
 * `container` with `--full` after `container/sub` leaves
 * `stats.filesParsedDepth1 = 0` while the file still physically sits where
 * `container/sub`'s own depth-1 walk would still count it — which is exactly
 * the disagreement this test drives `verify --source` into by pointing it at
 * the STALE root.
 */
function verifyCrossCheckTree(): { readonly container: string; readonly rootA: string } {
  const container = makeTempDir('verify-cross-check')
  writeTempFileIn(
    container,
    'sub/proj/session.jsonl',
    `${JSON.stringify({
      type: 'user',
      uuid: '00000000-0000-4000-8000-00000000a001',
      parentUuid: null,
      sessionId: 'sess-a',
      timestamp: '2026-08-01T00:00:00.000Z',
      promptSource: 'typed',
      origin: { kind: 'human' },
      message: { role: 'user', content: 'hello' },
    })}\n`,
  )
  return { container, rootA: `${container}/sub` }
}

describe('corpus verify: a --source change moves a store across the parsedNested arm and check 7 goes indeterminate', () => {
  it('scanning rootA then a different root (its parent) into the same store, then verifying against the STALE --source, reports indeterminate naming --source', async () => {
    const { container, rootA } = verifyCrossCheckTree()
    const dbPath = makeTempDbPath()

    const store1 = openStore({ path: dbPath })
    try {
      const options = baseOpts(rootA, { parseSubagents: false })
      await runScan(depsFor(store1, options), options)
    } finally {
      store1.close()
    }

    const store2 = openStore({ path: dbPath })
    let statsJson: string
    try {
      // A DIFFERENT root (the parent of rootA) into the SAME store, --full so
      // the now-depth-2 file is parsed regardless of depth gating.
      const options = fullScanOpts(container)
      await runScan(depsFor(store2, options), options)
      const stats = store2.query.corpusStats()
      // Absolute anchor: the SAME store now reports zero depth-1 parsed
      // files — the file that WAS depth 1 under rootA is depth 2 under
      // container, and upsertFile rewrote its depth in place (same absolute
      // path, same files.path row).
      expect(stats.filesParsedDepth1).toBe(0)
      statsJson = renderStats(stats, 'json', { readerVersion: READER_VERSION })
    } finally {
      store2.close()
    }

    const streams = captureStreams()
    try {
      // --source is rootA, deliberately STALE relative to the store's most
      // recent scan (container) — the operator-error shape this cross-check
      // exists to catch. Verify's own walk over rootA still finds the file
      // sitting at depth 1 there (nothing on disk under rootA changed), so
      // depth1FileCount (1) disagrees with stats.filesParsedDepth1 (0).
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', rootA]),
      )
      expect(streams.stdout()).toContain('[MIXED]       UNCOMPUTABLE  Schema-rejection rate')
      expect(streams.stdout()).toContain(
        "reason: production's depth-1 parsed-file count (0) and verify's independent depth-1 file count (1) disagree",
      )
      expect(streams.stdout()).toContain('a different --source between scans (ateam-cim.27)')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 10 (verify.ts's checkSchemaRejectionRate cross-check guard):
  // commenting out the `if (depth1Diff > depth1Reference * 0.01) { return
  // indeterminate(...) }` block entirely (falling through to the parsedNested
  // branch unconditionally) turned this test RED — the report printed a PASS
  // for schema-rejection rate instead of UNCOMPUTABLE, since with the cross-
  // check gone, parsedNested (filesParsed=1 - filesParsedDepth1=0 = 1, > 0)
  // would have picked independent.jsonParsedLines and computed a rate anyway,
  // silently trusting production's filesParsedDepth1 over verify's own walk —
  // precisely the "reduction in this harness's independence" the check's doc
  // comment warns against. Confirmed by hand, then restored via `git stash`.
})

// -----------------------------------------------------------------------------
// corpus verify: empty corpus (S5)
// -----------------------------------------------------------------------------

/**
 * `computeInvalidity` (verify.ts) keys `'empty-corpus'` off
 * `independent.filesSeen === 0` — verify's OWN walk finding nothing under
 * `--source`, never `stats.filesSeen` (a snapshot merely CLAIMING zero against
 * a real corpus is check 1a's job to fail, not this run-level finding's). An
 * empty, readable directory is what makes that condition true here.
 */
describe('corpus verify: an empty corpus under --source invalidates the run', () => {
  it('invalidity is exactly [empty-corpus], the per-check table is suppressed in text, JSON summary is null, and exit is EXIT_CHECK_FAILED', async () => {
    const emptyRoot = makeTempDir('verify-empty-corpus')
    const dbPath = makeTempDbPath()
    const store = openStore({ path: dbPath })
    let statsJson: string
    try {
      // No scan at all: an untouched store's corpusStats() is the honest
      // "zero of everything" snapshot a real `corpus stats --json` on a fresh
      // database would emit.
      const stats = store.query.corpusStats()
      expect(stats.filesSeen).toBe(0)
      statsJson = renderStats(stats, 'json', { readerVersion: READER_VERSION })
    } finally {
      store.close()
    }

    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', emptyRoot, '--json']),
      )
      const parsed = JSON.parse(streams.stdout()) as {
        invalidity: readonly { reason: string }[]
        summary: unknown
        checks: Record<string, unknown>
      }
      expect(parsed.invalidity).toHaveLength(1)
      expect(parsed.invalidity[0]?.reason).toBe('empty-corpus')
      expect(parsed.summary).toBeNull()
      // JSON never suppresses `checks`, unlike text — requirement stated
      // explicitly in verify-render.ts's module doc comment ("JSON does not
      // suppress, ever"). Asserted here so this test's "summary: null" claim
      // is not mistaken for "checks is null too."
      expect(Object.keys(parsed.checks)).toHaveLength(10)
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }

    // Same run, text format: the per-check table is suppressed entirely (only
    // the invalidity banner prints) — verify-render.ts's requirement-2 ruling.
    // A fresh CLI invocation, not a re-render of the same report object, so
    // this exercises runCorpus's --json branch selection too, not just
    // renderVerify in isolation.
    const textStreams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', emptyRoot]),
      )
      expect(textStreams.stdout()).toContain('RUN INVALID')
      expect(textStreams.stdout()).toContain('empty-corpus')
      expect(textStreams.stdout()).not.toContain('PASS')
      expect(textStreams.stdout()).not.toContain('Summary:')
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      textStreams.restore()
    }
  })

  // MUTATION 11 (verify.ts's computeInvalidity, the `independent.filesSeen ===
  // 0` guard): changing it to `independent.filesSeen === 0 && false` (so the
  // clause never fires) turned this test RED on all four assertions that
  // depend on invalidity being non-empty (invalidity length, reason, summary
  // being null, and the text banner) — the JSON summary populated as a real
  // object instead of null, and the text render fell through to the ordinary
  // per-check table. Confirmed by hand, then restored via `git stash`.
})

// -----------------------------------------------------------------------------
// corpus verify: snapshot B from a scan's trailing render (S5)
// -----------------------------------------------------------------------------

/**
 * TASK BRIEF'S OWN INSTRUCTION: check whether a JSON snapshot B can be
 * produced from `corpus scan`'s own trailing output before writing a test
 * that claims it. It cannot, and the reason is visible directly in
 * `src/cli/corpus.ts`'s `scan` branch: its trailing render always calls
 * `renderStats(..., 'text', { ... })` (corpus.ts, the scan branch) — there is
 * no `--json` flag on `SCAN_FLAG_SCHEMA` (`app/args.ts`) for a human to
 * request one, and the CLI never offers the choice. So "a snapshot B built
 * from `corpus scan`'s trailing render, fed to `--snapshot-b`" is not
 * reachable through the CLI at all, and this file does not claim otherwise.
 *
 * What IS reachable, and what this test actually proves: `computeInvalidity`
 * reads `stats.anomalyMeasured['unexpected-depth']` (a field on the ADMITTED
 * JSON payload, not on how it was rendered) to decide
 * `'stats-from-scan-trailing-render'`. `renderStats`'s own `anomalyMeasured`
 * construction (`stats.ts`) sets that flag from whether `meta.walkAnomalyCounts`
 * was supplied to the render call — true only when a live `ScanSummary` was
 * available to merge, which happens in exactly one place in this codebase:
 * the `scan` branch's trailing call (`corpus.ts`, passing
 * `result.summary.anomalyCounts`). This test drives that exact call — a real
 * `runScan`, its real `result.summary.anomalyCounts` fed to `renderStats`, in
 * the same shape `corpus.ts`'s `scan` branch uses — and confirms the resulting
 * JSON, when piped into `corpus verify`, produces exactly the invalidity
 * finding `computeInvalidity` names for it. This test does NOT prove the
 * snapshot came from the CLI's own trailing text output; it proves the field
 * that `computeInvalidity` actually reads is set by the identical call shape
 * that output is built from. `corpus-cli.test.ts`'s existing "cim.10
 * walk-anomaly merge" test above already pins the JSON-shape half of this
 * (`anomalyMeasured['unexpected-depth'] === true`); this test carries that one
 * step further, through `corpus verify`'s invalidity computation.
 */
describe('corpus verify: a snapshot carrying anomalyMeasured[unexpected-depth]=true invalidates the run as stats-from-scan-trailing-render', () => {
  it('a stats JSON built the same way corpus scan builds its trailing render populates invalidity, even though every check still runs its ordinary verdict', async () => {
    // A `.jsonl` directly in the project directory (no session file) is not
    // depth {1,3,5} — walkCorpus reports `unexpected-depth` for exactly this
    // shape, same fixture idiom as the existing cim.10 test above.
    const root = makeTempDir('verify-scan-trailing-render')
    verifyFixtureCorpus(root)
    writeTempFileIn(root, 'x.jsonl', '{"type":"x-fixture-note","note":"depth probe"}\n')
    const dbPath = makeTempDbPath()

    const store = openStore({ path: dbPath })
    let statsJson: string
    try {
      const options = baseOpts(root, { parseSubagents: true })
      const result = await runScan(depsFor(store, options), options)
      // Absolute anchor: this run actually observed unexpected-depth, so the
      // merge below is exercising a real, non-degenerate walk summary.
      expect(result.summary.anomalyCounts['unexpected-depth']).toBe(1)
      // The EXACT call shape corpus.ts's scan branch uses for its trailing
      // render, reproduced here in JSON rather than text so the payload can
      // be piped into verify.
      statsJson = renderStats(store.query.corpusStats(), 'json', {
        readerVersion: READER_VERSION,
        walkAnomalyCounts: result.summary.anomalyCounts,
      })
    } finally {
      store.close()
    }

    const parsedSnapshot = JSON.parse(statsJson) as { anomalyMeasured: Record<string, boolean> }
    expect(parsedSnapshot.anomalyMeasured['unexpected-depth']).toBe(true)

    const streams = captureStreams()
    try {
      const code = await withStdin(pipedStdin(statsJson), () =>
        runCorpus(['verify', '--source', root, '--json']),
      )
      const parsed = JSON.parse(streams.stdout()) as {
        invalidity: readonly { reason: string; detail: string }[]
        summary: unknown
      }
      expect(parsed.invalidity).toHaveLength(1)
      expect(parsed.invalidity[0]?.reason).toBe('stats-from-scan-trailing-render')
      expect(parsed.invalidity[0]?.detail).toContain('snapshot A')
      expect(parsed.summary).toBeNull()
      expect(code).toBe(EXIT_CHECK_FAILED)
    } finally {
      streams.restore()
    }
  })

  // MUTATION 12 (verify.ts's computeInvalidity, the `stats.anomalyMeasured['unexpected-depth']`
  // clause for snapshot A): deleting that `if` block turned this test RED —
  // `invalidity` came back empty and `summary` populated as a real object
  // instead of null, even though the snapshot's own
  // `anomalyMeasured['unexpected-depth']` was still `true` (confirmed
  // unaffected by the mutation, since that flag is set by stats.ts, a
  // different module). Confirmed by hand, then restored via `git stash`.
})

// -----------------------------------------------------------------------------
// label sample: the depth1Only bound under --full, through the real CLI (S5)
// -----------------------------------------------------------------------------

/**
 * `tests/integration/label-cli.test.ts` already proves this exact property
 * against a hand-built `buildTripwireTree()` store, driving `runLabel`
 * directly over a store built by `runScan` called in-process. This test's job
 * is narrower and specific to this file's remit: proving the SAME bound holds
 * when the SCAN half also goes through the real `corpus scan --full` CLI
 * entry point (`runCorpus(['scan', ...])`), not `runScan` called directly —
 * so the composition of `parseScanArgs`'s `--full` flag all the way through
 * to `store.ingest` is what is under test here, layered on top of
 * `label-cli.test.ts`'s already-covered sampler-side mechanism.
 *
 * THE FIRST DRAFT OF THIS TEST WAS VACUOUS, caught by hand-mutating
 * `SAMPLE_PROMPT_FILTER.depth1Only` to `false` and finding it stayed GREEN. It
 * reused `fixtures/corpus/nested-depths/`'s frozen bytes directly, and that
 * fixture gives all three files (depths 1/3/5) the SAME `sessionId` — exactly
 * the trap `label-cli.test.ts`'s own `buildTripwireTree` doc comment names:
 * `loadSession`'s delete-then-reinsert is keyed on `session_id`
 * (`db.ts`, `deleteSession.run(bundle.sessionId)`), so only the LAST-settled
 * bundle's prompts survive in `prompts` regardless of what `depth1Only` does.
 * The tripwire string was absent from the sample because it had already been
 * deleted from the store by an unrelated collision, not because depth gating
 * excluded it — the assertion passed for the wrong reason. The tree below
 * gives each depth its own session id, the same fix `buildTripwireTree` makes
 * for the same reason (see that function's doc comment for the full
 * argument), so this is a real test of the mechanism it claims to cover.
 */
describe('corpus verify / label interplay: label sample under a --full corpus-CLI scan stays depth-bounded', () => {
  it('a sample drawn after `corpus scan --full` (real CLI) never contains the depth-3 tripwire prompt', async () => {
    const root = makeTempDir('cli-full-scan-label-sample')
    const tripwireLine = (
      sessionId: string,
      uuid: string,
      content: string,
      isSidechain: boolean,
    ): string =>
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid: null,
        sessionId,
        isSidechain,
        timestamp: '2026-08-01T00:00:00.000Z',
        cwd: '/home/fixture/proj',
        promptSource: 'typed',
        origin: { kind: 'human' },
        message: { role: 'user', content },
      })
    writeTempFileIn(
      root,
      'proj/s-depth1.jsonl',
      `${tripwireLine('s-depth1', '00000000-0000-4000-8000-000000002001', 'a real depth-1 human prompt', false)}\n`,
    )
    writeTempFileIn(
      root,
      'proj/s-depth1/subagents/agent-outer.jsonl',
      `${tripwireLine('s-depth3', '00000000-0000-4000-8000-000000002002', 'TRIPWIRE-SUBAGENT-PROMPT', true)}\n`,
    )
    const dbPath = makeTempDbPath()

    const streams = captureStreams()
    try {
      const code = await runCorpus(['scan', '--source', root, '--full', '--db', dbPath])
      expect(code).toBe(EXIT_OK)
      // Absolute anchor: the depth-3 tripwire file was actually parsed by
      // this run (--full), so the sampler had a real chance to leak it —
      // proving absence below is depth-gating, not an empty population or
      // (per this test's own doc comment) a session-id collision quietly
      // deleting the record before the sampler ever saw it.
      expect(streams.stdout()).toContain('2 parsed')
    } finally {
      streams.restore()
    }

    const { runLabel } = await import('../../src/cli/label.ts')
    const outPath = join(makeTempDir('cli-full-scan-label-out'), 'sample.json')
    const stdout = captureStreams()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '1000',
        '--seed',
        '7',
        '--out',
        outPath,
      ])
      expect(code).toBe(EXIT_OK)
      const written = readFileBytes(outPath).toString('utf8')
      expect(written).not.toContain('TRIPWIRE-SUBAGENT-PROMPT')
      const parsedSample = JSON.parse(written) as { items: readonly { text: string }[] }
      expect(parsedSample.items.some((item) => item.text === 'a real depth-1 human prompt')).toBe(
        true,
      )
    } finally {
      stdout.restore()
    }
  })

  // MUTATION 13 (src/label/sample.ts's SAMPLE_PROMPT_FILTER.depth1Only):
  // flipping `true` to `false` turned this test RED — the written sample
  // contained TRIPWIRE-SUBAGENT-PROMPT. Confirmed by hand, then restored via
  // `git stash` (not `git checkout`, which would have discarded this file's
  // other unstaged edits). This is a NEW mutation, not a restatement of
  // label-cli.test.ts's own tripwire mutation: that test never drives
  // `corpus scan`'s CLI entry point, so this is the only place the
  // --full-through-parseScanArgs-through-store.ingest composition is checked
  // against the depth1Only bound together, in one run.
})

/** Pins the given paths at their CURRENT byte length, the way the evidence script does. */
function pinAt(_root: string, paths: readonly string[]): Map<string, number> {
  return new Map(paths.map((path) => [path, statFile(path).sizeBytes]))
}

describe('corpus CLI wiring: --manifest pins the parsed set (ateam-i60)', () => {
  /**
   * The point of the manifest: two scans read the SAME input even though the
   * corpus grew between them. This is criterion 3b's actual claim — "corpus
   * scan run twice produces identical row counts" is a determinism property of
   * the scanner over a fixed input, and on a machine in use the corpus is not
   * fixed. Evidence run #2 (2026-08-06) failed 3b for exactly this reason with
   * no defect present.
   */
  it('gives identical row counts across two scans even when a new file appears between them', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()

    // Pin what exists now. Absolute paths, matching what walkCorpus yields.
    const pinned = pinAt(
      root,
      names.map((name) => join(root, 'proj', name)),
    )
    const options = baseOpts(root, { manifest: pinned })

    const store1 = openStore({ path: dbPath })
    let first
    try {
      await runScan(depsFor(store1, options), options)
      first = store1.query.corpusStats()
    } finally {
      store1.close()
    }

    // The corpus grows — a live session writing a new transcript, which is
    // what actually happened during evidence run #2.
    writeTempFileIn(root, 'proj/newly-arrived.jsonl', readFixture('corpus', names[0]!))

    const store2 = openStore({ path: dbPath })
    let second
    try {
      await runScan(depsFor(store2, options), options)
      second = store2.query.corpusStats()
    } finally {
      store2.close()
    }

    // filesSeen MOVES — the new file is inventoried, because criterion 1
    // compares that against an independent `find` which sees everything. The
    // manifest gates PARSING, not discovery, and conflating the two would
    // break criterion 1 to fix criterion 3b.
    expect(second.filesSeen).toBe(first.filesSeen + 1)

    // Everything derived from PARSED content holds still. This is the property
    // the whole feature exists for.
    expect(second.filesParsed).toBe(first.filesParsed)
    expect(second.totalUserRecords).toBe(first.totalUserRecords)
    expect(second.humanPrompts).toBe(first.humanPrompts)
    expect(second.sessions).toBe(first.sessions)
    expect(second.branchStats).toEqual(first.branchStats)
    expect(second.byModel).toEqual(first.byModel)
  })

  /**
   * THE RESIDUAL CASE the byte length exists for. Pinning paths alone leaves
   * this open: a session transcript that is APPENDED TO between the two scans
   * keeps its path, so both scans read it — at two different lengths — and
   * every count derived from it disagrees. Measured on the real corpus, this
   * was the single field still drifting after path-only pinning.
   */
  it('gives identical counts when a PINNED file grows between the two scans', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const dbPath = makeTempDbPath()
    const growing = join(root, 'proj', names[0]!)
    const pinned = pinAt(root, [growing])
    const options = baseOpts(root, { manifest: pinned })

    const store1 = openStore({ path: dbPath })
    let first
    try {
      await runScan(depsFor(store1, options), options)
      first = store1.query.corpusStats()
    } finally {
      store1.close()
    }

    // A live session appends a NEW turn — the file grows, its path is
    // unchanged. The uuid must be fresh: re-appending existing records is
    // deduplicated by the store, so the counts would hold still whether or not
    // the cap works, and the test would pass for the wrong reason. (It did,
    // before a mutation run caught it.)
    appendTempFile(
      growing,
      `\n${JSON.stringify({
        type: 'user',
        uuid: '11111111-1111-4111-8111-111111111111',
        parentUuid: null,
        sessionId: 's-filter',
        timestamp: '2026-08-06T00:00:00.000Z',
        cwd: '/home/fixture/proj',
        message: { role: 'user', content: 'a turn written after the pin was taken' },
      })}\n`,
    )
    expect(statFile(growing).sizeBytes).toBeGreaterThan(pinned.get(growing)!)

    const store2 = openStore({ path: dbPath })
    let second
    try {
      await runScan(depsFor(store2, options), options)
      second = store2.query.corpusStats()
    } finally {
      store2.close()
    }

    // Every content field holds still: the second scan read only the pinned
    // prefix, which is byte-identical to what the first scan read.
    expect(second.totalUserRecords).toBe(first.totalUserRecords)
    expect(second.humanPrompts).toBe(first.humanPrompts)
    expect(second.byModel).toEqual(first.byModel)
    expect(second.branchStats).toEqual(first.branchStats)
  })

  /**
   * The opposite race: a pinned file that SHRANK. A session deleted and
   * recreated, or truncated, is smaller than its pinned length. `Math.min`
   * bounds the read by what is actually there — reading `maxBytes` outright
   * would allocate a buffer larger than the file and leave the tail as zero
   * bytes, which parse as garbage rather than as a short read.
   */
  it('reads only what is there when a pinned file shrank below its pinned length', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const target = join(root, 'proj', names[0]!)

    // Pin at a length far beyond the file, as if it had been much larger.
    const pinned = new Map([[target, statFile(target).sizeBytes * 4]])
    const options = baseOpts(root, { manifest: pinned })

    const store = openStore({ path: makeTempDbPath() })
    try {
      const result = await runScan(depsFor(store, options), options)
      // Parses cleanly: no zero-byte padding reached the parser, which would
      // surface as corrupt-line anomalies rather than a clean read.
      expect(result.summary.filesParsed).toBe(1)
      expect(result.summary.anomalyCounts['corrupt-line']).toBe(0)
    } finally {
      store.close()
    }
  })

  it('parses only the pinned subset, not everything walked', async () => {
    const { root, names } = buildFlatFixtureRoot()
    const store = openStore({ path: makeTempDbPath() })
    try {
      const pinned = pinAt(root, [join(root, 'proj', names[0]!)])
      const options = baseOpts(root, { manifest: pinned })
      const result = await runScan(depsFor(store, options), options)

      expect(result.summary.filesSeen).toBe(names.length)
      expect(result.summary.filesParsed).toBe(1)
    } finally {
      store.close()
    }
  })

  /**
   * A pinned set that matches nothing produces "N seen, 0 parsed", exit 0, and
   * a byte-identical rescan — determinism over an empty corpus, which is the
   * ideal false PASS. This asserts the scan-level fact the CLI's guard fires
   * on; the guard itself lives in `src/cli/corpus.ts`, which is excluded from
   * coverage by design.
   */
  it('parses nothing when the manifest matches no walked file — the case the CLI must refuse', async () => {
    const { root } = buildFlatFixtureRoot()
    const store = openStore({ path: makeTempDbPath() })
    try {
      const options = baseOpts(root, { manifest: new Map([['/nowhere/absent.jsonl', 1]]) })
      const result = await runScan(depsFor(store, options), options)

      expect(result.summary.filesSeen).toBeGreaterThan(0)
      expect(result.summary.filesParsed).toBe(0)
    } finally {
      store.close()
    }
  })

  /**
   * `args_json` is provenance. A Set has no enumerable own properties, so
   * `JSON.stringify(new Set(['a']))` is `{}` — passing options through
   * unchanged would record a scan restricted to a pinned subset as
   * byte-identical to a full scan that never had one.
   */
  it('records the manifest in args_json as a count and digest, never as an empty object', () => {
    const withManifest = buildArgsJson(
      baseOpts('/r', {
        manifest: new Map([
          ['/r/a.jsonl', 10],
          ['/r/b.jsonl', 20],
        ]),
      }),
    )
    const without = buildArgsJson(baseOpts('/r'))

    expect(withManifest).not.toBe(without)
    expect(withManifest).not.toContain('"manifest":{}')
    expect(withManifest).toContain('"count":2')
  })

  it('digests a pinned set independently of its iteration order', () => {
    const forward = buildArgsJson(
      baseOpts('/r', {
        manifest: new Map([
          ['/r/a', 1],
          ['/r/b', 2],
        ]),
      }),
    )
    const reverse = buildArgsJson(
      baseOpts('/r', {
        manifest: new Map([
          ['/r/b', 2],
          ['/r/a', 1],
        ]),
      }),
    )

    expect(forward).toBe(reverse)
  })

  /**
   * The same paths pinned at DIFFERENT lengths are two different inputs — that
   * is the entire reason the length is pinned. A digest over paths alone would
   * report two genuinely different scans as having run against the same
   * manifest, which is provenance that reads as evidence and is not.
   */
  it('distinguishes the same paths pinned at different byte lengths', () => {
    const shorter = buildArgsJson(baseOpts('/r', { manifest: new Map([['/r/a.jsonl', 100]]) }))
    const longer = buildArgsJson(baseOpts('/r', { manifest: new Map([['/r/a.jsonl', 200]]) }))

    expect(shorter).not.toBe(longer)
  })

  it('distinguishes two different pinned sets of the same size', () => {
    const setA = buildArgsJson(
      baseOpts('/r', {
        manifest: new Map([
          ['/r/a', 1],
          ['/r/b', 1],
        ]),
      }),
    )
    const setB = buildArgsJson(
      baseOpts('/r', {
        manifest: new Map([
          ['/r/a', 1],
          ['/r/c', 1],
        ]),
      }),
    )

    expect(setA).not.toBe(setB)
  })
})
