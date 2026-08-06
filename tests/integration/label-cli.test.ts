import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as dbModule from '../../src/store/db.ts'
import { openStore } from '../../src/store/db.ts'
import { scanCorpus } from '../../src/corpus/normalize.ts'
import { runScan, type ScanDeps, type ScanSink } from '../../src/app/scan.ts'
import { READER_VERSION, buildArgsJson } from '../../src/app/reader-version.ts'
import * as loggingModule from '../../src/domain/logging.ts'
import { silentLogger, type Logger, type LogFields } from '../../src/domain/logging.ts'
import {
  DEFAULT_CONCURRENCY,
  EXIT_CHECK_FAILED,
  EXIT_OK,
  asLabelSetId,
} from '../../src/domain/index.ts'
import type { ScanOptions } from '../../src/domain/corpus.ts'
import { fixturePath } from '../helpers/fixtures.ts'
import {
  makeDirAt,
  makeTempDbPath,
  makeTempDir,
  withUnreadableDir,
  writeTempFileIn,
} from '../helpers/tmp.ts'
import { readFileBytes } from '../../src/corpus/fs.ts'
import { runLabel } from '../../src/cli/label.ts'

/**
 * Integration coverage for `label sample`'s CLI wiring: real SQLite, a real
 * `--full` scan, and `runLabel` end to end through `writeArtifactFile`.
 *
 * `--full` matters specifically because it is what makes this suite's gate
 * meaningful: under a DEFAULT scan, depth-3/5 files never reach `prompts` at
 * all (only 1 of 3 files parses in `fixtures/corpus/nested-depths/` — see
 * `corpus-cli.test.ts`'s "filesParsed < filesSeen" test), so a sampler with
 * no depth filter would pass trivially, for the wrong reason. `--full`
 * parses every depth, which is exactly the case spec:266 mandates for M0's
 * report and exactly the case `SAMPLE_PROMPT_FILTER`'s `depth1Only: true`
 * (src/label/sample.ts) exists to guard.
 */

const NESTED_ROOT = fixturePath('corpus', 'nested-depths')

function fullScanOpts(root: string): ScanOptions {
  return { root, parseSubagents: true, concurrency: DEFAULT_CONCURRENCY }
}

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

/** Builds a store at a fresh temp path, fully scanned over `root`. */
async function buildFullyScannedStore(root: string): Promise<{ readonly dbPath: string }> {
  const dbPath = makeTempDbPath('label-cli')
  const store = openStore({ path: dbPath })
  try {
    const options = fullScanOpts(root)
    await runScan(depsFor(store, options), options)
  } finally {
    store.close()
  }
  return { dbPath }
}

/**
 * A hand-built corpus tree, distinct from `fixtures/corpus/nested-depths/`
 * (frozen, not writable here) but reproducing exactly the property that
 * fixture's own doc comment names: a depth-3 record that is indistinguishable
 * from a real depth-1 human prompt by every field `human: 'only'`/
 * `finalPathOnly` read (same `promptSource: "typed"`, `origin.kind: "human"`,
 * string content).
 *
 * `fixtures/corpus/nested-depths/` gives every file the SAME `sessionId`
 * (`"s-depth"`) — correct for the schema-layer tests it was built for
 * (`tests/integration/fixtures.test.ts`), which never touch the store, but
 * fatal for a store round-trip: `loadSession`'s delete-then-reinsert is keyed
 * on `session_id` (db.ts, `deleteSession.run(bundle.sessionId)`), so loading
 * three bundles that all claim session `"s-depth"` deletes the first two
 * bundles' prompts via `ON DELETE CASCADE` the moment the third loads — only
 * the LAST-settled bundle's prompt ever survives into `prompts`, regardless
 * of what `depth1Only` does. A real corpus never hits this: ADR-0003's
 * session id is the transcript file's own basename, so a depth-1 session and
 * its depth-3/5 subagent transcripts are, in the real world, different
 * session ids by construction (see `tests/integration/store-ingest.test.ts`'s
 * `s1`/`s1-sub-a`/`s1-sub-b`, which is the pattern this tree follows). This
 * tree gives each depth its own session id for exactly that reason — without
 * it, the tripwire assertion below would pass even with `depth1Only` deleted
 * from `PromptFilter`, for a reason that has nothing to do with depth gating.
 */
function buildTripwireTree(): { readonly root: string } {
  const root = makeTempDir('label-cli-tripwire')
  const userRecord = (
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
    `${userRecord('s-depth1', '00000000-0000-4000-8000-000000001001', 'a real depth-1 human prompt', false)}\n`,
  )
  writeTempFileIn(
    root,
    'proj/s-depth1/subagents/agent-outer.jsonl',
    `${userRecord('s-depth3', '00000000-0000-4000-8000-000000001002', 'TRIPWIRE-SUBAGENT-PROMPT', true)}\n`,
  )
  return { root }
}

function captureStdout(): { readonly text: () => string; readonly restore: () => void } {
  const chunks: string[] = []
  const spy = vi
    .spyOn(process.stdout, 'write')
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

/** Mirrors `captureStdout`, for the refusal path's stderr diagnosis. */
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

describe('label sample — partial-store refusal (ateam-bk8)', () => {
  /**
   * A fully scanned store with one extra `beginRun` that never finishes —
   * exactly what `runScan`'s abort path leaves behind (app/scan.ts PROPERTY
   * 2). The FINISHED scan comes first deliberately: that is the store whose
   * `lastScanRunId` reads healthy while its contents are a crashed run's, and
   * it is the case a guard written against the check-8 fence would miss.
   */
  async function buildPartiallyScannedStore(root: string): Promise<{ readonly dbPath: string }> {
    const { dbPath } = await buildFullyScannedStore(root)
    const store = openStore({ path: dbPath })
    try {
      store.ingest.beginRun({ readerVersion: READER_VERSION, argsJson: '{}' })
    } finally {
      store.close()
    }
    return { dbPath }
  }

  it('writes NO artifact, creates NO label set, and exits 3', async () => {
    const { dbPath } = await buildPartiallyScannedStore(NESTED_ROOT)
    const outPath = join(makeTempDir('label-cli-refused'), 'sample.json')
    const stdout = captureStdout()
    const stderr = captureStderr()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '5',
        '--seed',
        '1',
        '--out',
        outPath,
      ])

      expect(code).toBe(EXIT_CHECK_FAILED)

      // THE PROPERTY THAT MATTERS: no file on disk. An artifact that exists is
      // an artifact that can be hand-labeled by mistake, which is the entire
      // cost this refusal exists to avoid.
      expect(() => readFileBytes(outPath)).toThrow()
      // ...and no sibling meta file either.
      expect(() => readFileBytes(`${outPath}.meta.json`)).toThrow()

      // Nothing recorded in the store.
      const store = openStore({ path: dbPath, readonly: true })
      try {
        expect(store.labels.sampleItems(asLabelSetId(1))).toHaveLength(0)
      } finally {
        store.close()
      }

      // The diagnosis goes to stderr, and stdout stays empty — a pipeline
      // capturing stdout must not receive prose where a path used to be.
      expect(stderr.text()).toContain('REFUSING TO DRAW')
      expect(stdout.text()).toBe('')
    } finally {
      stderr.restore()
      stdout.restore()
    }
  })

  it('--no-store is refused too, leaving no artifact behind', async () => {
    // `--no-store` skips the store record, not the pool check. The artifact it
    // would write is exactly as labelable as a recorded one.
    const { dbPath } = await buildPartiallyScannedStore(NESTED_ROOT)
    const outPath = join(makeTempDir('label-cli-refused-nostore'), 'sample.json')
    const stdout = captureStdout()
    const stderr = captureStderr()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '5',
        '--seed',
        '1',
        '--out',
        outPath,
        '--no-store',
      ])

      expect(code).toBe(EXIT_CHECK_FAILED)
      expect(() => readFileBytes(outPath)).toThrow()
    } finally {
      stderr.restore()
      stdout.restore()
    }
  })

  it('a clean store still draws and exits 0, with pool provenance in the meta file', async () => {
    // The control, plus the provenance half of ateam-bk8: without this, a
    // refusal that fired unconditionally would pass both tests above and
    // `label sample` would never draw again.
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const outPath = join(makeTempDir('label-cli-clean'), 'sample.json')
    const stdout = captureStdout()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '5',
        '--seed',
        '1',
        '--out',
        outPath,
      ])
      expect(code).toBe(EXIT_OK)

      const meta = JSON.parse(readFileBytes(`${outPath}.meta.json`).toString('utf8')) as {
        pool: Record<string, number>
      }
      // Real numbers from a real scan, not a fixture literal: the pool must
      // describe the store that actually produced the draw.
      expect(meta.pool.unfinishedScanRuns).toBe(0)
      expect(meta.pool.filesSeen).toBeGreaterThan(0)
      expect(meta.pool.projects).toBeGreaterThan(0)
    } finally {
      stdout.restore()
    }
  })
})

describe('label sample — CLI wiring (ateam-cim.35)', () => {
  it('draws, writes --out, prints a label set id, and exits EXIT_OK', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const outPath = join(makeTempDir('label-cli-out'), 'sample.json')
    const stdout = captureStdout()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '5',
        '--seed',
        '1',
        '--out',
        outPath,
      ])
      expect(code).toBe(EXIT_OK)
      expect(stdout.text()).toMatch(/label set id \d+/)
      expect(stdout.text()).toContain(outPath)

      const written = readFileBytes(outPath).toString('utf8')
      const parsed = JSON.parse(written) as { items: readonly { text: string }[] }
      expect(Array.isArray(parsed.items)).toBe(true)
    } finally {
      stdout.restore()
    }
  })

  it('--no-store draws and writes without ever calling LabelApi.createSample or printing an id', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const outPath = join(makeTempDir('label-cli-out'), 'sample.json')
    const stdout = captureStdout()
    try {
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '3',
        '--seed',
        '2',
        '--out',
        outPath,
        '--no-store',
      ])
      expect(code).toBe(EXIT_OK)
      expect(stdout.text()).not.toMatch(/label set id/)
      expect(readFileBytes(outPath).toString('utf8').length).toBeGreaterThan(0)
    } finally {
      stdout.restore()
    }
  })

  it('two draws with the same --seed write byte-identical files, even though each is stored under a new label set id', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const outA = join(makeTempDir('label-cli-out'), 'a.json')
    const outB = join(makeTempDir('label-cli-out'), 'b.json')
    const stdout = captureStdout()
    try {
      const codeA = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '4',
        '--seed',
        '99',
        '--out',
        outA,
      ])
      const codeB = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '4',
        '--seed',
        '99',
        '--out',
        outB,
      ])
      expect(codeA).toBe(EXIT_OK)
      expect(codeB).toBe(EXIT_OK)

      const bytesA = readFileBytes(outA).toString('utf8')
      const bytesB = readFileBytes(outB).toString('utf8')
      expect(bytesA).toBe(bytesB)
      expect(bytesA).not.toContain('"id"')
    } finally {
      stdout.restore()
    }
  })

  /**
   * THE GATE (task brief's acceptance test): under `--full`, a depth-3
   * subagent transcript's record enters `prompts`, and it is indistinguishable
   * from a real depth-1 human prompt by every field `human: 'only'`/
   * `finalPathOnly` read (`buildTripwireTree`'s doc comment explains why this tree, not the
   * frozen `fixtures/corpus/nested-depths/`, is what proves this end to end
   * through a real store). Through the full `label sample` CLI path, against a
   * REAL `--full`-scanned SQLite store, the tripwire string must never appear
   * in a drawn sample — proving `depth1Only: true` on `SAMPLE_PROMPT_FILTER`
   * (src/label/sample.ts) and the `is_depth1` clause in `prompts()`
   * (src/store/db.ts) both actually run.
   */
  it('TRIPWIRE-SUBAGENT-PROMPT never appears in a sample drawn from a --full scan', async () => {
    const { root } = buildTripwireTree()
    const { dbPath } = await buildFullyScannedStore(root)
    const outPath = join(makeTempDir('label-cli-out'), 'tripwire.json')
    const stdout = captureStdout()
    try {
      // n large enough to draw the whole small population, so absence here
      // is not a coincidence of a small n missing the one tripwire record.
      const code = await runLabel([
        'sample',
        '--db',
        dbPath,
        '--n',
        '1000',
        '--seed',
        '1',
        '--out',
        outPath,
      ])
      expect(code).toBe(EXIT_OK)

      const written = readFileBytes(outPath).toString('utf8')
      expect(written).not.toContain('TRIPWIRE-SUBAGENT-PROMPT')

      const parsed = JSON.parse(written) as { items: readonly { text: string }[] }
      // The draw actually returned the depth-1 prompt — proving absence above
      // is depth-gating, not the whole population coming back empty.
      expect(parsed.items.length).toBeGreaterThan(0)
      expect(parsed.items.some((item) => item.text === 'a real depth-1 human prompt')).toBe(true)
    } finally {
      stdout.restore()
    }
  })

  /**
   * Confirms the tripwire record really would pass `human: 'only'`/
   * `finalPathOnly` in isolation — otherwise the test above would trivially
   * pass for the wrong reason (the filter rejecting it on some OTHER field,
   * not depth gating). Same idiom as `tests/integration/fixtures.test.ts`'s
   * identical check at the schema layer.
   */
  it('the tripwire record would pass human: only + finalPathOnly if depth1Only were dropped', async () => {
    const { root } = buildTripwireTree()
    const { dbPath } = await buildFullyScannedStore(root)
    const store = openStore({ path: dbPath, readonly: true })
    try {
      const withoutDepthGate = store.query.prompts({ human: 'only', finalPathOnly: true })
      expect(withoutDepthGate.some((p) => p.text === 'TRIPWIRE-SUBAGENT-PROMPT')).toBe(true)
    } finally {
      store.close()
    }
  })

  /**
   * ateam-cim.43: the sibling `--out.meta.json` file that recovers the label
   * set id after the operator's terminal is gone. `readFileBytes` throwing on
   * a missing path (`src/corpus/fs.ts`'s `openSync(path, 'r')`) is what makes
   * the absence assertions below actual assertions, not silent no-ops.
   */
  describe('label sample — meta file (ateam-cim.43)', () => {
    it('writes a meta file beside --out whose labelSetId matches the id printed on stdout', async () => {
      // Kills: meta written with a stale/wrong id, or the printed id and the
      // meta's labelSetId diverging (e.g. reading persist()'s result twice,
      // or hardcoding a value instead of using the real return).
      const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
      const outPath = join(makeTempDir('label-cli-meta'), 'sample.json')
      const stdout = captureStdout()
      try {
        const code = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '5',
          '--seed',
          '1',
          '--out',
          outPath,
        ])
        expect(code).toBe(EXIT_OK)

        const printed = stdout.text()
        const match = /label set id (\d+)/.exec(printed)
        expect(match).not.toBeNull()
        const printedId = Number(match?.[1])

        const metaRaw = readFileBytes(`${outPath}.meta.json`).toString('utf8')
        const meta = JSON.parse(metaRaw) as {
          schemaVersion: number
          labelSetId: number
          dbPath: string
          artifactPath: string
        }
        expect(meta.labelSetId).toBe(printedId)
        expect(meta.schemaVersion).toBe(1)
        expect(meta.dbPath).toBe(dbPath)
        expect(meta.artifactPath).toBe(outPath)
      } finally {
        stdout.restore()
      }
    })

    it('--no-store writes NO meta file at all', async () => {
      // Kills: writing a meta file with `labelSetId: null` (or any meta file)
      // under --no-store. Asserting absence, not shape, is the point — a
      // null-id meta is a trap for a future `label report --in` reader.
      const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
      const outPath = join(makeTempDir('label-cli-meta'), 'sample.json')
      const stdout = captureStdout()
      try {
        const code = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '3',
          '--seed',
          '2',
          '--out',
          outPath,
          '--no-store',
        ])
        expect(code).toBe(EXIT_OK)
        expect(() => readFileBytes(`${outPath}.meta.json`)).toThrow()
      } finally {
        stdout.restore()
      }
    })

    it('two same-seed draws write byte-identical artifacts while their metas differ in labelSetId', async () => {
      // Kills: folding the label set id into the artifact bytes (breaking
      // criterion 3), and any meta implementation that is byte-identical
      // across draws (which would mean the id never actually made it in).
      const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
      const outA = join(makeTempDir('label-cli-meta'), 'a.json')
      const outB = join(makeTempDir('label-cli-meta'), 'b.json')
      const stdout = captureStdout()
      try {
        const codeA = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '4',
          '--seed',
          '99',
          '--out',
          outA,
        ])
        const codeB = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '4',
          '--seed',
          '99',
          '--out',
          outB,
        ])
        expect(codeA).toBe(EXIT_OK)
        expect(codeB).toBe(EXIT_OK)

        const bytesA = readFileBytes(outA).toString('utf8')
        const bytesB = readFileBytes(outB).toString('utf8')
        expect(bytesA).toBe(bytesB)
        expect(bytesA).not.toContain('"id"')

        const metaA = JSON.parse(readFileBytes(`${outA}.meta.json`).toString('utf8')) as {
          labelSetId: number
        }
        const metaB = JSON.parse(readFileBytes(`${outB}.meta.json`).toString('utf8')) as {
          labelSetId: number
        }
        expect(metaA.labelSetId).not.toBe(metaB.labelSetId)
      } finally {
        stdout.restore()
      }
    })

    it('artifactSha256 equals the sha256 of the bytes actually written to --out', async () => {
      // Kills: hashing a re-serialization of spec/items instead of the exact
      // bytes writeArtifactFile wrote — the "agree by construction, stop
      // detecting drift" defect machine-pass.ts's sampleSha256 doc comment
      // warns about.
      const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
      const outPath = join(makeTempDir('label-cli-meta'), 'sample.json')
      const stdout = captureStdout()
      try {
        const code = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '5',
          '--seed',
          '1',
          '--out',
          outPath,
        ])
        expect(code).toBe(EXIT_OK)

        const artifactBytes = readFileBytes(outPath).toString('utf8')
        const expectedSha = createHash('sha256').update(artifactBytes, 'utf8').digest('hex')

        const meta = JSON.parse(readFileBytes(`${outPath}.meta.json`).toString('utf8')) as {
          artifactSha256: string
        }
        expect(meta.artifactSha256).toBe(expectedSha)
      } finally {
        stdout.restore()
      }
    })

    it('a meta write failure does not fail the command: the label set is still persisted and a warning is logged', async () => {
      // Kills: throwing on a failed meta write — the exact defect that would
      // make an operator re-run `label sample` and silently split the corpus
      // across a second label set (label_sets has no UNIQUE on seed/n/strategy).
      //
      // The meta path (`${options.out}.meta.json`) always sits beside --out,
      // so a directory-permission trick (like the unwritable-directory test
      // below) would take down BOTH writes at once and prove nothing about
      // meta-write-failure specifically. Instead, a DIRECTORY is pre-created
      // at exactly the meta path: `--out` itself is an ordinary file in a
      // writable directory and succeeds, while `writeArtifactFile(metaPath,
      // ...)`'s `writeFileSync` hits EISDIR — a path collision, not a
      // permissions problem — isolating the failure to the meta write alone.
      const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
      const outDir = makeTempDir('label-cli-meta-unwritable')
      const outPath = join(outDir, 'sample.json')
      makeDirAt(`${outPath}.meta.json`)

      const warnings: LogFields[] = []
      const recordingLogger: Logger = {
        debug: () => undefined,
        info: () => undefined,
        warn: (_message, fields) => {
          warnings.push(fields ?? {})
        },
        error: () => undefined,
        child: () => recordingLogger,
      }
      const spy = vi.spyOn(loggingModule, 'createLogger').mockReturnValue(recordingLogger)

      const stdout = captureStdout()
      try {
        const code = await runLabel([
          'sample',
          '--db',
          dbPath,
          '--n',
          '5',
          '--seed',
          '1',
          '--out',
          outPath,
        ])

        expect(code).toBe(EXIT_OK)
        expect(readFileBytes(outPath).toString('utf8').length).toBeGreaterThan(0)
        // FILTERED BY PATH, NOT A BARE `warnings.length > 0`. `runSampleDraw`
        // already warns 'sample population smaller than requested' on every
        // draw in this file (the nested-depths fixture yields 1 item against
        // `--n 5`), so `warnings` is non-empty BEFORE the meta write is even
        // attempted. A bare length check therefore passes with the
        // `logger.warn` below deleted entirely — verified: the whole suite
        // stays green when the catch block silently swallows. That is
        // mechanism 1 of the phase-3.2 census (something asserts less than
        // its name implies), on the one assertion covering the only
        // operator-facing signal this failure path emits.
        expect(warnings.filter((fields) => fields.path === `${outPath}.meta.json`)).toHaveLength(1)

        const store = openStore({ path: dbPath, readonly: true })
        try {
          expect(store.labels.sampleItems(asLabelSetId(1))).not.toHaveLength(0)
        } finally {
          store.close()
        }
      } finally {
        stdout.restore()
        spy.mockRestore()
      }
    })
  })

  /**
   * THE REGRESSION TEST (task brief): an unwritable `--out` must leave the
   * store with NO label set — proving `runLabel` writes the artifact BEFORE
   * calling `result.persist()` (src/cli/label.ts's ORDER MATTERS comment).
   * Before the fix, `runSampleDraw` persisted internally and THEN the CLI
   * wrote `--out`; a failed write left an orphaned label set the operator was
   * never told the id of. Making the `--out` directory unwritable (chmod
   * 0o000, via `withUnreadableDir` — despite its name this denies write/
   * execute too, not just read; confirmed empirically) forces `writeFileSync`
   * inside `writeArtifactFile` to throw EACCES, synchronously, before
   * `result.persist()` is ever reached.
   */
  it('an unwritable --out directory throws and leaves the store with NO label set recorded', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const outDir = makeTempDir('label-cli-unwritable-out')
    const outPath = join(outDir, 'sample.json')

    // `runLabel` is `async`, so a throw inside it — even one raised before its
    // first `await`, as `writeArtifactFile`'s EACCES is here — never escapes
    // synchronously to a caller; it settles the returned promise instead.
    // `withUnreadableDir`'s `body` is synchronous (`() => void`), so the
    // rejection is captured into `failure` HERE, inside `body`, while the
    // directory is still unreadable, and asserted on OUTSIDE — after
    // `withUnreadableDir`'s own `finally` has restored permissions. That
    // ordering is safe because the rejection already happened synchronously
    // (before `runLabel`'s first `await`) by the time `body` returns; nothing
    // about awaiting it later depends on the directory still being locked
    // down.
    let failure: Promise<number> | undefined
    const ran = withUnreadableDir(outDir, () => {
      failure = runLabel(['sample', '--db', dbPath, '--n', '5', '--seed', '1', '--out', outPath])
    })
    if (!ran) return // root user / permission-bit-ignoring filesystem — nothing to test.
    await expect(failure).rejects.toThrow()

    // The throw happened INSIDE writeArtifactFile, before any persist() call
    // — confirmed here by checking the store recorded nothing. label set ids
    // are assigned sequentially starting at 1 (LabelApi.createSample's doc
    // comment), so if persist() had run even once, sampleItems(1) would be
    // non-empty. `openStore` a SECOND time (rather than reusing a handle) so
    // this reads back exactly what's on disk, not anything an in-memory
    // handle might report.
    const store = openStore({ path: dbPath, readonly: true })
    try {
      expect(store.labels.sampleItems(asLabelSetId(1))).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe('label sample — usage errors exit before any store opens', () => {
  it('an unknown label subcommand is EXIT_USAGE without calling openStore', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    try {
      await expect(runLabel(['not-a-subcommand'])).rejects.toThrow()
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('a missing --n is EXIT_USAGE without calling openStore', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    try {
      await expect(
        runLabel(['sample', '--seed', '1', '--out', join(makeTempDir('label-cli-out'), 'x.json')]),
      ).rejects.toThrow()
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('a non-integer --seed is EXIT_USAGE without calling openStore', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    try {
      await expect(
        runLabel([
          'sample',
          '--n',
          '5',
          '--seed',
          'not-a-number',
          '--out',
          join(makeTempDir('label-cli-out'), 'x.json'),
        ]),
      ).rejects.toThrow()
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
