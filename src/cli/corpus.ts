/**
 * `corpus <scan|stats>` — routes to the two `corpus` subcommands and owns the
 * store's ENTIRE lifetime.
 *
 * Order matters, enforced by this function's shape, not just documented: args
 * are parsed FIRST, with no store open, so a malformed flag throws
 * `UsageError` with nothing to close. Only once parsing succeeds does
 * `openStore` run, immediately wrapped in the `try/finally` below. Opening the
 * store before parsing (or inside the `try`) would let `finally`'s `close()`
 * mask a usage error that should never have touched a database file.
 */
import { EXIT_OK } from '../domain/errors.ts'
import { createLogger } from '../domain/logging.ts'
import { openStore } from '../store/db.ts'
import { parseCliFlags, parseScanArgs, parseStatsArgs } from '../app/args.ts'
import { UsageError, scanUsage, statsUsage } from '../app/usage.ts'
import { runScan, type ScanDeps } from '../app/scan.ts'
import { renderStats } from '../app/stats.ts'
import { READER_VERSION, buildArgsJson } from '../app/reader-version.ts'
import { scanCorpus } from '../corpus/normalize.ts'

export async function runCorpus(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'scan' && subcommand !== 'stats') {
    throw new UsageError(
      `usage: ateam corpus <scan|stats> ...\n\n${scanUsage()}\n\n${statsUsage()}`,
    )
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const logger = createLogger({ level: logLevel, json: false })

  if (subcommand === 'scan') {
    const options = parseScanArgs(cleanArgv) // throws UsageError before any store opens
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
      const rendered = renderStats(store.query.corpusStats(), 'text', {
        readerVersion: READER_VERSION,
        walkAnomalyCounts: result.summary.anomalyCounts,
      })
      process.stdout.write(`${rendered}\n`)
      return EXIT_OK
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
    const rendered = renderStats(store.query.corpusStats(), json ? 'json' : 'text', {
      readerVersion: READER_VERSION,
    })
    process.stdout.write(`${rendered}\n`)
    return EXIT_OK
  } finally {
    store.close()
  }
}
