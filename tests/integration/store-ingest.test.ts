import { describe, expect, it } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  type CorpusFile,
  FatalError,
  type Prompt,
  type RecordSkeleton,
  type SessionBundle,
} from '../../src/domain/index.ts'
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

  it('close() is idempotent-safe to call once, and rejects a second call', () => {
    const store = openStore({ path: makeTempDbPath() })
    store.close()
    expect(() => {
      store.close()
    }).toThrow(FatalError)
    try {
      store.close()
      expect.unreachable('close() on a closed store must throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).code).toBe('store-corruption')
    }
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
