/**
 * `label spotcheck <draw|score>`'s I/O: reads/writes `--out`, `--in`, and
 * `--answers` bytes, opens the store for `draw`'s two population queries and
 * `score`'s re-query.
 *
 * A NEW FILE, not growth in `label.ts` — same reasoning as
 * `cli/label-report.ts`'s doc comment: `src/cli/**` is excluded from
 * coverage (`vitest.config.ts`) and capped near 100 lines per command, so
 * every decision either subcommand makes lives in `src/app/spotcheck.ts`
 * (`runSpotcheckDraw`, `scoreSpotcheck`), not here.
 */
import { EXIT_OK, EXIT_FATAL } from '../domain/errors.ts'
import type { Logger } from '../domain/logging.ts'
import { readFileBytes } from '../corpus/fs.ts'
import { openStore } from '../store/db.ts'
import { parseSpotcheckDrawArgs, parseSpotcheckScoreArgs } from '../app/args.ts'
import { UsageError } from '../app/usage.ts'
import { runSpotcheckDraw, scoreSpotcheck } from '../app/spotcheck.ts'
import { writeArtifactFile } from './artifact.ts'

/**
 * `label spotcheck draw`'s branch. `runSpotcheckDraw` (`src/app/spotcheck.ts`)
 * owns every decision; this function reads nothing, queries the store, and
 * writes two files.
 *
 * `--out` and `${out}.answers.json` are BOTH written before this returns —
 * `bd ateam-59k.1`'s settled design states the stub is emitted "beside
 * --out", and there is no partial-success story worth threading here the way
 * `label sample`'s meta-write-failure path has one (`cli/label.ts`'s ORDER
 * MATTERS comment): unlike that meta file, the answers stub is not optional
 * scaffolding around an already-complete command — without it there is
 * nothing for the operator to judge into, so a failed second write is left
 * to propagate and fail the command, not swallowed as a warning.
 */
function runSpotcheckDrawCli(argv: readonly string[], dbPath: string, logger: Logger): number {
  const options = parseSpotcheckDrawArgs(argv) // throws UsageError before any store opens

  const store = openStore({ path: dbPath, logger })
  try {
    const result = runSpotcheckDraw(
      { query: store.query, logger },
      { seed: options.seed, nPerSide: options.nPerSide },
    )

    writeArtifactFile(options.out, result.artifactJson)
    const answersPath = `${options.out}.answers.json`
    writeArtifactFile(answersPath, result.answersJson)

    process.stdout.write(
      `label spotcheck draw: drew ${String(result.acceptedDrawn)} accepted + ` +
        `${String(result.rejectedDrawn)} rejected, wrote ${options.out} and ${answersPath}\n` +
        `Judge every item in ${answersPath} (fill in human: true/false), then run:\n` +
        `  ateam label spotcheck score --in ${options.out} --answers ${answersPath}\n`,
    )
    return EXIT_OK
  } finally {
    store.close()
  }
}

/**
 * `label spotcheck score`'s branch. `scoreSpotcheck` (`src/app/spotcheck.ts`)
 * owns every decision; this function reads bytes, queries the store, and
 * prints.
 *
 * EXITS NON-ZERO on any disagreement, matching `bd ateam-59k.1`'s settled
 * design ("`score` EXITS NON-ZERO on any disagreement — criterion 2 is a
 * gate, and a gate that prints a number for a human to interpret is one
 * someone forgets to interpret"). `EXIT_FATAL` (1), not `EXIT_CHECK_FAILED`
 * (3): unlike `corpus verify`'s reconciliation checks — which compare two
 * independently-computed numbers and can legitimately disagree while both
 * computations ran correctly — a spotcheck disagreement means the FILTER
 * itself misjudged a real record, which is `corpus verify`'s own framing of
 * `EXIT_FATAL` ("it ran and failed") rather than "the harness ran to
 * completion and the corpus disagrees with the code" (`errors.ts`'s
 * `EXIT_CHECK_FAILED` doc comment) — here the code doing the disagreeing
 * (`humanPromptText`) is the thing under test, not an independent check.
 */
function runSpotcheckScoreCli(argv: readonly string[], dbPath: string, logger: Logger): number {
  const options = parseSpotcheckScoreArgs(argv) // throws UsageError before any I/O

  const sampleBytes = readFileBytes(options.in).toString('utf8')
  const answersBytes = readFileBytes(options.answers).toString('utf8')

  const store = openStore({ path: dbPath, logger })
  try {
    const result = scoreSpotcheck({ query: store.query }, { sampleBytes, answersBytes })

    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(
        [
          `label spotcheck score: ${String(result.total)} judged, ${String(result.disagreements.length)} disagreement(s)`,
          `  accepted side judged human  ${String(result.acceptedJudgedHuman)}`,
          `  rejected side judged human  ${String(result.rejectedJudgedHuman)}`,
          ...result.disagreements.map(
            (d) =>
              `  DISAGREE  ${d.promptUuid}  recorded=${String(d.recordedIsHuman)} judged=${String(d.judgedHuman)}` +
              (d.reason === null ? '' : ` reason=${d.reason}`),
          ),
          '',
        ].join('\n'),
      )
    }

    return result.disagreements.length === 0 ? EXIT_OK : EXIT_FATAL
  } finally {
    store.close()
  }
}

export function runLabelSpotcheck(argv: readonly string[], dbPath: string, logger: Logger): number {
  const [subcommand, ...rest] = argv
  if (subcommand === 'draw') return runSpotcheckDrawCli(rest, dbPath, logger)
  if (subcommand === 'score') return runSpotcheckScoreCli(rest, dbPath, logger)

  throw new UsageError('usage: ateam label spotcheck <draw|score> ...')
}
