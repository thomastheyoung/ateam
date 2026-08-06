import { describe, expect, it } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  type AnomalyKind,
  type CorpusFile,
  type Prompt,
  type RecordSkeleton,
  type SessionBundle,
} from '../../src/domain/index.ts'
import Database from 'better-sqlite3'
import { openStore } from '../../src/store/db.ts'
import { assertLabelApiContract } from '../helpers/store-contract.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * Integration coverage for `openStore`'s IngestApi and QueryApi: migrations
 * apply, scans are idempotent, and `pruneMissingFiles` tracks the real
 * filesystem — the properties `tests/integration/schema.test.ts` proves at
 * the raw-SQL level, exercised here through the public `Store` surface.
 */

const PROJECT_DIR = asProjectDir('-p')

function makeFile(overrides: Partial<CorpusFile> = {}): CorpusFile {
  return {
    path: '/p/s1.jsonl',
    projectDir: PROJECT_DIR,
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: 100,
    mtimeMs: 1000,
    ...overrides,
  }
}

function makeBundle(file: CorpusFile, overrides: Partial<SessionBundle> = {}): SessionBundle {
  const sessionId = asSessionId('s1')
  const uuid = asRecordUuid('u1')

  const record: RecordSkeleton = {
    uuid,
    parentUuid: null,
    type: 'user',
    timestamp: '2026-08-01T00:00:00.000Z',
    isSidechain: false,
    onFinalPath: true,
  }

  const prompt: Prompt = {
    uuid,
    sessionId,
    projectDir: file.projectDir,
    text: 'hello',
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: '2026-08-01T00:00:00.000Z',
    gitBranch: null,
    cwd: null,
  }

  return {
    file,
    sessionId,
    claudeCodeVersion: '1.0.0',
    leafUuid: uuid,
    records: [record],
    prompts: [prompt],
    turns: [],
    unknownTypeCounts: {},
    anomalies: [],
    ...overrides,
  }
}

describe('openStore', () => {
  it('applies migrations and creates the schema', () => {
    const store = openStore({ path: makeTempDbPath() })
    // corpusStats() touches most tables; a missing migration would throw.
    expect(store.query.corpusStats().filesSeen).toBe(0)
    store.close()
  })

  it('close() is idempotent', () => {
    // A second close() is a no-op, matching the doc comment on `Store.close`.
    // The CLI (a later wave) owns the store's lifetime through one
    // try/finally; close() throwing FROM that finally while an exception is
    // already in flight would REPLACE the original error, turning a
    // diagnosable io-failure into a misleading store-corruption.
    const store = openStore({ path: makeTempDbPath() })
    store.close()
    expect(() => {
      store.close()
    }).not.toThrow()
  })

  describe('ingest', () => {
    it('shouldParse is true for an unseen file and false once inventoried unchanged', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      expect(store.ingest.shouldParse(file)).toBe(true)
      store.ingest.recordInventory(runId, file)
      expect(store.ingest.shouldParse(file)).toBe(false)

      store.close()
    })

    it('shouldParse is true again when size or mtime changes', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)

      expect(store.ingest.shouldParse({ ...file, mtimeMs: file.mtimeMs + 1 })).toBe(true)
      expect(store.ingest.shouldParse({ ...file, sizeBytes: file.sizeBytes + 1 })).toBe(true)

      store.close()
    })

    it('counts files SEEN and files PARSED as different numbers', () => {
      // `files.parsed` was read by corpusStats and written by nothing, so
      // filesParsed reported 0 for every run — and no test noticed, because
      // none asserted on it. Criterion 1 requires the two as separate numbers
      // and warns that collapsing them "invites someone to fix a false
      // mismatch by loosening the check"; a permanently-zero column is worse
      // than collapsed, since it is a mismatch with no cause.
      //
      // Three files inventoried, one parsed — the shape of a default scan,
      // which inventories every depth and parses only depth 1. Asserting
      // 3-vs-1 rather than "parsed > 0" is what distinguishes this from a
      // fix that sets the flag at inventory time and makes both columns
      // agree by construction.
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      const parsedFile = makeFile()
      const seenOnly = [
        makeFile({ path: '/p/s1/subagents/a.jsonl', depth: 3, kind: 'subagent' }),
        makeFile({ path: '/p/s1/subagents/a/subagents/b.jsonl', depth: 5, kind: 'subagent' }),
      ]
      for (const file of [parsedFile, ...seenOnly]) store.ingest.recordInventory(runId, file)

      expect(store.query.corpusStats().filesSeen).toBe(3)
      expect(store.query.corpusStats().filesParsed).toBe(0)

      store.ingest.loadSession(runId, makeBundle(parsedFile))

      const stats = store.query.corpusStats()
      expect(stats.filesSeen).toBe(3)
      expect(stats.filesParsed).toBe(1)

      // A re-inventory must not un-parse it: upsertFile touches the row, and
      // `parsed` has to survive that.
      store.ingest.recordInventory(runId, parsedFile)
      expect(store.query.corpusStats().filesParsed).toBe(1)

      store.close()
    })

    it('filesParsedDepth1 counts only depth-1 parsed files, not nested ones (ateam-cim.36)', () => {
      // A --full scan parses depth-1 AND nested (depth 3/5) files into the
      // same store `loadSession` accepts a bundle for any depth. filesParsed
      // (lifetime, all depths) and filesParsedDepth1 (lifetime, depth 1 only)
      // must diverge here, or the new query is not actually depth-scoped —
      // this is the case ateam-cim.36 exists to make computable, distinct
      // from the "counts files SEEN and files PARSED" test above, which never
      // exercises a depth split because it loads only one depth-1 file.
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      const depth1File = makeFile({ path: '/p/s1.jsonl', depth: 1, kind: 'session' })
      const nestedFileA = makeFile({
        path: '/p/s1/subagents/a.jsonl',
        depth: 3,
        kind: 'subagent',
      })
      const nestedFileB = makeFile({
        path: '/p/s1/subagents/a/subagents/b.jsonl',
        depth: 5,
        kind: 'subagent',
      })
      for (const file of [depth1File, nestedFileA, nestedFileB]) {
        store.ingest.recordInventory(runId, file)
      }

      store.ingest.loadSession(
        runId,
        makeBundle(depth1File, {
          sessionId: asSessionId('s1'),
          records: [
            {
              uuid: asRecordUuid('u-depth1'),
              parentUuid: null,
              type: 'user',
              timestamp: '2026-08-01T00:00:00.000Z',
              isSidechain: false,
              onFinalPath: true,
            },
          ],
          prompts: [],
          leafUuid: asRecordUuid('u-depth1'),
        }),
      )
      store.ingest.loadSession(
        runId,
        makeBundle(nestedFileA, {
          sessionId: asSessionId('s1-sub-a'),
          records: [
            {
              uuid: asRecordUuid('u-nested-a'),
              parentUuid: null,
              type: 'user',
              timestamp: '2026-08-01T00:00:00.000Z',
              isSidechain: true,
              onFinalPath: true,
            },
          ],
          prompts: [],
          leafUuid: asRecordUuid('u-nested-a'),
        }),
      )
      store.ingest.loadSession(
        runId,
        makeBundle(nestedFileB, {
          sessionId: asSessionId('s1-sub-b'),
          records: [
            {
              uuid: asRecordUuid('u-nested-b'),
              parentUuid: null,
              type: 'user',
              timestamp: '2026-08-01T00:00:00.000Z',
              isSidechain: true,
              onFinalPath: true,
            },
          ],
          prompts: [],
          leafUuid: asRecordUuid('u-nested-b'),
        }),
      )

      const stats = store.query.corpusStats()
      expect(stats.filesParsed).toBe(3)
      expect(stats.filesParsedDepth1).toBe(1)

      store.close()
    })

    // Reuses ONE runId across both the initial load and the rescan — that is
    // deliberate, and it is exactly why this test structurally cannot see the
    // anomaly-idempotency bug (ateam-8sd): `recordAnomalies` was never called
    // here at all, and `computeCorpusStats`'s anomaly GROUP BY has no
    // scan_run_id scoping, so nothing about run identity is exercised by this
    // test either way. `two scan runs over the same file produce identical
    // anomaly counts` below calls `beginRun` TWICE, matching what a real
    // rescan does, and asserts on anomalies specifically — the dimension this
    // test never touches.
    it('loadSession followed by a rescan produces identical row counts (idempotency, criterion 3)', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)
      const bundle = makeBundle(file)

      store.ingest.loadSession(runId, bundle)
      const firstStats = store.query.corpusStats()

      // A rescan: re-inventory (upsert) then reload the same session.
      store.ingest.recordInventory(runId, file)
      store.ingest.loadSession(runId, bundle)
      const secondStats = store.query.corpusStats()

      expect(secondStats.sessions).toBe(firstStats.sessions)
      expect(secondStats.totalUserRecords).toBe(firstStats.totalUserRecords)
      expect(secondStats.humanPrompts).toBe(firstStats.humanPrompts)
      expect(secondStats.sessions).toBe(1)
      expect(secondStats.totalUserRecords).toBe(1)

      store.close()
    })

    it('two scan runs over the same file produce identical anomaly counts', () => {
      // A real rescan calls beginRun once PER SCAN, not once for the whole
      // test — reusing a single runId (as the test above does) cannot exercise
      // this, because the bug is in how anomalies survive ACROSS runs, not
      // within one. Anomalies travel on the bundle now (loadSession persists
      // `bundle.anomalies` itself, in the same delete-then-reinsert
      // transaction as everything else for the file) — see 'loadSession
      // alone persists bundle anomalies' below for the test that pins that
      // fold directly.
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const bundle = makeBundle(file, {
        anomalies: [
          {
            kind: 'unknown-record-type' as const,
            file: file.path,
            line: 1,
            field: null,
            detail: 'bad',
          },
        ],
      })

      const runFirst = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runFirst, file)
      store.ingest.loadSession(runFirst, bundle)
      const firstStats = store.query.corpusStats()

      const runSecond = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runSecond, file)
      store.ingest.loadSession(runSecond, bundle)
      const secondStats = store.query.corpusStats()

      // Absolutely first, then relatively. Two runs that BOTH lost their
      // anomalies are `toEqual` each other, so a purely relative assertion
      // reads "identically empty" as "identically correct" — it stays green
      // if the insert in `loadSession` disappears entirely. Pinning the
      // count at 1 is what makes the equality below mean something.
      expect(firstStats.anomalyCounts['unknown-record-type']).toBe(1)
      expect(secondStats.anomalyCounts['unknown-record-type']).toBe(1)

      // Whole-object equality, not per-key: a sparse object (only the kinds
      // that fired) and a dense one (every AnomalyKind key, absent ones 0)
      // are not toEqual, so this also pins the dense-seeding fix (ateam-cim.12).
      expect(secondStats.anomalyCounts).toEqual(firstStats.anomalyCounts)
      expect(secondStats.rejectionsByField).toEqual(firstStats.rejectionsByField)

      store.close()
    })

    it('the anomalies table itself is stable across two scan runs, not just the stats view', () => {
      // Equal *stats* could in principle come from a scoped read over a
      // growing table (e.g. a query that happened to filter by the latest
      // scan_run_id) rather than from the table actually being pruned. This
      // pins the table directly: reopen the same on-disk file with a raw
      // `better-sqlite3` handle after closing the Store, the same idiom
      // `tests/integration/store-cow.test.ts` uses to inspect storage below
      // the `Store` surface.
      const path = makeTempDbPath()
      const store = openStore({ path })
      const file = makeFile()
      const anomalies = [
        {
          kind: 'unknown-record-type' as const,
          file: file.path,
          line: 1,
          field: null,
          detail: 'bad',
        },
        {
          kind: 'unknown-record-type' as const,
          file: file.path,
          line: 2,
          field: null,
          detail: 'bad',
        },
      ]
      const bundle = makeBundle(file, { anomalies })

      const runFirst = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runFirst, file)
      store.ingest.loadSession(runFirst, bundle)

      const runSecond = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runSecond, file)
      store.ingest.loadSession(runSecond, bundle)

      store.close()

      const raw = new Database(path, { readonly: true })
      const row = raw.prepare('SELECT count(*) AS c FROM anomalies').get() as { c: number }
      raw.close()

      expect(row.c).toBe(anomalies.length)
    })

    it('loadSession alone persists bundle anomalies, and a second loadSession does not double them', () => {
      // Proves the fold: no separate recordAnomalies call anywhere in this
      // test. Before the fold, bundle anomalies existed only in
      // `bundle.anomalies` on the wire — nothing in loadSession read that
      // field, and a caller had to remember a second call, in the right
      // order, to get them into the store at all.
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const bundle = makeBundle(file, {
        anomalies: [
          { kind: 'cycle' as const, file: file.path, line: null, field: null, detail: 'A->B->A' },
        ],
      })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)

      store.ingest.loadSession(runId, bundle)
      expect(store.query.corpusStats().anomalyCounts.cycle).toBe(1)

      // Reload the identical bundle — a rescan of an unchanged file — and
      // confirm delete-then-reinsert, not accumulation.
      store.ingest.loadSession(runId, bundle)
      expect(store.query.corpusStats().anomalyCounts.cycle).toBe(1)

      store.close()
    })

    it('loadSession does not delete walk-level anomalies recorded for the same path', () => {
      // Measured defect: `recordAnomalies(unexpected-depth)` followed by
      // `loadSession` for the SAME path silently dropped the walk anomaly to
      // 0, because the original delete was unscoped by kind. Unreachable only
      // because no depth-7 file exists in the corpus today — walk.ts assigns
      // 'subagent' to any depth other than 1, and a `--full` scan parses
      // subagents at any depth, so a deeper nesting gets BOTH an
      // unexpected-depth anomaly and a bundle the moment it appears.
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)

      // Walk-level: written by the equivalent of walkCorpus, before any
      // bundle for this path exists.
      store.ingest.recordAnomalies(runId, [
        {
          kind: 'unexpected-depth',
          file: file.path,
          line: null,
          field: 'depth',
          detail: 'expected depth in {1,3,5}, got 7',
        },
      ])

      // Bundle-level: written by loadSession for the same path, carrying its
      // own (different-kind) anomaly.
      const bundle = makeBundle(file, {
        anomalies: [
          { kind: 'cycle' as const, file: file.path, line: null, field: null, detail: 'A->B->A' },
        ],
      })
      store.ingest.loadSession(runId, bundle)

      const stats = store.query.corpusStats()
      // The walk anomaly must SURVIVE — this is the narrowing under test.
      expect(stats.anomalyCounts['unexpected-depth']).toBe(1)
      // The bundle's own anomaly must still have gone through its normal
      // delete-then-reinsert — proving the delete got NARROWER, not
      // disabled, rather than passing by accident because nothing was
      // deleted at all.
      expect(stats.anomalyCounts.cycle).toBe(1)

      store.close()
    })

    it('loadSession is a single transaction: a rescan cannot duplicate prompts', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)
      const bundle = makeBundle(file)

      for (let i = 0; i < 5; i += 1) {
        store.ingest.loadSession(runId, bundle)
      }

      const prompts = store.query.prompts({})
      expect(prompts).toHaveLength(1)

      store.close()
    })

    it('recordAnomalies persists anomalies, ranked by field in corpusStats', () => {
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      store.ingest.recordAnomalies(runId, [
        { kind: 'schema-mismatch', file: '/p/a.jsonl', line: 1, field: 'timestamp', detail: 'bad' },
        { kind: 'schema-mismatch', file: '/p/a.jsonl', line: 2, field: 'timestamp', detail: 'bad' },
        { kind: 'schema-mismatch', file: '/p/a.jsonl', line: 3, field: 'uuid', detail: 'bad' },
        { kind: 'corrupt-line', file: '/p/a.jsonl', line: 4, field: null, detail: 'bad json' },
      ])

      const stats = store.query.corpusStats()
      expect(stats.anomalyCounts['schema-mismatch']).toBe(3)
      expect(stats.anomalyCounts['corrupt-line']).toBe(1)
      expect(stats.rejectionsByField[0]).toEqual({ field: 'timestamp', count: 2 })

      store.close()
    })

    it('anomalyCounts is dense: every AnomalyKind is present, absent kinds report 0', () => {
      // Before the fix, `anomalyCounts` was seeded from `{}` and populated
      // only from GROUP BY rows, so a scan that produced exactly one kind left
      // the other keys `undefined` rather than 0 (measured: 1 of 9 keys
      // present). A consumer reading `stats.anomalyCounts['cycle']` got
      // `undefined`, not a reportable zero.
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      store.ingest.recordAnomalies(runId, [
        { kind: 'cycle', file: '/p/a.jsonl', line: null, field: null, detail: 'A->B->A' },
      ])

      const { anomalyCounts } = store.query.corpusStats()
      const allKinds: readonly AnomalyKind[] = [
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
      expect(Object.keys(anomalyCounts)).toHaveLength(allKinds.length)
      for (const kind of allKinds) {
        expect(typeof anomalyCounts[kind]).toBe('number')
      }
      expect(anomalyCounts.cycle).toBe(1)
      expect(anomalyCounts['corrupt-line']).toBe(0)
      expect(anomalyCounts['duplicate-uuid']).toBe(0)

      store.close()
    })
  })

  describe('cross-file uuid collisions (ateam-sns)', () => {
    // The live corpus contains one file pair sharing 132 uuids under DIFFERENT
    // sessionIds (`a332e031…` and `21f1a33d…` in `-Users-tlj-local-vineo`,
    // measured 2026-08-06). `tree.ts`'s `dedupe()` is per-file and
    // `records.uuid` is a global PRIMARY KEY, so before the fix the second
    // file to arrive threw SQLITE_CONSTRAINT_PRIMARYKEY and aborted the whole
    // scan at 433 of 2863 files.
    //
    // Paths are chosen so that `/p/a.jsonl` < `/p/b.jsonl` lexicographically,
    // which is the tie-break `incumbentWins` applies.
    const SHARED = asRecordUuid('shared-uuid')

    function collidingBundle(path: string, sessionId: string): SessionBundle {
      const file = makeFile({ path })
      const uuidOwn = asRecordUuid(`own-${sessionId}`)
      return makeBundle(file, {
        sessionId: asSessionId(sessionId),
        leafUuid: SHARED,
        records: [
          {
            uuid: SHARED,
            parentUuid: null,
            type: 'user',
            timestamp: '2026-08-01T00:00:00.000Z',
            isSidechain: false,
            onFinalPath: true,
          },
          {
            uuid: uuidOwn,
            parentUuid: SHARED,
            type: 'user',
            timestamp: '2026-08-01T00:00:01.000Z',
            isSidechain: false,
            onFinalPath: true,
          },
        ],
        // A prompt on the SHARED uuid specifically: `prompts.uuid` REFERENCES
        // `records(uuid)` with foreign_keys=ON, so a fix that drops the record
        // but still inserts its prompt trades the UNIQUE violation for an FK
        // violation. Without this row the test would pass on that broken fix.
        prompts: [
          {
            uuid: SHARED,
            sessionId: asSessionId(sessionId),
            projectDir: file.projectDir,
            text: `hello from ${sessionId}`,
            source: 'typed' as const,
            originKind: 'human' as const,
            isHuman: true,
            onFinalPath: true,
            isSidechain: false,
            timestamp: '2026-08-01T00:00:00.000Z',
            gitBranch: null,
            cwd: null,
          },
        ],
      })
    }

    /** Loads both colliding files in the given order into a fresh store. */
    function loadBoth(first: 'a' | 'b'): {
      readonly winner: string | undefined
      readonly anomalyFile: string | undefined
      readonly recordCount: number
      readonly promptCount: number
      readonly crossFileCount: number
    } {
      const path = makeTempDbPath()
      const store = openStore({ path })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      const a = collidingBundle('/p/a.jsonl', 'sess-a')
      const b = collidingBundle('/p/b.jsonl', 'sess-b')
      const order = first === 'a' ? [a, b] : [b, a]
      for (const bundle of order) {
        store.ingest.recordInventory(runId, bundle.file)
        store.ingest.loadSession(runId, bundle)
      }
      store.close()

      const raw = new Database(path, { readonly: true })
      const winner = raw
        .prepare<[string], { readonly session_id: string }>(
          'SELECT session_id FROM records WHERE uuid = ?',
        )
        .get(SHARED)?.session_id
      const anomalyFile = raw
        .prepare<[], { readonly file_path: string }>(
          "SELECT file_path FROM anomalies WHERE kind = 'cross-file-uuid'",
        )
        .get()?.file_path
      const counts = raw
        .prepare<[], { readonly r: number; readonly p: number; readonly x: number }>(
          "SELECT (SELECT count(*) FROM records) r, (SELECT count(*) FROM prompts) p, (SELECT count(*) FROM anomalies WHERE kind = 'cross-file-uuid') x",
        )
        .get() ?? { r: -1, p: -1, x: -1 }
      raw.close()

      return {
        winner,
        anomalyFile,
        recordCount: counts.r,
        promptCount: counts.p,
        crossFileCount: counts.x,
      }
    }

    it('does not throw when two files claim the same uuid under different sessions', () => {
      // The whole bug in one assertion: before the fix this threw
      // SQLITE_CONSTRAINT_PRIMARYKEY out of `insertRecord` and killed the scan.
      expect(() => loadBoth('a')).not.toThrow()
      expect(() => loadBoth('b')).not.toThrow()
    })

    it('resolves to the same winner regardless of load order (criterion 3)', () => {
      // THE property, and the reason this test loads both orders rather than
      // one. `scanCorpus` runs at concurrency 8, so arrival order is a race; a
      // "first sighting wins" fix — the rule `duplicate-uuid` uses WITHIN a
      // file — passes a single-order test and still makes two scans of an
      // unchanged corpus disagree about which rows exist. Only the two-order
      // comparison can fail for that reason.
      const aFirst = loadBoth('a')
      const bFirst = loadBoth('b')

      expect(aFirst.winner).toBe('sess-a')
      expect(bFirst.winner).toBe('sess-a')
      expect(aFirst.anomalyFile).toBe('/p/b.jsonl')
      expect(bFirst.anomalyFile).toBe('/p/b.jsonl')
    })

    it('drops the losing record and its prompt, and records exactly one anomaly', () => {
      const { recordCount, promptCount, crossFileCount } = loadBoth('a')

      // Four records exist across the two bundles; the shared one collides, so
      // three survive: a's shared + a's own + b's own.
      expect(recordCount).toBe(3)
      // Both bundles carry a prompt on the SHARED uuid only, so exactly one
      // survives. A count of 2 would mean the FK cascade silently kept the
      // loser's prompt; 0 would mean the winner's was dropped too.
      expect(promptCount).toBe(1)
      expect(crossFileCount).toBe(1)
    })

    it('holds at exactly one anomaly across repeated rescans in either order', () => {
      // WHAT THIS DOES NOT PROVE, stated because the obvious reading is wrong:
      // it does NOT establish that `deleteForeignCrossFileAnomaly` is doing
      // the work. Deleting that statement leaves this test green — measured,
      // along with all 28 load orderings of a colliding pair up to length 4,
      // none of which ever produces a second row. The real reason the count
      // holds is `deleteRecordByUuid`: once the loser's record is gone,
      // `selectUuidOwner` finds nothing and the filing branch cannot run
      // again. See that statement's doc comment for why the redundant delete
      // is kept anyway.
      //
      // What this DOES pin is the observable contract — one collision, one
      // anomaly, stable under rescan — which is what `computeCorpusStats`
      // (no run scoping) reports and what criterion 3 compares between runs.
      const store = openStore({ path: makeTempDbPath() })
      const a = collidingBundle('/p/a.jsonl', 'sess-a')
      const b = collidingBundle('/p/b.jsonl', 'sess-b')

      const run1 = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      for (const bundle of [b, a]) {
        store.ingest.recordInventory(run1, bundle.file)
        store.ingest.loadSession(run1, bundle)
      }
      expect(store.query.corpusStats().anomalyCounts['cross-file-uuid']).toBe(1)

      // Rescan the WINNER only — the loser is untouched on disk, so a real
      // scan with shouldParse gating would skip it exactly like this.
      const run2 = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(run2, a.file)
      store.ingest.loadSession(run2, a)
      expect(store.query.corpusStats().anomalyCounts['cross-file-uuid']).toBe(1)

      // …then the LOSER only, then both again. Four more chances to double.
      for (const seq of [[b], [a, b], [b, a]]) {
        const run = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
        for (const bundle of seq) {
          store.ingest.recordInventory(run, bundle.file)
          store.ingest.loadSession(run, bundle)
        }
        expect(store.query.corpusStats().anomalyCounts['cross-file-uuid']).toBe(1)
      }

      // And the winner is still the winner after all of it — the count holding
      // at 1 would also be satisfied by the two files trading ownership back
      // and forth, which is the failure this pins separately.
      expect(store.query.corpusStats().totalUserRecords).toBe(1)

      store.close()
    })

    it('a rescan of the same session is not treated as a self-collision', () => {
      // The ordinary path, pinned because the conflict check runs for EVERY
      // record of every bundle: `deleteSession` has already removed this
      // session's rows by the time the lookup runs, and the `session_id ===
      // bundle.sessionId` guard is the second line of defense. A fix that
      // mistook a rescan for a collision would drop every record and report a
      // corpus-wide anomaly storm.
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const bundle = makeBundle(file)

      const run1 = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(run1, file)
      store.ingest.loadSession(run1, bundle)

      const run2 = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(run2, file)
      store.ingest.loadSession(run2, bundle)

      const stats = store.query.corpusStats()
      expect(stats.anomalyCounts['cross-file-uuid']).toBe(0)
      expect(stats.totalUserRecords).toBe(1)
      expect(stats.sessions).toBe(1)

      store.close()
    })
  })

  describe('corpusStats — scan-run fence (verify check 8)', () => {
    // A placeholder ScanSummary: `finishRun` ignores it entirely (see db.ts's
    // comment on `finishRun` — `scan_runs` carries only start/finish
    // timestamps, reader version and args, nothing from the summary), so its
    // field values are irrelevant to every test below.
    const EMPTY_SUMMARY = {
      filesSeen: 0,
      filesParsed: 0,
      filesSkipped: 0,
      filesByDepth: {},
      sessions: 0,
      projects: 0,
      humanPrompts: 0,
      totalUserRecords: 0,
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
      elapsedMs: 0,
    }

    it('a store that has never scanned reports null, not 0', () => {
      // 0 would be indistinguishable from a real (if implausible) run id in a
      // future comparison; null is the only honest "never happened" value.
      const store = openStore({ path: makeTempDbPath() })

      const stats = store.query.corpusStats()
      expect(stats.lastScanRunId).toBeNull()
      expect(stats.lastScanFinishedAt).toBeNull()

      store.close()
    })

    it('a second FINISHED scan changes lastScanRunId', () => {
      const store = openStore({ path: makeTempDbPath() })

      const firstRun = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.finishRun(firstRun, EMPTY_SUMMARY)
      const firstStats = store.query.corpusStats()

      // Absolutely first, then relatively — two nulls are also "equal", so a
      // bare `not.toBe` between first and second would pass even if the fence
      // never left null. Pin the first value as a real, positive run id
      // before comparing it to the second.
      expect(typeof firstStats.lastScanRunId).toBe('number')
      expect(firstStats.lastScanRunId).toBeGreaterThan(0)

      // `lastScanFinishedAt` needs its own absolute anchor, and for a reason
      // its sibling does not have: `string | null` makes `null` a LEGAL
      // inhabitant, so `tsc` cannot tell a real timestamp from a field the
      // query forgot to read. Asserting only `toBeNull` on an empty store
      // (the test above) passes just as happily when the SELECT column is
      // dropped entirely — measured: hardcoding this field to `null` left all
      // 559 tests green. These two lines are what make that mutation red.
      expect(firstStats.lastScanFinishedAt).not.toBeNull()
      expect(firstStats.lastScanFinishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

      const secondRun = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.finishRun(secondRun, EMPTY_SUMMARY)
      const secondStats = store.query.corpusStats()

      expect(secondStats.lastScanRunId).toBeGreaterThan(firstStats.lastScanRunId!)

      store.close()
    })

    it('an ABORTED run does not advance the fence', () => {
      // "Aborted" here means exactly what src/app/scan.ts's PROPERTY 2
      // describes: beginRun with no matching finishRun, leaving
      // scan_runs.finished_at NULL as an honest "started, did not finish"
      // record. This is the test that proves `WHERE finished_at IS NOT NULL`
      // in computeCorpusStats is doing real work — without that clause, the
      // aborted run's higher id would win under a bare `ORDER BY id DESC`.
      const store = openStore({ path: makeTempDbPath() })

      const finishedRun = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.finishRun(finishedRun, EMPTY_SUMMARY)
      const statsAfterFinished = store.query.corpusStats()
      expect(statsAfterFinished.lastScanRunId).toBe(Number(finishedRun))

      // Begun, never finished.
      store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      const statsAfterAbort = store.query.corpusStats()

      expect(statsAfterAbort.lastScanRunId).toBe(Number(finishedRun))
      expect(statsAfterAbort.lastScanRunId).toBe(statsAfterFinished.lastScanRunId)

      // `ateam-2y8`, asserted HERE because this is the exact store the
      // partial-store guard exists for and the fence above is blind to it:
      // three lines up, `lastScanRunId` reads perfectly healthy over a store
      // whose latest run died mid-load. The fence not advancing is correct —
      // and is NOT the same fact as "this store is partial". Same store, two
      // different questions, which is why `unfinishedScanRuns` is a separate
      // field rather than something a caller derives from the fence.
      expect(statsAfterAbort.unfinishedScanRuns).toBe(1)
      expect(statsAfterFinished.unfinishedScanRuns).toBe(0)

      store.close()
    })

    describe('unfinishedScanRuns — the partial-store signal (ateam-2y8)', () => {
      it('is 0 for a store no scan has ever touched', () => {
        // Not merely falsy: every consumer branches on `> 0`, so an
        // `undefined` leaking through here would read as clean by accident.
        const store = openStore({ path: makeTempDbPath() })
        expect(store.query.corpusStats().unfinishedScanRuns).toBe(0)
        store.close()
      })

      it('counts a run that began and never finished', () => {
        // The literal ateam-2y8 store: `beginRun` with no `finishRun`, which
        // is what `runScan`'s abort path leaves behind (app/scan.ts PROPERTY
        // 2 — prune and finishRun sit after the loop, so a throw skips both).
        const store = openStore({ path: makeTempDbPath() })
        store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
        expect(store.query.corpusStats().unfinishedScanRuns).toBe(1)
        store.close()
      })

      it('counts EVERY unfinished run, not just the latest', () => {
        // The count is diagnostic: three crashes in a row is a reproducible
        // failure, one is a fluke, and only an operator can tell which
        // matters. An `EXISTS`-based implementation passes the test above and
        // silently collapses this one to 1.
        const store = openStore({ path: makeTempDbPath() })
        for (let i = 0; i < 3; i += 1) {
          store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
        }
        expect(store.query.corpusStats().unfinishedScanRuns).toBe(3)
        store.close()
      })

      it('does not count a finished run, however many there are', () => {
        // Pins the query's WHERE clause in the other direction. Without this,
        // `count(*) FROM scan_runs` — no clause at all — passes every test
        // above, since each of them has only unfinished rows to count.
        const store = openStore({ path: makeTempDbPath() })
        for (let i = 0; i < 3; i += 1) {
          const run = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
          store.ingest.finishRun(run, EMPTY_SUMMARY)
        }
        expect(store.query.corpusStats().unfinishedScanRuns).toBe(0)
        store.close()
      })
    })
  })

  describe('query', () => {
    it('prompts() orders by (session_id, uuid) regardless of insertion order', () => {
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      const fileB = makeFile({ path: '/p/sB.jsonl' })
      const fileA = makeFile({ path: '/p/sA.jsonl' })
      store.ingest.recordInventory(runId, fileB)
      store.ingest.recordInventory(runId, fileA)

      const bundleB: SessionBundle = {
        ...makeBundle(fileB),
        sessionId: asSessionId('sB'),
        records: [
          {
            uuid: asRecordUuid('u2'),
            parentUuid: null,
            type: 'user',
            timestamp: 't',
            isSidechain: false,
            onFinalPath: true,
          },
        ],
        prompts: [
          {
            uuid: asRecordUuid('u2'),
            sessionId: asSessionId('sB'),
            projectDir: PROJECT_DIR,
            text: 'from B',
            source: 'typed',
            originKind: 'human',
            isHuman: true,
            onFinalPath: true,
            isSidechain: false,
            timestamp: 't',
            gitBranch: null,
            cwd: null,
          },
        ],
      }
      const bundleA: SessionBundle = {
        ...makeBundle(fileA),
        sessionId: asSessionId('sA'),
        records: [
          {
            uuid: asRecordUuid('u1'),
            parentUuid: null,
            type: 'user',
            timestamp: 't',
            isSidechain: false,
            onFinalPath: true,
          },
        ],
        prompts: [
          {
            uuid: asRecordUuid('u1'),
            sessionId: asSessionId('sA'),
            projectDir: PROJECT_DIR,
            text: 'from A',
            source: 'typed',
            originKind: 'human',
            isHuman: true,
            onFinalPath: true,
            isSidechain: false,
            timestamp: 't',
            gitBranch: null,
            cwd: null,
          },
        ],
      }

      // Insert B before A: if ordering came from insertion/rowid rather than
      // an explicit ORDER BY, this would come back B-then-A.
      store.ingest.loadSession(runId, bundleB)
      store.ingest.loadSession(runId, bundleA)

      const prompts = store.query.prompts({})
      expect(prompts.map((p) => p.sessionId)).toEqual(['sA', 'sB'])

      store.close()
    })

    it('pruneMissingFiles removes files (and cascades sessions/records) absent from the present set', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)
      store.ingest.loadSession(runId, makeBundle(file))

      const removed = store.query.pruneMissingFiles(new Set())
      expect(removed).toBe(1)
      expect(store.query.corpusStats().sessions).toBe(0)
      expect(store.query.prompts({})).toHaveLength(0)

      store.close()
    })

    it('pruneMissingFiles keeps files whose path is present', () => {
      const store = openStore({ path: makeTempDbPath() })
      const file = makeFile()
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)

      const removed = store.query.pruneMissingFiles(new Set([file.path]))
      expect(removed).toBe(0)

      store.close()
    })

    it('pruneMissingFiles clears anomalies for pruned files, and leaves a surviving file untouched', () => {
      // `anomalies.file_path` has no FOREIGN KEY (0001_init.sql), so it does
      // NOT cascade off the `files` DELETE the way sessions/records/prompts do
      // — without change 2, a pruned transcript's anomalies live on forever,
      // reported for a file `find` no longer sees (criterion 1 drift).
      // Asserting the surviving file's anomalies SURVIVE is what stops an
      // over-broad DELETE (e.g. one with no WHERE clause) from passing this.
      const store = openStore({ path: makeTempDbPath() })
      const prunedFile = makeFile({ path: '/p/pruned.jsonl' })
      const survivingFile = makeFile({ path: '/p/surviving.jsonl' })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
      store.ingest.recordInventory(runId, prunedFile)
      store.ingest.recordInventory(runId, survivingFile)
      store.ingest.recordAnomalies(runId, [
        {
          kind: 'unknown-record-type',
          file: prunedFile.path,
          line: 1,
          field: null,
          detail: 'bad',
        },
        {
          kind: 'unknown-record-type',
          file: survivingFile.path,
          line: 1,
          field: null,
          detail: 'bad',
        },
      ])
      expect(store.query.corpusStats().anomalyCounts['unknown-record-type']).toBe(2)

      const removed = store.query.pruneMissingFiles(new Set([survivingFile.path]))
      expect(removed).toBe(1)
      expect(store.query.corpusStats().anomalyCounts['unknown-record-type']).toBe(1)

      store.close()
    })

    it('depth1UserRecordCount counts only is_depth1 prompts', () => {
      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })

      const depth1File = makeFile({ path: '/p/depth1.jsonl', depth: 1 })
      const depth3File = makeFile({ path: '/p/depth3.jsonl', depth: 3, kind: 'subagent' })
      store.ingest.recordInventory(runId, depth1File)
      store.ingest.recordInventory(runId, depth3File)

      store.ingest.loadSession(runId, makeBundle(depth1File))
      store.ingest.loadSession(
        runId,
        makeBundle(depth3File, {
          sessionId: asSessionId('s-depth3'),
          records: [
            {
              uuid: asRecordUuid('u-depth3'),
              parentUuid: null,
              type: 'user',
              timestamp: 't',
              isSidechain: false,
              onFinalPath: true,
            },
          ],
          prompts: [
            {
              uuid: asRecordUuid('u-depth3'),
              sessionId: asSessionId('s-depth3'),
              projectDir: PROJECT_DIR,
              text: 'sub',
              source: 'typed',
              originKind: 'human',
              isHuman: true,
              onFinalPath: true,
              isSidechain: false,
              timestamp: 't',
              gitBranch: null,
              cwd: null,
            },
          ],
        }),
      )

      expect(store.query.depth1UserRecordCount()).toBe(1)
      expect(store.query.corpusStats().totalUserRecords).toBe(2)

      store.close()
    })
  })

  describe('LabelApi contract — real sqlite store', () => {
    // The identical assertions run against Agent 1E's in-memory fake in
    // tests/unit/store-contract.test.ts. That is the point: two independent
    // implementations passing the same behavioral suite is what keeps them
    // from drifting on semantics the interface's doc comments state but do
    // not enforce.
    assertLabelApiContract(() => openStore({ path: ':memory:' }).labels)
  })
})
