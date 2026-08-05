import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { DEFAULT_CONCURRENCY } from '../../src/domain/index.ts'
import { scanCorpus } from '../../src/corpus/normalize.ts'
import { openStore } from '../../src/store/db.ts'
import { runScan, type ScanDeps, type ScanSink } from '../../src/app/scan.ts'
import { renderStats } from '../../src/app/stats.ts'
import { canonicalJson } from '../../src/domain/canonical.ts'
import { READER_VERSION, buildArgsJson } from '../../src/app/reader-version.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import { fixturePath, readFixture } from '../helpers/fixtures.ts'
import { makeTempDbPath, makeTempDir, removeTempFile, writeTempFileIn } from '../helpers/tmp.ts'
import { listDir } from '../../src/corpus/fs.ts'
import type { ScanOptions } from '../../src/domain/corpus.ts'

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
