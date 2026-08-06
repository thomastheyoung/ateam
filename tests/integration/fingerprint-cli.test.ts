import { describe, expect, it, vi } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  EXIT_CHECK_FAILED,
  EXIT_OK,
  type CorpusFile,
  type Prompt,
  type RecordSkeleton,
  type SessionBundle,
} from '../../src/domain/index.ts'
import { openStore } from '../../src/store/db.ts'
import { runFingerprint } from '../../src/cli/fingerprint.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * `fingerprint extract` end to end: real (temp) SQLite store, `runFingerprint(argv)`
 * in-process — same style as `label-cli.test.ts` and `first-run-cli.test.ts`.
 * `src/cli/**` is excluded from coverage, so this file exists to prove the
 * WIRING (store lifetime, write order, exit codes), not to re-prove decisions
 * `app-fingerprint-extract.test.ts` already covers against a fake `QueryApi`.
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

/** `finishRun` only stamps timestamps — field values here are irrelevant to every test below. */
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

/**
 * One session's worth of prompts restating the catalogue's 'worktree' pattern
 * — the simplest single-bare-token pattern in `fingerprint/catalogue.ts`.
 * Text is varied per prompt (index-suffixed) so `detectBoilerplate` never
 * quarantines the recurring line across sessions — see
 * `app-fingerprint-extract.test.ts`'s `worktreePrompt` doc comment for the
 * same reasoning.
 */
function worktreeBundle(sessionSuffix: string, projectSuffix: string, day: string): SessionBundle {
  const uuids = [0, 1, 2].map((i) => asRecordUuid(`u-${sessionSuffix}-${String(i)}`))
  const sessionId = asSessionId(`s-${sessionSuffix}`)
  const projectDir = asProjectDir(`-proj-${projectSuffix}`)
  const timestamp = `2026-08-${day}T00:00:0${String(Number(sessionSuffix) % 3)}.000Z`
  const records: RecordSkeleton[] = uuids.map((uuid) => ({
    uuid,
    parentUuid: null,
    type: 'user',
    timestamp,
    isSidechain: false,
    onFinalPath: true,
  }))
  const prompts: Prompt[] = uuids.map((uuid, i) => ({
    uuid,
    sessionId,
    projectDir,
    text: `please create a new worktree off main for change ${sessionSuffix}-${String(i)}`,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp,
    gitBranch: null,
    cwd: null,
  }))
  return {
    file: makeFile({ path: `/p/${sessionId}.jsonl` }),
    sessionId,
    claudeCodeVersion: '1.0.0',
    leafUuid: uuids[2] ?? uuids[0]!,
    records,
    prompts,
    turns: [],
    unknownTypeCounts: {},
    anomalies: [],
  }
}

/** Seeds a clean, finished-scan store with 6 sessions restating 'worktree' — enough to qualify a claim. */
function seedQualifyingCorpus(dbPath: string): void {
  const store = openStore({ path: dbPath })
  try {
    const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
    for (let i = 0; i < 6; i += 1) {
      const sessionSuffix = String(i)
      const projectSuffix = String(i % 3)
      const day = String((i % 27) + 1).padStart(2, '0')
      const bundle = worktreeBundle(sessionSuffix, projectSuffix, day)
      store.ingest.recordInventory(runId, bundle.file)
      store.ingest.loadSession(runId, bundle)
    }
    store.ingest.finishRun(runId, EMPTY_SUMMARY)
  } finally {
    store.close()
  }
}

function captureStreams(): {
  readonly stdout: () => string
  readonly stderr: () => string
  readonly restore: () => void
} {
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(String(chunk))
      return true
    })
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(String(chunk))
      return true
    })
  return {
    stdout: () => stdoutChunks.join(''),
    stderr: () => stderrChunks.join(''),
    restore: () => {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
    },
  }
}

describe('fingerprint extract — CLI wiring, happy path', () => {
  it('writes exactly one revision and returns EXIT_OK', async () => {
    const dbPath = makeTempDbPath('fp-cli')
    seedQualifyingCorpus(dbPath)
    const streams = captureStreams()
    try {
      const code = await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      expect(code).toBe(EXIT_OK)
    } finally {
      streams.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      expect(store.revisions.count()).toBe(1)
      const head = store.revisions.head()
      expect(head).not.toBeNull()
      expect(head?.payload.categories[0]?.category).toBe('standing-preferences')
    } finally {
      store.close()
    }
  })

  it('running it twice yields 2 revisions, the first byte-identical, and head() returns the second', async () => {
    const dbPath = makeTempDbPath('fp-cli-twice')
    seedQualifyingCorpus(dbPath)
    const streams = captureStreams()
    try {
      const codeA = await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      const codeB = await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      expect(codeA).toBe(EXIT_OK)
      expect(codeB).toBe(EXIT_OK)
    } finally {
      streams.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      expect(store.revisions.count()).toBe(2)
      const list = store.revisions.list()
      expect(list).toHaveLength(2)
      const firstId = list[0]?.id
      const secondId = list[1]?.id
      expect(firstId).toBeDefined()
      expect(secondId).toBeDefined()

      const first = store.revisions.get(firstId!)
      const second = store.revisions.get(secondId!)
      // CoW append-only, byte-identical: the SAME --as-of and the SAME
      // underlying corpus produce identical payload bytes on the first
      // revision, regardless of the second run happening afterward.
      expect(first.payloadBytes.equals(second.payloadBytes)).toBe(true)

      const head = store.revisions.head()
      expect(head?.id).toBe(secondId)
    } finally {
      store.close()
    }
  })

  it('baseline_metrics has one row per slug after two runs (upsert, not duplicates)', async () => {
    const dbPath = makeTempDbPath('fp-cli-upsert')
    seedQualifyingCorpus(dbPath)
    const streams = captureStreams()
    try {
      await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
    } finally {
      streams.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      const metrics = store.query.baselineMetrics()
      const slugs = metrics.map((m) => m.preferenceSlug)
      expect(new Set(slugs).size).toBe(slugs.length) // no duplicate slugs
      expect(slugs).toContain('worktree')
    } finally {
      store.close()
    }
  })

  it('prints a summary with revision id, asOf, extractorVersion, and claim count', async () => {
    const dbPath = makeTempDbPath('fp-cli-summary')
    seedQualifyingCorpus(dbPath)
    const streams = captureStreams()
    try {
      const code = await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      expect(code).toBe(EXIT_OK)
      const out = streams.stdout()
      expect(out).toContain('wrote revision')
      expect(out).toContain('asOf')
      expect(out).toContain('extractorVersion')
      expect(out).toContain('worktree')
    } finally {
      streams.restore()
    }
  })
})

describe('fingerprint extract — usage errors exit before any store opens', () => {
  // `runFingerprint` is not `async` (see its own doc comment) — a `UsageError`
  // raised before its first `await` throws SYNCHRONOUSLY, not as a rejected
  // promise, so these assert with a throwing thunk rather than `.rejects`.
  it('an unknown subcommand is EXIT_USAGE without touching a store', () => {
    expect(() => runFingerprint(['not-a-subcommand'])).toThrow()
  })

  it('a bad --as-of is EXIT_USAGE and writes no revision', () => {
    const dbPath = makeTempDbPath('fp-cli-bad-asof')
    seedQualifyingCorpus(dbPath)

    expect(() => runFingerprint(['extract', '--db', dbPath, '--as-of', 'not-a-date'])).toThrow()

    const store = openStore({ path: dbPath, readonly: true })
    try {
      expect(store.revisions.count()).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe('fingerprint extract — partial store refusal', () => {
  it('an unfinished scan run causes exit 3 and writes no revision', async () => {
    const dbPath = makeTempDbPath('fp-cli-partial')
    seedQualifyingCorpus(dbPath)
    // Leave a second scan run unfinished, exactly what a crashed scan leaves
    // behind (app/scan.ts's abort path never sets finished_at).
    const store = openStore({ path: dbPath })
    try {
      store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
    } finally {
      store.close()
    }

    const streams = captureStreams()
    try {
      const code = await runFingerprint(['extract', '--db', dbPath, '--as-of', '2026-08-31'])
      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(streams.stderr()).toContain('partial-store')
    } finally {
      streams.restore()
    }

    const readStore = openStore({ path: dbPath, readonly: true })
    try {
      expect(readStore.revisions.count()).toBe(0)
      expect(readStore.query.baselineMetrics()).toHaveLength(0)
    } finally {
      readStore.close()
    }
  })
})
