/**
 * `fingerprint extract` — routes to the one `fingerprint` subcommand.
 *
 * Mirrors `runReport`'s dispatch shape (`src/cli/first-run.ts`): the
 * subcommand token is read before anything else runs, args are parsed BEFORE
 * `openStore` (`parseFingerprintExtractArgs`, `app/args.ts`) so a typo'd flag
 * is exit 2 with nothing to close, and the store opens inside a `try/finally`.
 * Every DECISION (the refusal order, the population filter, the write order)
 * lives in `src/app/fingerprint-extract.ts`, which coverage actually reaches —
 * `src/cli/**` is excluded from coverage (`vitest.config.ts`) and capped at
 * ~100 lines, so nothing here may decide anything that module's own tests
 * could not already prove against a fake `QueryApi`.
 */
import { EXIT_CHECK_FAILED, EXIT_OK } from '../domain/errors.ts'
import { UsageError, fingerprintExtractUsage } from '../app/usage.ts'
import { parseCliFlags, parseFingerprintExtractArgs } from '../app/args.ts'
import { openStore } from '../store/db.ts'
import { createLogger } from '../domain/logging.ts'
import { runFingerprintExtract } from '../app/fingerprint-extract.ts'

// Not `async`: nothing here awaits — better-sqlite3 is synchronous end to
// end. `runFingerprint(rest)` is called with `await` regardless
// (`cli/index.ts`), and a plain function returning `Promise<number>` awaits
// the same as one declared `async`.
export function runFingerprint(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'extract') {
    throw new UsageError(`usage: ateam fingerprint <extract> ...\n\n${fingerprintExtractUsage()}`)
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const options = parseFingerprintExtractArgs(cleanArgv) // throws UsageError before any store opens
  const logger = createLogger({ level: logLevel, json: false })

  const store = openStore({ path: dbPath, logger })
  try {
    const result = runFingerprintExtract({ query: store.query, logger }, { asOf: options.asOf })

    if (!result.ok) {
      process.stderr.write(
        [
          `!! fingerprint extract REFUSED (${result.reason})`,
          `   ${result.detail}`,
          `   No revision and no baseline metrics were written.`,
          ``,
        ].join('\n'),
      )
      return Promise.resolve(EXIT_CHECK_FAILED)
    }

    // ORDER MATTERS, and it is the OPPOSITE trade from `label sample`'s.
    // baseline_metrics FIRST, the revision SECOND: a metrics row with no
    // revision is recoverable (re-run persist()), but a revision whose
    // metrics are missing is a permanent gap in the criterion-7 control
    // group — revisions cannot be deleted (SQL triggers block DELETE), so
    // there is no re-run that fixes it after the fact.
    result.persist()
    const revisionId = store.revisions.append(result.payload)

    const lines = [
      `fingerprint extract: wrote revision ${String(revisionId)}`,
      `  asOf              ${result.payload.asOf}`,
      `  extractorVersion  ${result.payload.extractorVersion}`,
      `  claims            ${String(result.claimCount)}`,
    ]
    for (const claim of result.payload.categories[0]?.claims ?? []) {
      lines.push(
        `    ${claim.id}: ${String(claim.quantity.count)}/${String(claim.quantity.denominator)} ${claim.quantity.unit}`,
      )
    }
    if (result.belowRenderTarget) {
      lines.push(
        `!! WARNING: only ${String(result.claimCount)} claim(s) qualified — below the 6-claim render target.`,
      )
    }
    lines.push('')
    process.stdout.write(lines.join('\n'))

    return Promise.resolve(EXIT_OK)
  } finally {
    store.close()
  }
}
