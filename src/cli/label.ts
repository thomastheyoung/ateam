/**
 * `label <sample|review>` — routes to the `label` subcommands.
 *
 * Mirrors `src/cli/corpus.ts`'s shape: args parsed FIRST, with no store open,
 * so a malformed flag throws `UsageError` with nothing to close. Only once
 * parsing succeeds does `openStore` run, immediately wrapped in a
 * `try/finally`. This file stays thin by design — `src/app/sample.ts` and
 * `src/app/review.ts` are where every decision each subcommand makes actually
 * lives (see those modules' doc comments for why).
 */
import { EXIT_OK, EXIT_USAGE } from '../domain/errors.ts'
import { createLogger, type Logger } from '../domain/logging.ts'
import { openStore } from '../store/db.ts'
import { parseCliFlags, parseReviewArgs, parseSampleArgs } from '../app/args.ts'
import { UsageError, reviewUsage, sampleUsage } from '../app/usage.ts'
import { runSampleDraw } from '../app/sample.ts'
import { runReviewSession } from '../app/review.ts'
import { writeArtifactFile } from './artifact.ts'
import { createTtyReviewInput } from './review-tty.ts'

export async function runLabel(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'sample' && subcommand !== 'review') {
    throw new UsageError(
      `usage: ateam label <sample|review> ...\n\n${sampleUsage()}\n\n${reviewUsage()}`,
    )
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const logger = createLogger({ level: logLevel, json: false })

  if (subcommand === 'review') {
    return runLabelReview(cleanArgv, dbPath, logger)
  }

  const options = parseSampleArgs(cleanArgv) // throws UsageError before any store opens

  const store = openStore({ path: dbPath, logger })
  try {
    const result = runSampleDraw(
      { query: store.query, labels: store.labels, logger },
      {
        n: options.n,
        seed: options.seed,
        strategy: options.strategy,
        noStore: options.noStore,
      },
    )
    // ORDER MATTERS: artifact to disk FIRST, store record second. A failed
    // write then leaves nothing recorded and nothing written, instead of a
    // label set committed to the store whose id the operator never saw and
    // whose artifact never landed. See `SampleDrawResult.persist`.
    writeArtifactFile(options.out, result.artifactJson)
    const labelSetId = result.persist()

    const idLine = labelSetId === undefined ? '' : ` label set id ${String(labelSetId)},`
    process.stdout.write(
      `label sample: drew ${String(result.itemCount)} items,${idLine} wrote ${options.out}\n`,
    )
    return EXIT_OK
  } finally {
    store.close()
  }
}

/**
 * `label review`'s branch. `runReviewSession` (`src/app/review.ts`) owns every
 * decision; this function only wires a real terminal to it.
 *
 * TTY GUARD, inverted from `corpus verify`'s (`src/cli/corpus.ts:146`): that
 * command refuses WHEN `isTTY`, because it wants a pipe. This command refuses
 * when `!isTTY`, because it wants a human typing at a terminal — a piped or
 * redirected stdin here is not a usable input source, and letting it through
 * would either hang (an empty pipe) or feed junk answers into 200 label rows
 * (a non-empty one). Checked BEFORE `openStore` — same discipline as every
 * other branch in this file: a malformed/unusable invocation must not open a
 * database file it then has to close.
 *
 * SIGINT is handled ONLY for the duration of this function, and removed in
 * the `finally`. A module-level handler would change SIGINT semantics for
 * every `ateam` command in the process — which matters concretely, because
 * the integration tests call `runLabel` in-process and a leaked handler from
 * one test would alter Ctrl-C behavior in the next. Verified: a self-sent
 * SIGINT skips the `try/finally` below entirely (Node's default SIGINT
 * behavior is to exit immediately), so the handler itself must synchronously
 * close the readline interface and the store before exiting — nothing else
 * will. This is NOT a durability measure (better-sqlite3 autocommit already
 * persisted every answered item — bd ateam-cim.39, comment 2026-08-05 15:43,
 * D3); it restores terminal echo, checkpoints the WAL so no `-wal`/`-shm`
 * file lingers, and exits 130 so a wrapper script can distinguish an operator
 * abort from a failure.
 */
async function runLabelReview(
  argv: readonly string[],
  dbPath: string,
  logger: Logger,
): Promise<number> {
  const options = parseReviewArgs(argv) // throws UsageError before any store opens

  if (!process.stdin.isTTY) {
    process.stderr.write(`${reviewUsage()}\n`)
    return EXIT_USAGE
  }

  const store = openStore({ path: dbPath, logger })
  const input = createTtyReviewInput()

  const onSigint = (): void => {
    input.close()
    store.close()
    process.exit(130)
  }
  process.on('SIGINT', onSigint)

  try {
    const result = await runReviewSession(
      { labels: store.labels, input, output: { write: (text) => process.stdout.write(text) } },
      { labelSetId: options.labelSetId, dbPath },
    )
    // Both arms already print their own message inside `runReviewSession` —
    // the 'nothing-to-do' banner and the session/EOF closing summary alike —
    // so there is nothing left to print here. The exhaustive `switch`
    // documents that both arms were considered, not that either needs output.
    switch (result.outcome) {
      case 'nothing-to-do':
        return EXIT_OK
      case 'completed':
        return EXIT_OK
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
    input.close()
    store.close()
  }
}
