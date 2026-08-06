/**
 * `label <sample|review|machine-pass>` — routes to the `label` subcommands.
 *
 * Mirrors `src/cli/corpus.ts`'s shape: args parsed FIRST, with no store open,
 * so a malformed flag throws `UsageError` with nothing to close. Only once
 * parsing succeeds does `openStore` run, immediately wrapped in a
 * `try/finally`. This file stays thin by design — `src/app/sample.ts`,
 * `src/app/review.ts` and `src/app/machine-pass.ts` are where every decision
 * each subcommand makes actually lives (see those modules' doc comments for
 * why). `src/cli/**` is excluded from coverage, so anything with a decision in
 * it would be untested by construction the moment it landed here.
 */
import { EXIT_CHECK_FAILED, EXIT_OK, EXIT_USAGE } from '../domain/errors.ts'
import { createLogger, type Logger } from '../domain/logging.ts'
import { readFileBytes } from '../corpus/fs.ts'
import { openStore } from '../store/db.ts'
import {
  parseCliFlags,
  parseMachinePassArgs,
  parseReviewArgs,
  parseSampleArgs,
} from '../app/args.ts'
import {
  UsageError,
  machinePassUsage,
  reportUsage,
  reviewUsage,
  sampleUsage,
  spotcheckDrawUsage,
  spotcheckScoreUsage,
} from '../app/usage.ts'
import { runSampleDraw, serializeSampleMeta } from '../app/sample.ts'
import { promptSha256 } from '../corpus/text.ts'
import { runReviewSession } from '../app/review.ts'
import { runMachinePass } from '../app/machine-pass.ts'
import { createClassifierFor } from '../llm/runner.ts'
import { runCommand } from '../llm/subprocess.ts'
import { writeArtifactFile } from './artifact.ts'
import { createTtyReviewInput } from './review-tty.ts'
import { runLabelReportCli } from './label-report.ts'
import { runLabelSpotcheck } from './label-spotcheck.ts'

/**
 * Where the COMMITTED criterion-4 band lands. Not a flag, unlike `--out`:
 * `docs/protocols/` is the one directory the privacy guard permits AND
 * `label report` will later read this exact path back (ateam-cim.45), so an
 * operator free to write it anywhere could satisfy "the band is on disk"
 * while leaving nothing for the gate to load. `data/labels/machine-run.json`
 * IS a flag because it is the uncommittable run artifact — the guard refuses
 * any path with a `data` segment, so it cannot be misfiled into the repo.
 */
const BAND_OUT_PATH = 'docs/protocols/criterion-4-band.json'

export async function runLabel(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (
    subcommand !== 'sample' &&
    subcommand !== 'review' &&
    subcommand !== 'machine-pass' &&
    subcommand !== 'report' &&
    subcommand !== 'spotcheck'
  ) {
    throw new UsageError(
      `usage: ateam label <sample|review|machine-pass|report|spotcheck> ...\n\n${sampleUsage()}\n\n${reviewUsage()}\n\n${machinePassUsage()}\n\n${reportUsage()}\n\n${spotcheckDrawUsage()}\n\n${spotcheckScoreUsage()}`,
    )
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const logger = createLogger({ level: logLevel, json: false })

  if (subcommand === 'review') {
    return runLabelReview(cleanArgv, dbPath, logger)
  }

  if (subcommand === 'machine-pass') {
    return runLabelMachinePass(cleanArgv, dbPath, logger)
  }

  if (subcommand === 'report') {
    return runLabelReportCli(cleanArgv, dbPath, logger)
  }

  if (subcommand === 'spotcheck') {
    return runLabelSpotcheck(cleanArgv, dbPath, logger)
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

    // `ateam-bk8`. A refusal writes NOTHING and records NOTHING — see
    // `runSampleDraw`'s REFUSAL ruling for why a sample refuses where `corpus
    // stats` merely degrades. `SampleDrawRefused` carries no `artifactJson`
    // and no `persist`, so the two lines below this block cannot run against
    // it even if this early return were deleted; the type is the enforcement,
    // this branch is the message.
    //
    // stderr, not stdout: nothing was produced, and a pipeline capturing
    // stdout must not receive prose where an artifact path used to be.
    if (!result.ok) {
      process.stderr.write(
        [
          `!! REFUSING TO DRAW — this store is PARTIAL`,
          `   ${result.detail}`,
          `   Re-run \`ateam corpus scan --full\` against a fresh store, then draw again.`,
          `   Nothing was written and no label set was created.`,
          ``,
        ].join('\n'),
      )
      return EXIT_CHECK_FAILED
    }

    // ORDER MATTERS: artifact to disk FIRST, store record second. A failed
    // write then leaves nothing recorded and nothing written, instead of a
    // label set committed to the store whose id the operator never saw and
    // whose artifact never landed. See `SampleDrawResult.persist`.
    writeArtifactFile(options.out, result.artifactJson)
    const labelSetId = result.persist()

    // PRINTED BEFORE THE META WRITE BELOW, deliberately. This stdout line is
    // still the operator's PRIMARY record of the id (ateam-cim.43's problem
    // statement: it used to be the ONLY one) — the meta file is a recoverable
    // backup, not a replacement, and it must not gate the one place the id
    // was already reliably surfacing.
    const idLine = labelSetId === undefined ? '' : ` label set id ${String(labelSetId)},`
    process.stdout.write(
      `label sample: drew ${String(result.itemCount)} items,${idLine} wrote ${options.out}\n`,
    )

    // The sibling meta file (ateam-cim.43): `${options.out}.meta.json`, i.e.
    // APPENDED to the full --out value rather than replacing its extension.
    // --out is not guaranteed to end in .json, so appending is collision-free
    // by construction and keeps the pair adjacent in `ls`.
    //
    // `labelSetId === undefined` means --no-store: write NO meta file at all.
    // A `labelSetId: null` field would be a trap for any future reader of
    // this file — absence is the honest representation of "nothing was
    // recorded," and it matches the stdout line above, which already omits
    // the id on this same path.
    if (labelSetId !== undefined) {
      const metaPath = `${options.out}.meta.json`
      try {
        writeArtifactFile(
          metaPath,
          serializeSampleMeta({
            schemaVersion: 1,
            labelSetId,
            createdAt: new Date().toISOString(),
            dbPath,
            spec: { n: options.n, seed: options.seed, strategy: options.strategy },
            artifactPath: options.out,
            artifactSha256: promptSha256(result.artifactJson),
            // Measured at draw time by `runSampleDraw`, not re-queried here —
            // see `SampleDrawResult.pool` (`ateam-bk8`).
            pool: result.pool,
          }),
        )
      } catch (cause) {
        // NON-FATAL, DELIBERATELY. The id was already printed above, so a
        // failed meta write leaves the operator exactly as well off as they
        // were before this change — warned on stderr, not blocked. Exiting
        // non-zero here would be actively harmful: `label_sets` has no
        // UNIQUE constraint on (seed, n, strategy) — twin label sets from the
        // same seed are a normal, pinned state
        // (label-cli.test.ts:191-229) — so an operator who reads a non-zero
        // exit as "the draw failed, re-run" would call `label sample` again
        // with the same flags and silently create a SECOND label set,
        // splitting the corpus across two ids for no reason. persist()
        // already succeeded by this point; nothing about the meta write
        // failing should look like the draw itself failed.
        logger.warn('failed to write sample meta file', {
          path: metaPath,
          labelSetId: String(labelSetId),
          error: cause instanceof Error ? cause.message : String(cause),
        })
      }
    }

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

/**
 * `label machine-pass`'s branch. `runMachinePass` (`src/app/machine-pass.ts`)
 * owns every decision; this function reads bytes, writes bytes, and prints.
 *
 * `--in` IS READ VERBATIM through `readFileBytes` (`src/corpus/fs.ts`) and
 * handed on as text with no re-serialization. That is not incidental:
 * `MachineRunProvenance.sampleSha256` hashes exactly these bytes, so any
 * parse/re-emit round trip here would make the digest agree with our own
 * serializer by construction and stop detecting the artifact drift it exists
 * to catch — the "check that cannot fail" shape this codebase keeps a memory
 * about.
 *
 * THE CLASSIFIER IS PASSED UN-NARROWED. `createCliClassifier` returns
 * `Classifier & { runnerReport(): RunnerReport }`, and `MachinePassDeps`
 * picks that method up structurally. Narrowing to a bare `Classifier` at this
 * call site would still typecheck and still run — provenance would silently
 * degrade to the honest-but-useless fallback (`modelCanonical: null`, zero
 * cost) with nothing failing. Do not add a type annotation here.
 */
async function runLabelMachinePass(
  argv: readonly string[],
  dbPath: string,
  logger: Logger,
): Promise<number> {
  const options = parseMachinePassArgs(argv) // throws UsageError before any I/O
  const sampleBytes = readFileBytes(options.in).toString('utf8')

  const classifier = await createClassifierFor(options.runner, { runCommand })

  const store = openStore({ path: dbPath, logger })
  try {
    const result = await runMachinePass(
      { classifier, labels: store.labels, logger },
      {
        sampleBytes,
        sourcePath: options.in,
        labelSetId: options.labelSetId,
        runnerId: options.runner.id,
        transport: options.runner.transport,
        modelRequested: options.runner.model,
        dryRun: options.dryRun,
      },
    )

    switch (result.mode) {
      case 'dry-run':
        // Spawns nothing and prints no prompt text — the operator approves a
        // COUNT and a COST, not a payload. No classifier is constructed on
        // this arm at all. There used to be a second, `Classifier`-level dry
        // run (`dryRunClassify` in the SDK client) that this path deliberately
        // did NOT reach, because it console.logged every prompt in full and
        // made a countTokens call per item — transmitting the very data it was
        // asking permission to transmit. It has since been deleted rather than
        // fixed (ateam-cim.44; see `ClassifyOptions`'s doc comment in
        // `llm/types.ts`), so this arm is now the only dry-run path there is.
        process.stdout.write(
          [
            `machine-pass DRY RUN — nothing sent, nothing written`,
            `  source     ${result.sourcePath}`,
            `  sha256     ${result.sampleSha256}`,
            `  items      ${String(result.itemCount)}`,
            `  model      ${result.model}`,
            `  est. cost  ~$${result.estimatedCostUsd.toFixed(2)}`,
            ``,
            `Re-run without --dry-run to send.`,
            ``,
          ].join('\n'),
        )
        return EXIT_OK

      case 'partial':
        // No band exists on this arm, structurally — so there is nothing to
        // commit and nothing to mis-commit. Write the run artifact anyway:
        // it holds every classification that DID complete, which is what
        // makes a re-run cheap instead of starting over.
        writeArtifactFile(options.out, result.machineRunJson)
        process.stdout.write(
          `machine-pass INCOMPLETE: ${String(result.classifiedCount)} classified, ` +
            `${String(result.failures.length)} failed. Wrote ${options.out}. ` +
            `No band written — re-run to finish.\n`,
        )
        return EXIT_OK

      case 'live':
        // ORDER MATTERS, and it is the OPPOSITE trade from `label sample`'s
        // above. There, the artifact is written before the store record so a
        // failed write leaves nothing recorded. Here, the run artifact goes
        // first so a failed write leaves NO COMMITTED BAND WITH NO PROVENANCE
        // BEHIND IT: the band is the pre-commitment criterion 4 rests on
        // (spec:441), and one whose machine-run.json never landed is a number
        // nobody can audit. Both writes failing is recoverable; a band
        // without its run is not.
        writeArtifactFile(options.out, result.machineRunJson)
        writeArtifactFile(BAND_OUT_PATH, result.bandJson)
        process.stdout.write(
          [
            `machine-pass: classified ${String(result.classifiedCount)} item(s)` +
              (result.failures.length > 0 ? `, ${String(result.failures.length)} failed` : '') +
              `.`,
            `  observed feedback rate  ${result.observedFeedbackRate.toFixed(4)}`,
            `  band                    [${result.band.lower.toFixed(4)}, ${result.band.upper.toFixed(4)}]  (p=${result.band.p.toFixed(4)}, sigma=${result.band.sigma.toFixed(4)})`,
            `  wrote                   ${options.out}  (NOT committable)`,
            `  wrote                   ${BAND_OUT_PATH}  (COMMIT THIS BEFORE LABELING)`,
            ``,
            `Criterion 4 step 3: the band's commit must strictly PREDATE the first`,
            `hand label. Commit ${BAND_OUT_PATH} now, before running label review.`,
            ``,
          ].join('\n'),
        )
        return EXIT_OK
    }
  } finally {
    store.close()
  }
}
