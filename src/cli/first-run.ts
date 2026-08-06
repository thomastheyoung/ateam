/**
 * `report first-run` — routes to the one `report` subcommand.
 *
 * Mirrors `runCorpus`'s dispatch shape (`src/cli/corpus.ts`): the subcommand
 * token is read before anything else runs, and an unknown or missing one
 * throws `UsageError` with nothing open yet. The renderer itself is not
 * implemented here — this file is wiring, landed ahead of it (W0) so the
 * top-level dispatch exists before the parallel agents that build
 * `src/app/first-run*.ts` and `src/fingerprint/**` start.
 *
 * Named `runReport`, not `runFirstRun`: the exported function names the
 * TOP-LEVEL command (`report`), same as `runCorpus` and `runLabel` do for
 * theirs. `firstRunUsage` (app/usage.ts) is named for the SUBCOMMAND instead,
 * because `reportUsage` was already taken by `label report`.
 */
import { EXIT_FATAL } from '../domain/errors.ts'
import { UsageError, firstRunUsage } from '../app/usage.ts'

// Not `async`: nothing here awaits, and `require-await` flags an `async`
// function with no `await` inside it. `runReport(rest)` is called with
// `await` regardless (cli/index.ts) — a plain function returning
// `Promise<number>` awaits the same as one declared `async`.
export function runReport(argv: readonly string[]): Promise<number> {
  const [subcommand] = argv
  if (subcommand !== 'first-run') {
    throw new UsageError(`usage: ateam report <first-run> ...\n\n${firstRunUsage()}`)
  }

  process.stderr.write('ateam: report first-run is not implemented yet\n')
  return Promise.resolve(EXIT_FATAL)
}
