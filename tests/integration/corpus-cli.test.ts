import { PassThrough, Readable } from 'node:stream'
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
} from '../helpers/tmp.ts'
import { listDir } from '../../src/corpus/fs.ts'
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
    },
    rejectionsByField: [],
    branchStats: {
      sessionsWithBranches: 1,
      abandonedPrompts: 3,
      finalPathPrompts: 22,
    },
    lastScanRunId: 10,
    lastScanFinishedAt: '2026-08-04T12:00:00.000Z',
    ...overrides,
  }
}

function verifyFixtureStatsJson(overrides: Partial<CorpusStats> = {}): string {
  return renderStats(verifyFixtureStats(overrides), 'json', { readerVersion: READER_VERSION })
}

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
