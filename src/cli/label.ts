/**
 * `label <sample>` — routes to the `label` subcommands.
 *
 * Mirrors `src/cli/corpus.ts`'s shape: args parsed FIRST, with no store open,
 * so a malformed flag throws `UsageError` with nothing to close. Only once
 * parsing succeeds does `openStore` run, immediately wrapped in a
 * `try/finally`. This file stays thin by design — `src/app/sample.ts` is
 * where every decision `label sample` makes actually lives (see that
 * module's doc comment for why).
 */
import { EXIT_OK } from '../domain/errors.ts'
import { createLogger } from '../domain/logging.ts'
import { openStore } from '../store/db.ts'
import { parseCliFlags, parseSampleArgs } from '../app/args.ts'
import { UsageError, sampleUsage } from '../app/usage.ts'
import { runSampleDraw } from '../app/sample.ts'
import { writeArtifactFile } from './artifact.ts'

export function runLabel(argv: readonly string[]): number {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'sample') {
    throw new UsageError(`usage: ateam label <sample> ...\n\n${sampleUsage()}`)
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const options = parseSampleArgs(cleanArgv) // throws UsageError before any store opens
  const logger = createLogger({ level: logLevel, json: false })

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
