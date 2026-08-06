/**
 * `fingerprint extract` — routes to the one `fingerprint` subcommand.
 *
 * Mirrors `runCorpus`'s dispatch shape (`src/cli/corpus.ts`): the subcommand
 * token is read before anything else runs, and an unknown or missing one
 * throws `UsageError` with nothing open yet. The extractor itself is not
 * implemented here — this file is wiring, landed ahead of it (W0) so the
 * eslint zone and top-level dispatch exist before the parallel agents that
 * build `src/fingerprint/**` and the `src/app/` seam start.
 */
import { EXIT_FATAL } from '../domain/errors.ts'
import { UsageError, fingerprintExtractUsage } from '../app/usage.ts'

// Not `async`: nothing here awaits, and `require-await` flags an `async`
// function with no `await` inside it. `runFingerprint(rest)` is called with
// `await` regardless (cli/index.ts) — a plain function returning
// `Promise<number>` awaits the same as one declared `async`.
export function runFingerprint(argv: readonly string[]): Promise<number> {
  const [subcommand] = argv
  if (subcommand !== 'extract') {
    throw new UsageError(`usage: ateam fingerprint <extract> ...\n\n${fingerprintExtractUsage()}`)
  }

  process.stderr.write('ateam: fingerprint extract is not implemented yet\n')
  return Promise.resolve(EXIT_FATAL)
}
