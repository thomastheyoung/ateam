/**
 * `corpus <scan|stats|verify>` — routes to the three `corpus` subcommands.
 *
 * `scan` and `stats` own the store's ENTIRE lifetime. Order matters there,
 * enforced by this function's shape, not just documented: args are parsed
 * FIRST, with no store open, so a malformed flag throws `UsageError` with
 * nothing to close. Only once parsing succeeds does `openStore` run,
 * immediately wrapped in a `try/finally`. Opening the store before parsing
 * (or inside the `try`) would let `finally`'s `close()` mask a usage error
 * that should never have touched a database file.
 *
 * `verify` is DIFFERENT, deliberately: it never opens a store at all. See its
 * branch below for why, and do not "fix" that by adding one.
 */
import {
  EXIT_CHECK_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  FatalError,
  isFatalError,
} from '../domain/errors.ts'
import { createLogger, type Logger } from '../domain/logging.ts'
import { openStore } from '../store/db.ts'
import { parseCliFlags, parseScanArgs, parseStatsArgs, parseVerifyArgs } from '../app/args.ts'
import { UsageError, scanUsage, statsUsage, verifyUsage } from '../app/usage.ts'
import { runScan, type ScanDeps } from '../app/scan.ts'
import { renderStats } from '../app/stats.ts'
import { READER_VERSION, buildArgsJson } from '../app/reader-version.ts'
import { RATES_VERSION } from '../domain/tokens.ts'
import { scanCorpus } from '../corpus/normalize.ts'
import type { ScanOptions } from '../domain/corpus.ts'
import { runVerify } from '../app/verify.ts'
import type { VerifyDeps } from '../app/verify-types.ts'
import { verifyExitCode } from '../app/verify-exit.ts'
import { renderVerify } from '../app/verify-render.ts'
import { isAbsolute } from 'node:path'
import { listDir, readFileBytes, statFile } from '../corpus/fs.ts'
import { readStdin } from './stdin.ts'

/**
 * Reads a `--manifest` file: `<absolute path>\t<byte length>` per line, blanks
 * ignored.
 *
 * THE LENGTH IS NOT OPTIONAL, and that is the whole design. Pinning paths
 * alone fixes "a new file appeared between two scans" but not "a pinned file
 * GREW" — session transcripts are append-only, so a live session's file is
 * read at two different lengths and every count derived from it disagrees.
 * Measured on the real corpus: path-only pinning took the drifting fields from
 * five to one, and the one that survived was a file being written to during
 * the run. A manifest line without a length would silently reintroduce it, so
 * it is a hard parse error rather than a default.
 *
 * REFUSES AN EMPTY MANIFEST. An empty pinned set parses zero files and yields
 * a store whose every count is 0 — a clean, exit-0, byte-identical-on-rescan
 * scan of nothing. That is the ideal false PASS: two such scans agree exactly,
 * so criterion 3b would report determinism over an empty input.
 *
 * Relative paths are rejected for the same reason: `walkCorpus` yields
 * absolute paths, so a relative entry can never match and would thin the
 * pinned set without any error — an undercount whose only symptom is a number
 * nobody can attribute.
 */
function readManifest(path: string): ReadonlyMap<string, number> {
  let contents: string
  try {
    contents = readFileBytes(path).toString('utf8')
  } catch (error) {
    throw new FatalError('io-failure', `--manifest is not readable: ${path}`, { cause: error })
  }

  const pinned = new Map<string, number>()
  const relative: string[] = []
  const malformed: string[] = []
  for (const line of contents.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue

    const tab = trimmed.lastIndexOf('\t')
    if (tab === -1) {
      malformed.push(trimmed)
      continue
    }
    const filePath = trimmed.slice(0, tab)
    const sizeBytes = Number(trimmed.slice(tab + 1))
    // `Number('')` is 0 and `Number('12x')` is NaN — both must be rejected
    // rather than coerced, since a 0-byte cap parses an empty file and a NaN
    // cap would flow into `Math.min` and poison the read length.
    if (!Number.isInteger(sizeBytes) || sizeBytes < 0) {
      malformed.push(trimmed)
      continue
    }
    if (!isAbsolute(filePath)) relative.push(filePath)
    else pinned.set(filePath, sizeBytes)
  }

  if (malformed.length > 0) {
    throw new FatalError(
      'io-failure',
      `--manifest has ${String(malformed.length)} line(s) that are not ` +
        `"<absolute path>\\t<byte length>": ${malformed.slice(0, 3).join(' | ')}`,
    )
  }
  if (relative.length > 0) {
    throw new FatalError(
      'io-failure',
      `--manifest contains ${String(relative.length)} relative path(s); every entry must be ` +
        `absolute or it can never match a walked file: ${relative.slice(0, 3).join(', ')}`,
    )
  }
  if (pinned.size === 0) {
    throw new FatalError(
      'io-failure',
      `--manifest is empty: ${path}. An empty pinned set parses nothing and rescans ` +
        `byte-identically, which reads as determinism over an empty corpus.`,
    )
  }
  return pinned
}

export async function runCorpus(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'scan' && subcommand !== 'stats' && subcommand !== 'verify') {
    throw new UsageError(
      `usage: ateam corpus <scan|stats|verify> ...\n\n${scanUsage()}\n\n${statsUsage()}\n\n${verifyUsage()}`,
    )
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const logger = createLogger({ level: logLevel, json: false })

  if (subcommand === 'verify') {
    // NO `openStore` ON THIS PATH — CRITICAL, not incidental. Spec correction
    // 14 (docs/specs/m0-corpus-seed-fingerprint.md:487) requires `corpus
    // verify` to "share no code with the production path"; `openStore`
    // returns the same `QueryApi` the number being checked was produced with,
    // so importing it here would reconcile production's arithmetic against
    // itself and call the agreement evidence. `VerifyDeps` (app/verify-types.ts)
    // enforces this at the type level — no `Store` is representable on it —
    // but the surrounding code in this function opens a store in a
    // try/finally on EVERY other branch, which actively suggests doing the
    // same here. That pull is the failure this comment exists to name: a
    // future edit that "fixes" the missing store wiring would silently
    // reintroduce exactly the shared-code path spec:337 forbids, and nothing
    // downstream would fail loudly — the checks would just quietly start
    // agreeing with themselves. See `tests/integration/corpus-cli.test.ts`'s
    // `openStore` spy for the enforcement that does not rely on this comment
    // being read.
    return runVerifySubcommand(cleanArgv, logger)
  }

  if (subcommand === 'scan') {
    const args = parseScanArgs(cleanArgv) // throws UsageError before any store opens
    // The manifest is read HERE rather than in `parseScanArgs`, which cannot
    // reach `node:fs`. An unreadable or empty manifest is exit 1, not exit 2:
    // the flag was well-formed and the run failed, which is the same boundary
    // `--source` observes.
    const options: ScanOptions =
      args.manifestPath === undefined
        ? args.options
        : { ...args.options, manifest: readManifest(args.manifestPath) }
    const store = openStore({ path: dbPath, logger })
    try {
      // `ScanSink` is IngestApi's five methods plus QueryApi.pruneMissingFiles
      // (app/scan.ts's module doc comment) — narrower than `Store`, which also
      // carries `close()`. Spread rather than widen `ScanSink`, so a driver
      // closing the store out from under this function stays a type error.
      const deps: ScanDeps = {
        sink: {
          ...store.ingest,
          pruneMissingFiles: store.query.pruneMissingFiles.bind(store.query),
        },
        source: scanCorpus,
        readerVersion: READER_VERSION,
        argsJson: buildArgsJson(options),
        logger,
      }
      const result = await runScan(deps, options)
      // A MANIFEST THAT MATCHED NOTHING IS A FAILURE, not an empty result.
      //
      // `readManifest` rejects a manifest with no entries, but that is only the
      // shape of this bug that is visible before the walk. A manifest full of
      // well-formed absolute paths that match no walked file produces the
      // identical outcome — "N seen, 0 parsed", exit 0, byte-identical on
      // rescan — and reads as determinism over an empty corpus. That was
      // reachable in practice: a relative `--source` used to yield relative
      // walked paths that could never match an absolute manifest entry, which
      // is why `parseScanArgs` now resolves the root. This check is the
      // backstop that does not depend on having anticipated the cause.
      if (options.manifest !== undefined && result.summary.filesParsed === 0) {
        throw new FatalError(
          'io-failure',
          `--manifest pinned ${String(options.manifest.size)} path(s) but none matched a file ` +
            `under ${options.root}. A pinned scan that parses nothing rescans byte-identically, ` +
            `which reads as determinism over an empty corpus. Check that the manifest's paths ` +
            `are under the scanned root.`,
        )
      }
      // The one stdout summary line a human doing `corpus scan` sees.
      // `prunedCount`/`unchangedCount` are surfaced here deliberately — both
      // are otherwise return-only (ScanResult's doc comment) and would reach
      // only a log a human has to know to go looking for.
      process.stdout.write(
        `scan complete: ${String(result.summary.filesSeen)} seen, ${String(result.summary.filesParsed)} parsed, ` +
          `${String(result.prunedCount)} pruned, ${String(result.unchangedCount)} unchanged, ` +
          `${String(result.summary.sessions)} sessions\n`,
      )
      // Wires cim.10's merge for real: `result.summary.anomalyCounts` is the
      // ONLY place a walk-level count (`unexpected-depth`) exists this run —
      // `renderStats`'s `mergeAnomalyCounts` (app/stats.ts) can only report it
      // as measured when a caller hands it this. Without this call, EVERY
      // invocation — scan included — printed "not measured this run" for
      // `unexpected-depth`, which is the exact "confident wrong number"
      // failure the merge exists to prevent, just relocated from a stats bug
      // into a caller that never called it.
      const stats = store.query.corpusStats()
      const rendered = renderStats(stats, 'text', {
        readerVersion: READER_VERSION,
        walkAnomalyCounts: result.summary.anomalyCounts,
      })
      process.stdout.write(`${rendered}\n`)
      // `ateam-2y8`, and this branch is NOT redundant with the `stats` one
      // below. THIS scan finished — `runScan` returned, so its own `finishRun`
      // committed — but the store it wrote into can still carry a NULL
      // `finished_at` row from an EARLIER crashed run, whose partial rows this
      // scan did not necessarily overwrite (a crashed `--full` run leaves
      // depth-3/5 rows a later default-depth scan never revisits; see
      // `CorpusStats.unfinishedScanRuns`). The trailing render above is a full
      // `corpus stats` report and is misleading in exactly the same way, so it
      // carries the same banner and the same exit code. Reading this as "the
      // scan I just ran failed" is the one misreading available here — hence
      // the banner's wording, which describes the STORE, not this run.
      return stats.unfinishedScanRuns > 0 ? EXIT_CHECK_FAILED : EXIT_OK
    } finally {
      store.close()
    }
  }

  const { json } = parseStatsArgs(cleanArgv) // throws UsageError before any store opens
  const store = openStore({ path: dbPath, logger })
  try {
    // No ScanSummary here — a standalone `corpus stats` has no walk to merge,
    // so `walkAnomalyCounts` is left unset rather than fabricated as zero
    // (renderStats's cim.10 comment; app/scan.ts's handoff note).
    const stats = store.query.corpusStats()
    const rendered = renderStats(stats, json ? 'json' : 'text', {
      readerVersion: READER_VERSION,
    })
    process.stdout.write(`${rendered}\n`)
    // `ateam-2y8`: a partial store still PRINTS its numbers (they are what an
    // operator debugging the crash needs) but must not EXIT 0, or every
    // scripted caller reads a truncated corpus as a good run — the silent
    // half of the bug, and the half that outlives the terminal scrollback.
    //
    // `EXIT_CHECK_FAILED`, not `EXIT_FATAL`: nothing broke here. `stats` ran
    // to completion over a well-formed store and reported exactly what it
    // found; what failed is the EVIDENCE's fitness, which is precisely the
    // third outcome `EXIT_CHECK_FAILED` was introduced for (errors.ts: "the
    // harness ran to completion, every input was well-formed, and the corpus
    // still disagrees"). Reusing `EXIT_FATAL` would make a truncated load
    // indistinguishable from SQLite corruption on exit code alone. This also
    // puts `stats` and `verify` on the SAME code for the same store, so a CI
    // script does not need to learn two vocabularies for one condition.
    return stats.unfinishedScanRuns > 0 ? EXIT_CHECK_FAILED : EXIT_OK
  } finally {
    store.close()
  }
}

/**
 * `corpus verify`'s branch. No store, ever — see `runCorpus`'s call site for
 * why. Reads snapshot A from `--stats-json`'s file when given, else stdin
 * (read to EOF first, per this task's own instruction — `readStdin` does
 * that); snapshot B, when given, always comes from `--snapshot-b`'s file
 * (there is no pipe equivalent — a single stdin stream cannot carry two JSON
 * documents). `--stats-json`/`--snapshot-b` reads go through `fs.ts`'s
 * `readFileBytes`, the one sanctioned filesystem choke point, same as every
 * other file read in this codebase.
 *
 * TTY GUARD: a human running `corpus verify` bare, with no pipe and no
 * `--stats-json`, must see usage immediately, not watch the process hang
 * reading a stdin no one is typing into. `process.stdin.isTTY` is exactly
 * Node's own signal for "this is an interactive terminal, not a pipe or
 * redirected file" — checked BEFORE `readStdin` is ever called, so the hang
 * this guard exists to prevent cannot occur even transiently.
 */
async function runVerifySubcommand(argv: readonly string[], logger: Logger): Promise<number> {
  const options = parseVerifyArgs(argv) // throws UsageError before any I/O

  if (options.statsJsonFile === undefined && process.stdin.isTTY) {
    process.stderr.write(`${verifyUsage()}\n`)
    return EXIT_USAGE
  }

  // `readStdin` uses `for await`, which REJECTS when the stream emits
  // `error` — and that rejection has to be caught here, because nothing
  // above it would. `main`'s catch (cli/index.ts) recognises `UsageError`
  // and `FatalError` and deliberately rethrows anything else so Node prints
  // a stack; an unhandled rejection at the top level is a bare exit 1 with a
  // stack trace, indistinguishable to a caller from a real `FatalError` and
  // impossible for a CI script to branch on.
  //
  // Not an exotic path: this is the DOCUMENTED invocation. In
  // `ateam corpus stats --json | ateam corpus verify`, anything that kills
  // the upstream process mid-write — a SQLite lock, an OOM on the 1.2GB
  // corpus, a Ctrl-C — lands here as EPIPE/ECONNRESET.
  let statsJson: string
  if (options.statsJsonFile === undefined) {
    try {
      statsJson = await readStdin(process.stdin)
    } catch (error) {
      if (isFatalError(error)) throw error
      throw new FatalError('io-failure', 'failed reading the stats snapshot from stdin', {
        cause: error,
      })
    }
  } else {
    statsJson = readIoFile(options.statsJsonFile, 'stats-json')
  }
  const statsJsonB =
    options.snapshotBFile === undefined
      ? undefined
      : readIoFile(options.snapshotBFile, 'snapshot-b')

  const deps: VerifyDeps = {
    statsJson,
    statsJsonB,
    root: options.root,
    readerVersion: READER_VERSION,
    ratesVersion: RATES_VERSION,
    logger,
    listDir,
    statFile,
    readFileBytes,
  }

  // `runVerify` (and `runVerifyIndependent` underneath it) never wraps a raw
  // `listDir`/`statFile`/`readFileBytes` failure the way `corpus/normalize.ts`
  // does for `scan` — see those modules' own doc comments: they are Wave 3a
  // deliverables whose contract is "propagate uncaught", matching
  // `runVerify`'s "NEVER THROW FOR A CHECK FAILURE" note, which is about
  // check OUTCOMES, not I/O. An unreadable `--source` therefore surfaces here
  // as a raw Node `EACCES`/`ENOENT` `Error`, not a `FatalError` — this is the
  // one place in the verify path that translates it, same posture as
  // `readIoFile` below and `corpus/normalize.ts`'s identical translation for
  // `scan`'s `--source`.
  // NARROW, and the narrowness is the point. A bare `catch` here would
  // relabel EVERY error `runVerify` can throw as an I/O failure, including
  // two classes that are emphatically not:
  //
  //  - A `FatalError` raised underneath. `errors.ts` states the rule
  //    outright: no other module catches one, and "catching a FatalError to
  //    continue is always wrong". Rewriting its `code` is worse than
  //    catching it — an `invariant-violation` would print as
  //    "io-failure: corpus root is not a readable directory", sending the
  //    reader to check permissions on a directory that is perfectly
  //    readable while the real defect stays hidden.
  //  - A `TypeError` or any other programming error. `cli/index.ts`
  //    deliberately rethrows what it does not recognise so Node prints a
  //    stack; laundering a bug into a diagnosed `FatalError` destroys the
  //    one artifact that would locate it.
  //
  // The consequence is concrete and lands at the worst moment: the first
  // real 1.2GB scan is the run this harness exists for, and a bug in
  // verify's own arithmetic on a record shape no fixture carries would
  // report as a filesystem permissions problem.
  //
  // The `isFatalError` line is REDUNDANT and kept deliberately. Measured: a
  // `FatalError`'s `code` is one of ours (`invariant-violation`, ...), which
  // fails `isNodeIoError`'s errno shape test, so the second guard already
  // rethrows it — neutering the first line alone leaves the suite green.
  // It stays because the two guards answer different questions and only one
  // of them is a heuristic: "never re-diagnose a modeled fatal" is a rule
  // from `errors.ts`, while "does this look like errno" is an inference
  // about an unmodeled error. If the errno test is ever loosened, this line
  // is what keeps the rule intact. Named as redundant here so nobody
  // discovers it by mutation and deletes it as dead.
  let report
  try {
    report = runVerify(deps)
  } catch (error) {
    if (isFatalError(error)) throw error
    if (!isNodeIoError(error)) throw error
    throw new FatalError('io-failure', `corpus root is not a readable directory: ${options.root}`, {
      cause: error,
    })
  }
  process.stdout.write(`${renderVerify(report, options.json ? 'json' : 'text')}\n`)
  return verifyExitCode(report)
}

/**
 * Reads `--stats-json`/`--snapshot-b`'s file through `fs.ts`'s choke point,
 * translating a raw Node read failure into `FatalError('io-failure')` — the
 * same translation `corpus/normalize.ts` performs for an unreadable
 * `--source`, so an unreadable snapshot FILE and an unreadable corpus ROOT
 * land on the same exit code (1) for the same reason (a well-formed argument
 * that turned out not to work, not a malformed one).
 */
function readIoFile(path: string, flagName: string): string {
  try {
    return readFileBytes(path).toString('utf8')
  } catch (error) {
    if (isFatalError(error)) throw error
    if (!isNodeIoError(error)) throw error
    throw new FatalError('io-failure', `cannot read --${flagName} file: ${path}`, { cause: error })
  }
}

/**
 * Is this a Node filesystem/stream error, as opposed to a bug?
 *
 * Node's I/O errors carry a string `code` in the errno family (`EACCES`,
 * `ENOENT`, `EPERM`, `ELOOP`, `ENOTDIR`, `EPIPE`, ...). A `TypeError` from a
 * mistake in our own code carries none. Testing for the shape rather than
 * enumerating specific codes is deliberate: the set of errno values a
 * filesystem can produce is long, platform-dependent, and grows, while the
 * distinction that matters here — "the OS refused" versus "we are wrong" —
 * is carried by the presence of the field, not by which value it holds.
 *
 * `FatalError` also has a `code`, which is why every caller checks
 * `isFatalError` FIRST: its codes are ours (`io-failure`,
 * `invariant-violation`, ...), not errno's, and it must pass through
 * untouched rather than be re-diagnosed.
 */
function isNodeIoError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as NodeJS.ErrnoException).code === 'string' &&
    /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? '')
  )
}
