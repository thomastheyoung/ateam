import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  toEvidence,
  type CorpusFile,
  type FingerprintPayload,
  type Prompt,
  type RecordSkeleton,
  type SessionBundle,
} from '../../src/domain/index.ts'
import { EXIT_CHECK_FAILED, EXIT_FATAL, EXIT_OK, EXIT_USAGE } from '../../src/domain/errors.ts'
import { openStore } from '../../src/store/db.ts'
import { main } from '../../src/cli/index.ts'
import { makeTempDbPath, makeTempDir, readTempFile } from '../helpers/tmp.ts'
import { pathExists } from '../helpers/fixtures.ts'

/**
 * `report first-run` end to end: real (temp) SQLite store, `main(argv)`
 * in-process — same style as `label-cli.test.ts`. `src/cli/**` is excluded
 * from coverage, so this file exists to prove the WIRING (store lifetime,
 * `--out`, exit codes), not to re-prove decisions `app-first-run.test.ts`
 * and `app-first-run-render.test.ts` already cover against literals.
 */

const PROJECT_DIR = asProjectDir('-p')
const SESSION_ID = asSessionId('s1')
const PROMPT_UUID = asRecordUuid('u1')
const PROMPT_TEXT = 'I always want concise commit messages, please keep them terse.'
const TIMESTAMP = '2026-08-01T00:00:00.000Z'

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

/**
 * Three prompts (u1, u2, u3), same session/project/timestamp/text, so a
 * claim's full three-ref `Evidence` tuple (`toEvidence` requires 3 DISTINCT
 * prompt uuids) can point at real store rows for the `--verify-refs` success
 * path, not just its first ref.
 */
function makeBundle(): SessionBundle {
  const uuids = [PROMPT_UUID, asRecordUuid('u2'), asRecordUuid('u3')]
  const records: RecordSkeleton[] = uuids.map((uuid) => ({
    uuid,
    parentUuid: null,
    type: 'user',
    timestamp: TIMESTAMP,
    isSidechain: false,
    onFinalPath: true,
  }))
  const prompts: Prompt[] = uuids.map((uuid) => ({
    uuid,
    sessionId: SESSION_ID,
    projectDir: PROJECT_DIR,
    text: PROMPT_TEXT,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: TIMESTAMP,
    gitBranch: null,
    cwd: null,
  }))
  return {
    file: makeFile(),
    sessionId: SESSION_ID,
    claudeCodeVersion: '1.0.0',
    leafUuid: PROMPT_UUID,
    records,
    prompts,
    turns: [],
    unknownTypeCounts: {},
    anomalies: [],
  }
}

/** `finishRun` only stamps timestamps (db.ts's own comment) — field values here are irrelevant to every test below. */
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

function seedPrompt(dbPath: string): void {
  const store = openStore({ path: dbPath })
  try {
    const runId = store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' })
    const file = makeFile()
    store.ingest.recordInventory(runId, file)
    store.ingest.loadSession(runId, makeBundle())
    store.ingest.finishRun(runId, EMPTY_SUMMARY)
  } finally {
    store.close()
  }
}

/**
 * Three refs to the SAME prompt uuid would fail `validateClaim`'s distinct-
 * prompts check (`domain/claims.ts`), so only the FIRST ref actually names
 * the seeded prompt when `--verify-refs` needs a real match; the other two
 * carry harmless distinct uuids that satisfy the tuple shape without needing
 * their own store rows for the tests that never pass `--verify-refs`.
 */
function claimCitingSeededPrompt(overrides: Partial<{ readonly quote: string }> = {}) {
  const quote = overrides.quote ?? PROMPT_TEXT.slice(0, 20)
  const evidence = toEvidence([
    {
      sessionId: SESSION_ID,
      promptUuid: PROMPT_UUID,
      quote,
      timestamp: TIMESTAMP,
      projectDir: PROJECT_DIR,
    },
    {
      sessionId: SESSION_ID,
      promptUuid: asRecordUuid('u2'),
      quote,
      timestamp: TIMESTAMP,
      projectDir: PROJECT_DIR,
    },
    {
      sessionId: SESSION_ID,
      promptUuid: asRecordUuid('u3'),
      quote,
      timestamp: TIMESTAMP,
      projectDir: PROJECT_DIR,
    },
  ])
  if (evidence === null) throw new Error('test fixture: toEvidence returned null')
  return {
    id: 'concise-commit-messages',
    category: 'standing-preference' as const,
    statement: 'You restate a preference for concise commit messages.',
    quantity: { count: 1, denominator: 1, unit: 'sessions' },
    span: { sessions: 1, days: 1, projects: 1 },
    evidence,
    counterCount: 0,
    falsifiedBy:
      'the corpus contains a verbose commit message with no restatement of this preference',
  }
}

function seedRevision(dbPath: string, payload: FingerprintPayload): void {
  const store = openStore({ path: dbPath })
  try {
    store.revisions.append(payload)
  } finally {
    store.close()
  }
}

/** Refusal outcomes write to stderr, never `--out` (the artifact-refusal ruling) — captured here to assert on their content. */
function captureStderr(): { readonly text: () => string; readonly restore: () => void } {
  const chunks: string[] = []
  const spy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      chunks.push(String(chunk))
      return true
    })
  return {
    text: () => chunks.join(''),
    restore: () => {
      spy.mockRestore()
    },
  }
}

describe('report first-run (CLI)', () => {
  it('no revision -> exit 1, no artifact written', async () => {
    const dbPath = makeTempDbPath()
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main(['report', 'first-run', '--db', dbPath, '--out', outPath])
    expect(code).toBe(EXIT_FATAL)
    expect(pathExists(outPath)).toBe(false)
  })

  it('valid revision, no --verify-refs -> exit 0, writes the sheet to --out', async () => {
    const dbPath = makeTempDbPath()
    // Refs cite a prompt that does not need to exist in the store for this
    // branch — refs are only checked when --verify-refs is passed. The store
    // still has no prompt table rows at all here, which is itself part of
    // what this test proves: rendering without --verify-refs never queries
    // `prompts({})`.
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [{ category: 'standing-preferences', claims: [claimCitingSeededPrompt()] }],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main(['report', 'first-run', '--db', dbPath, '--out', outPath])
    expect(code).toBe(EXIT_OK)
    expect(pathExists(outPath)).toBe(true)
  })

  /**
   * S1: a text artifact and a JSON artifact must end the SAME way — exactly
   * one trailing `\n`, not zero and not two. Before the fix, a text artifact
   * on disk ended `\n` while the same content printed to a terminal ended
   * `\n\n` (renderRenderedText's own trailing newline plus the CLI's), and a
   * JSON artifact on disk ended with NO newline at all (canonicalJson emits
   * none, and writeArtifactFile wrote the string raw). Pinned here via
   * `--out`, since that is the artifact H3's `report score` parser reads.
   */
  it('text and JSON artifacts both end in exactly one trailing newline', async () => {
    const dbPath = makeTempDbPath()
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [{ category: 'standing-preferences', claims: [claimCitingSeededPrompt()] }],
    })
    const outDir = makeTempDir('first-run-out')

    const textPath = join(outDir, 'sheet.txt')
    const textCode = await main(['report', 'first-run', '--db', dbPath, '--out', textPath])
    expect(textCode).toBe(EXIT_OK)
    const textContents = readTempFile(textPath)
    expect(textContents.endsWith('\n')).toBe(true)
    expect(textContents.endsWith('\n\n')).toBe(false)

    // --json --out is a UsageError (RULING), so this drives --json to
    // stdout instead and captures it — the artifact format check therefore
    // asserts on the SAME string `--out` would have received (S1's
    // normalization happens before either write path, per `renderFirstRun`'s
    // contract), not a separately-reasoned-about code path.
    const stdout: string[] = []
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        stdout.push(String(chunk))
        return true
      })
    let jsonCode: number
    try {
      jsonCode = await main(['report', 'first-run', '--json', '--db', dbPath])
    } finally {
      spy.mockRestore()
    }
    expect(jsonCode).toBe(EXIT_OK)
    const jsonContents = stdout.join('')
    expect(jsonContents.endsWith('\n')).toBe(true)
    expect(jsonContents.endsWith('\n\n')).toBe(false)
  })

  it('invalid claim in the store -> exit 1, whole report refused, no artifact', async () => {
    const dbPath = makeTempDbPath()
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [
        {
          category: 'standing-preferences',
          claims: [{ ...claimCitingSeededPrompt(), falsifiedBy: '' }], // invalid: empty falsifiedBy
        },
      ],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main(['report', 'first-run', '--db', dbPath, '--out', outPath])
    expect(code).toBe(EXIT_FATAL)
    expect(pathExists(outPath)).toBe(false)
  })

  it('--verify-refs with a dangling ref -> exit 3, no artifact (mandatory artifact-refusal integration test)', async () => {
    const dbPath = makeTempDbPath()
    seedPrompt(dbPath) // store has a prompt index, but no claim will match it
    const danglingEvidence = toEvidence([
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-1'),
        quote: 'a',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-2'),
        quote: 'b',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-3'),
        quote: 'c',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
    ])!
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [
        {
          category: 'standing-preferences',
          claims: [{ ...claimCitingSeededPrompt(), evidence: danglingEvidence }],
        },
      ],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main([
      'report',
      'first-run',
      '--verify-refs',
      '--db',
      dbPath,
      '--out',
      outPath,
    ])
    expect(code).toBe(EXIT_CHECK_FAILED)
    expect(pathExists(outPath)).toBe(false)
  })

  it('--verify-refs on a PARTIAL store (unfinished scan run) -> partial-store, NOT dangling-uuid (RULING 6 ordering)', async () => {
    // A scan that started and never finished. No prompt rows exist at all, so
    // if the partial-store guard did not run FIRST, every ref below would
    // resolve as `dangling-uuid` — thirty local explanations for one global
    // cause, per RULING 6. The negative assertion is the point: this test
    // pins ORDERING (run-level check before any per-ref interpretation), not
    // mere reachability of `run-invalid`.
    const dbPath = makeTempDbPath()
    const store = openStore({ path: dbPath })
    try {
      store.ingest.beginRun({ readerVersion: 'v1', argsJson: '{}' }) // never finished
    } finally {
      store.close()
    }
    const danglingEvidence = toEvidence([
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-1'),
        quote: 'a',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-2'),
        quote: 'b',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
      {
        sessionId: SESSION_ID,
        promptUuid: asRecordUuid('does-not-exist-3'),
        quote: 'c',
        timestamp: TIMESTAMP,
        projectDir: PROJECT_DIR,
      },
    ])!
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [
        {
          category: 'standing-preferences',
          claims: [{ ...claimCitingSeededPrompt(), evidence: danglingEvidence }],
        },
      ],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const stderr = captureStderr()
    let code: number
    try {
      code = await main(['report', 'first-run', '--verify-refs', '--db', dbPath, '--out', outPath])
    } finally {
      stderr.restore()
    }
    expect(code).toBe(EXIT_CHECK_FAILED)
    expect(pathExists(outPath)).toBe(false)
    expect(stderr.text()).toContain('partial-store')
    // The ordering pin: a partial store must never be diagnosed per-ref.
    expect(stderr.text()).not.toContain('dangling-uuid')
  })

  it('--verify-refs on an EMPTY corpus -> empty-corpus run-invalidity', async () => {
    const dbPath = makeTempDbPath() // never seeded: openStore alone creates an empty, fully-migrated store
    const store = openStore({ path: dbPath })
    store.close()
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [{ category: 'standing-preferences', claims: [claimCitingSeededPrompt()] }],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const stderr = captureStderr()
    let code: number
    try {
      code = await main(['report', 'first-run', '--verify-refs', '--db', dbPath, '--out', outPath])
    } finally {
      stderr.restore()
    }
    expect(code).toBe(EXIT_CHECK_FAILED)
    expect(pathExists(outPath)).toBe(false)
    expect(stderr.text()).toContain('empty-corpus')
  })

  it('--verify-refs with a matching ref -> exit 0, artifact written', async () => {
    const dbPath = makeTempDbPath()
    seedPrompt(dbPath)
    const quote = PROMPT_TEXT.slice(0, 20)
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [
        {
          category: 'standing-preferences',
          claims: [
            {
              ...claimCitingSeededPrompt({ quote }),
            },
          ],
        },
      ],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main([
      'report',
      'first-run',
      '--verify-refs',
      '--db',
      dbPath,
      '--out',
      outPath,
    ])
    expect(code).toBe(EXIT_OK)
    expect(pathExists(outPath)).toBe(true)
  })

  /**
   * N1: the sheet header's `payload sha256` must be provably the hash of the
   * SAME bytes `RevisionStore.head()` returns, computed independently here —
   * not merely present as a header line, and not a value that could be a
   * constant. A constant satisfies "the sheet has a sha256 line" vacuously
   * and would make every revision, of any payload, print the same hash.
   * Asserting two DIFFERENT payloads produce two DIFFERENT written hashes is
   * what rules that out — a same-revision check that cannot fail is not a
   * check.
   */
  it('payload sha256 in the artifact matches an independently computed hash of head.payloadBytes, and differs across payloads', async () => {
    const dbPath = makeTempDbPath()
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [{ category: 'standing-preferences', claims: [claimCitingSeededPrompt()] }],
    })

    const store = openStore({ path: dbPath })
    const head = store.revisions.head()
    store.close()
    if (head === null) throw new Error('test fixture: revision not found after seeding')
    const expectedSha = createHash('sha256').update(head.payloadBytes).digest('hex')

    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')
    const code = await main(['report', 'first-run', '--db', dbPath, '--out', outPath])
    expect(code).toBe(EXIT_OK)
    const contents = readTempFile(outPath)
    expect(contents).toContain(`payload sha256:    ${expectedSha}`)

    // A second, DIFFERENT payload must produce a DIFFERENT hash — the
    // assertion that rules out a hardcoded constant.
    const dbPath2 = makeTempDbPath()
    seedRevision(dbPath2, {
      schemaVersion: 1,
      asOf: '2026-08-02', // different asOf -> different serialized bytes
      extractorVersion: 'sp-v2',
      categories: [{ category: 'standing-preferences', claims: [claimCitingSeededPrompt()] }],
    })
    const store2 = openStore({ path: dbPath2 })
    const head2 = store2.revisions.head()
    store2.close()
    if (head2 === null) throw new Error('test fixture: second revision not found after seeding')
    const expectedSha2 = createHash('sha256').update(head2.payloadBytes).digest('hex')

    expect(expectedSha2).not.toBe(expectedSha)

    const outPath2 = join(outDir, 'sheet2.txt')
    const code2 = await main(['report', 'first-run', '--db', dbPath2, '--out', outPath2])
    expect(code2).toBe(EXIT_OK)
    const contents2 = readTempFile(outPath2)
    expect(contents2).toContain(`payload sha256:    ${expectedSha2}`)
    expect(contents2).not.toContain(expectedSha)
  })

  it('--json with --out is a UsageError -> exit 2, before any store opens', async () => {
    const dbPath = makeTempDbPath() // never created — this must fail before openStore
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.json')

    const code = await main(['report', 'first-run', '--json', '--out', outPath, '--db', dbPath])
    expect(code).toBe(EXIT_USAGE)
    expect(pathExists(outPath)).toBe(false)
    expect(pathExists(dbPath)).toBe(false)
  })

  it('--blind never leaks evidence quotes into the written artifact', async () => {
    const dbPath = makeTempDbPath()
    seedPrompt(dbPath)
    const quote = PROMPT_TEXT.slice(0, 20)
    seedRevision(dbPath, {
      schemaVersion: 1,
      asOf: '2026-08-01',
      extractorVersion: 'sp-v1',
      categories: [
        { category: 'standing-preferences', claims: [claimCitingSeededPrompt({ quote })] },
      ],
    })
    const outDir = makeTempDir('first-run-out')
    const outPath = join(outDir, 'sheet.txt')

    const code = await main(['report', 'first-run', '--blind', '--db', dbPath, '--out', outPath])
    expect(code).toBe(EXIT_OK)
    const contents = readTempFile(outPath)
    expect(contents).not.toContain(quote)
    expect(contents).not.toContain('falsifiedBy')
  })
})
