import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as dbModule from '../../src/store/db.ts'
import { openStore } from '../../src/store/db.ts'
import { scanCorpus } from '../../src/corpus/normalize.ts'
import { runScan, type ScanDeps, type ScanSink } from '../../src/app/scan.ts'
import { READER_VERSION, buildArgsJson } from '../../src/app/reader-version.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import { DEFAULT_CONCURRENCY, EXIT_OK, EXIT_USAGE, asLabelSetId } from '../../src/domain/index.ts'
import type { ScanOptions } from '../../src/domain/corpus.ts'
import { fixturePath } from '../helpers/fixtures.ts'
import { makeTempDbPath, makeTempDir, writeTempFileIn } from '../helpers/tmp.ts'
import { runLabel } from '../../src/cli/label.ts'

/**
 * Integration coverage for `label review`'s CLI wiring (ateam-cim.39, Package
 * A). Real SQLite, a real `--full` scan, a real sample drawn through `label
 * sample`, and — for the interactive cases — a real `node:readline/promises`
 * interface over a `PassThrough` standing in for a terminal, exercised through
 * `runLabel` exactly as `label-cli.test.ts` exercises `label sample`.
 *
 * `label review` reads `process.stdin` directly (`src/cli/label.ts`'s TTY
 * guard and `src/cli/review-tty.ts`'s adapter both do), so every test here
 * swaps `process.stdin` for the duration of one invocation and restores it
 * afterward — mirroring `corpus-cli.test.ts`'s `withStdin`/`ttyStdin`/
 * `pipedStdin` helpers, which that file's own doc comment (:441-457) records
 * as load-bearing: an earlier version of an analogous guard test used an
 * empty-but-readable stream and stayed green at 20/20 even with the guard it
 * was meant to test deleted entirely.
 */

const NESTED_ROOT = fixturePath('corpus', 'nested-depths')

/**
 * A hand-built corpus tree with `count` distinct depth-1 human prompts, each
 * in its own session so a store round-trip keeps all of them (same reasoning
 * as `label-cli.test.ts`'s `buildTripwireTree`: `loadSession`'s
 * delete-then-reinsert is keyed on `session_id`, so records sharing one id
 * would collapse to whichever bundle settles last).
 *
 * `fixtures/corpus/nested-depths/` (the frozen fixture `NESTED_ROOT` points
 * at) contains exactly ONE depth-1 human prompt — enough for tests that only
 * need a non-empty label set, but not enough for the interactive/EOF tests
 * below, which need to walk through more than one item to prove resumability
 * and partial-persistence. Hence this second builder.
 */
function buildMultiPromptTree(count: number): { readonly root: string } {
  const root = makeTempDir('label-review-cli-multi')
  for (let i = 0; i < count; i += 1) {
    const sessionId = `s-review-${String(i)}`
    const uuid = `00000000-0000-4000-8000-0000d000${i.toString().padStart(4, '0')}`
    const record = JSON.stringify({
      type: 'user',
      uuid,
      parentUuid: null,
      sessionId,
      timestamp: '2026-08-01T00:00:00.000Z',
      cwd: '/home/fixture/proj',
      promptSource: 'typed',
      origin: { kind: 'human' },
      message: { role: 'user', content: `review fixture prompt ${String(i)}` },
    })
    writeTempFileIn(root, `proj/${sessionId}.jsonl`, `${record}\n`)
  }
  return { root }
}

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
  const dbPath = makeTempDbPath('label-review-cli')
  const store = openStore({ path: dbPath })
  try {
    const options = fullScanOpts(root)
    await runScan(depsFor(store, options), options)
  } finally {
    store.close()
  }
  return { dbPath }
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

/**
 * Replaces `process.stdin` for the duration of `body`, then restores the
 * original descriptor. Same mechanism as `corpus-cli.test.ts`'s `withStdin` —
 * `isTTY` is normally read-only-by-convention, set once at Node startup, so
 * tests must force it via `Object.defineProperty` on a stand-in stream rather
 * than on the real descriptor.
 */
function withStdin<T>(stream: NodeJS.ReadStream, body: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true })
  return body().finally(() => {
    if (original !== undefined) Object.defineProperty(process, 'stdin', original)
  })
}

/**
 * A `PassThrough` standing in for piped stdin, with `isTTY` left unset (the
 * pipe/redirect state) — the ONE property that distinguishes it from
 * `ttyStdin()` below. Deliberately NOT `Readable.from([Buffer.from(text)])`:
 * that emits a SINGLE chunk and ends immediately, and `node:readline`'s
 * `'close'` fires once that one chunk is consumed — so at most one line is
 * ever answerable before every subsequent `question()` is aborted. Since
 * `upsertLabel` (`label/review.ts:207`) needs at least two answers for one
 * item (`isFeedback` + `notes`), a single-chunk fixture can NEVER write a
 * row, so `expect(rows).toHaveLength(0)` against it is true whether the
 * non-TTY guard exists or not — a mutant that deletes the guard and lets the
 * session run against this stdin still passes, because the fixture itself
 * cannot produce a row. Feeding lines across ticks via `feedLinesThenEnd`
 * (same mechanism `ttyStdin()`'s sessions use) makes the stream CAPABLE of
 * writing a row, which is what gives the guard test's row-count assertion
 * teeth: verified by mutation below.
 */
function pipedStdin(): NodeJS.ReadStream {
  return new PassThrough() as unknown as NodeJS.ReadStream
}

/**
 * An interactive terminal stand-in: `isTTY: true`, backed by a `PassThrough`
 * a test can `.write()` lines into (simulating keystrokes) and `.end()`
 * (simulating Ctrl-D / EOF). Output is swallowed rather than left connected
 * to the real terminal — `label review`'s prompts/banners go to
 * `process.stdout`, which tests capture separately via `captureStdout`.
 *
 * Unlike `corpus-cli.test.ts`'s `ttyStdin` (which deliberately never ends, to
 * prove a guard that must never read from it), sessions here DO write and end
 * the stream, because these tests exercise the review loop itself, not just
 * the guard in front of it.
 */
function ttyStdin(): NodeJS.ReadStream {
  const stream = new PassThrough() as unknown as NodeJS.ReadStream
  Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
  return stream
}

/** Draws a real sample via the full `label sample` CLI path and returns its label set id. */
async function drawSample(
  dbPath: string,
  opts: { readonly n: number; readonly seed: number },
): Promise<{ readonly labelSetId: number }> {
  const outPath = join(makeTempDir('label-review-cli-sample'), 'sample.json')
  const stdout = captureStdout()
  try {
    const code = await runLabel([
      'sample',
      '--db',
      dbPath,
      '--n',
      String(opts.n),
      '--seed',
      String(opts.seed),
      '--out',
      outPath,
    ])
    expect(code).toBe(EXIT_OK)
    const match = /label set id (\d+)/.exec(stdout.text())
    if (match === null) throw new Error('label sample did not print a label set id')
    return { labelSetId: Number(match[1]) }
  } finally {
    stdout.restore()
  }
}

/**
 * Writes each line to `stream` followed by `\n`, one at a time via
 * `setImmediate` so readline sees them as separate answers, then ends the
 * stream once every line has drained — the ONLY place this helper (or its
 * caller) closes `stream`, so a scheduled write can never race a scheduled
 * `end()`.
 */
function feedLinesThenEnd(stream: NodeJS.ReadStream, lines: readonly string[]): void {
  let index = 0
  const passThrough = stream as unknown as PassThrough
  const step = (): void => {
    const line = lines[index]
    if (line === undefined) {
      passThrough.end()
      return
    }
    passThrough.write(`${line}\n`)
    index += 1
    setImmediate(step)
  }
  setImmediate(step)
}

describe('label review — CLI wiring (ateam-cim.39)', () => {
  it('piped (non-TTY) stdin exits EXIT_USAGE and writes no label row', async () => {
    const { root } = buildMultiPromptTree(1)
    const { dbPath } = await buildFullyScannedStore(root)
    const { labelSetId } = await drawSample(dbPath, { n: 1, seed: 1 })
    const stdin = pipedStdin()
    const stderr = captureStderr()
    // A COMPLETE item's worth of answers — isFeedback (y) plus every
    // sub-prompt `collectLabelValues` then asks (tier, crossProject,
    // dimension, polarity) plus notes — fed across ticks exactly like
    // `ttyStdin()`'s interactive sessions. This is what makes the fixture
    // CAPABLE of reaching `upsertLabel` (`label/review.ts:207`): a stream
    // that can supply only one answer before closing can never produce a row
    // regardless of whether the guard exists, which would make the row-count
    // assertion below vacuous (verified by mutation — see this test's
    // sibling assertion comment).
    feedLinesThenEnd(stdin, ['y', 'executable', 'y', 'process', 'standing', 'irrelevant notes'])
    try {
      const code = await withStdin(stdin, () =>
        runLabel(['review', '--db', dbPath, '--label-set', String(labelSetId)]),
      )
      expect(code).toBe(EXIT_USAGE)
      expect(stderr.text()).toMatch(/label review/)
    } finally {
      stderr.restore()
    }

    // BOTH assertions matter — corpus-cli.test.ts:441-457 records exactly this
    // shape of exit-code-only assertion going vacuous. A guard that refuses
    // the invocation but still lets a partially-opened store record a row
    // would pass on exit code alone. Because the fixture above CAN supply a
    // full answer set, this assertion has teeth: a mutant that deletes the
    // guard (letting the session run against this stdin) makes it FAIL, not
    // pass vacuously.
    const store = openStore({ path: dbPath, readonly: true })
    try {
      expect(store.labels.labels(asLabelSetId(labelSetId), 'human')).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('an unknown label set id exits EXIT_USAGE, naming both the id and the db path, before any row is written', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    // No sample ever drawn — label set 999 does not exist in this store.
    const stderr = captureStderr()
    try {
      await expect(
        withStdin(ttyStdin(), () => runLabel(['review', '--db', dbPath, '--label-set', '999'])),
      ).rejects.toThrow(/999/)
    } finally {
      stderr.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      // No label set 999 was ever created, so there is nothing to read back
      // via sampleItems either — the guard must fire before runReview, i.e.
      // before any store write could have happened for this id.
      expect(store.labels.sampleItems(asLabelSetId(999))).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('an unknown label set id error names the --db path too', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    await expect(
      withStdin(ttyStdin(), () => runLabel(['review', '--db', dbPath, '--label-set', '999'])),
    ).rejects.toThrow(new RegExp(dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  })

  it('an all-already-labeled set exits EXIT_OK with a nothing-to-do message and asks nothing', async () => {
    const { dbPath } = await buildFullyScannedStore(NESTED_ROOT)
    const { labelSetId } = await drawSample(dbPath, { n: 2, seed: 5 })

    // Label every item by hand via the store API directly, standing in for a
    // prior completed session, before `label review` ever runs.
    const store = openStore({ path: dbPath })
    try {
      const items = store.labels.sampleItems(asLabelSetId(labelSetId))
      for (const item of items) {
        store.labels.upsertLabel(asLabelSetId(labelSetId), {
          promptUuid: item.promptUuid,
          labeler: 'human',
          labeledAt: '2026-08-05T00:00:00.000Z',
          promptSha256: item.promptSha256,
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
        })
      }
    } finally {
      store.close()
    }

    const stdout = captureStdout()
    const stdin = ttyStdin()
    try {
      const code = await withStdin(stdin, () =>
        runLabel(['review', '--db', dbPath, '--label-set', String(labelSetId)]),
      )
      expect(code).toBe(EXIT_OK)
      expect(stdout.text()).toMatch(/nothing to do/i)
    } finally {
      stdout.restore()
      ;(stdin as unknown as PassThrough).end()
    }
  })

  it('a real interactive session over a fake TTY persists every answered item', async () => {
    const { root } = buildMultiPromptTree(2)
    const { dbPath } = await buildFullyScannedStore(root)
    const { labelSetId } = await drawSample(dbPath, { n: 2, seed: 7 })

    const stdin = ttyStdin()
    const stdout = captureStdout()
    // Two items, each answered "not feedback" (isFeedback: n -> no further
    // sub-prompts, per collectLabelValues), then a blank line for notes; the
    // stream is ended by `feedLinesThenEnd` once both items are fully
    // answered — `runReview`'s loop then finds no more items and returns
    // normally, with no EOF ever reaching an in-flight `ask()`.
    feedLinesThenEnd(stdin, ['n', '', 'n', ''])
    try {
      const code = await withStdin(stdin, () =>
        runLabel(['review', '--db', dbPath, '--label-set', String(labelSetId)]),
      )
      expect(code).toBe(EXIT_OK)
      expect(stdout.text()).toMatch(/Session complete: 2 labeled this session/)
    } finally {
      stdout.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      const rows = store.labels.labels(asLabelSetId(labelSetId), 'human')
      expect(rows).toHaveLength(2)
      expect(rows.every((row) => !row.isFeedback)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('EOF mid-session exits EXIT_OK, persists everything answered, and leaves the partial item unlabeled', async () => {
    const { root } = buildMultiPromptTree(2)
    const { dbPath } = await buildFullyScannedStore(root)
    const { labelSetId } = await drawSample(dbPath, { n: 2, seed: 11 })

    // Captured BEFORE the run: `runReview` presents items in ASCENDING
    // `position` order (`label/review.ts:173-175`), so the first item this
    // session will ever ask about — the one whose answers are fed below — is
    // knowable in advance, by identity, not just by count. Asserting against
    // THIS uuid (rather than merely "rows.length === 1 and items.length ===
    // 2") is what makes the assertion below able to fail: with only the
    // count assertions, `Array.prototype.find` on a 2-item set with 1 row
    // persisted can never return `undefined` regardless of WHICH item was
    // persisted, so a mutant reversing presentation order (still labeling
    // exactly one item, just the wrong one) left the old assertion green.
    const storeBefore = openStore({ path: dbPath, readonly: true })
    let firstByPosition: string
    let secondByPosition: string
    try {
      const sorted = [...storeBefore.labels.sampleItems(asLabelSetId(labelSetId))].sort(
        (a, b) => a.position - b.position,
      )
      const first = sorted[0]
      const second = sorted[1]
      if (first === undefined || second === undefined) {
        throw new Error('expected exactly two sample items')
      }
      firstByPosition = first.promptUuid
      secondByPosition = second.promptUuid
    } finally {
      storeBefore.close()
    }

    const stdin = ttyStdin()
    const stdout = captureStdout()
    try {
      const runPromise = withStdin(stdin, () =>
        runLabel(['review', '--db', dbPath, '--label-set', String(labelSetId)]),
      )
      // Answer only the FIRST item's first prompt fully (isFeedback + notes),
      // then close the stream mid-way through the SECOND item's very first
      // question — i.e. before it ever reaches label/review.ts:207's
      // upsertLabel call for item 2.
      setImmediate(() => {
        ;(stdin as unknown as PassThrough).write('n\n')
        setImmediate(() => {
          ;(stdin as unknown as PassThrough).write('\n') // notes for item 1
          setImmediate(() => {
            ;(stdin as unknown as PassThrough).end() // EOF at item 2's isFeedback prompt
          })
        })
      })
      const code = await runPromise
      expect(code).toBe(EXIT_OK)
      expect(stdout.text()).toMatch(/Input closed \(EOF\)/)
      expect(stdout.text()).toMatch(/1 labeled this session/)
    } finally {
      stdout.restore()
    }

    const store = openStore({ path: dbPath, readonly: true })
    try {
      const items = store.labels.sampleItems(asLabelSetId(labelSetId))
      const rows = store.labels.labels(asLabelSetId(labelSetId), 'human')
      expect(rows).toHaveLength(1) // exactly the one fully-answered item
      expect(items).toHaveLength(2) // the set still has both items — the second is simply unlabeled

      // IDENTITY, not arity: pins that the persisted row is specifically the
      // FIRST-by-position item (the one this session actually answered
      // fully) and that the SECOND-by-position item (the one interrupted
      // mid-prompt) is absent. Two count assertions alone cannot distinguish
      // "item 1 persisted, item 2 partial" from the inverse — with exactly
      // one row against a two-item, unique-uuid set, `Array.find` for "an
      // item whose uuid is not in the row set" can never be undefined
      // either way, which is why a presentation-order mutant left the old
      // version of this assertion green.
      const persistedUuids = rows.map((row) => row.promptUuid)
      expect(persistedUuids).toEqual([firstByPosition])
      expect(persistedUuids).not.toContain(secondByPosition)
    } finally {
      store.close()
    }
  })

  it('usage errors (missing --label-set) exit before any store opens', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    try {
      await expect(
        withStdin(ttyStdin(), () => runLabel(['review', '--db', makeTempDbPath('unused')])),
      ).rejects.toThrow()
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('a non-integer --label-set exits before any store opens', async () => {
    const spy = vi.spyOn(dbModule, 'openStore')
    try {
      await expect(
        withStdin(ttyStdin(), () =>
          runLabel(['review', '--db', makeTempDbPath('unused'), '--label-set', 'nope']),
        ),
      ).rejects.toThrow()
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
