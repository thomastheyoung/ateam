import type { Prompt } from '../domain/index.ts'
import { FatalError } from '../domain/index.ts'
import type { Logger } from '../domain/logging.ts'
import type { QueryApi } from '../store/types.ts'
import {
  buildAnswersStub,
  drawSpotcheck,
  parseAnswers,
  rejectionReason,
  serializeAnswers,
  serializeSpotcheck,
  type AnswersStub,
  type RejectionReason,
} from '../label/spotcheck.ts'

/**
 * `label spotcheck draw`/`label spotcheck score`'s use-case logic — the
 * tested half of both commands, mirroring `app/sample.ts`'s layering (its
 * doc comment states why: `src/cli/**` is excluded from coverage and capped
 * near 100 lines per command, so every decision lives here). Neither function
 * below does I/O of its own — no `node:fs`, no `process.stdout` — each
 * returns bytes and lets `src/cli/label-spotcheck.ts` write/print them.
 *
 * NO `LabelApi` IMPORT ANYWHERE IN THIS FILE, and its absence is the
 * enforcement mechanism for `bd ateam-59k.1`'s settled design point 4: a
 * spotcheck draw
 * must never be persisted to `label_sets`/`label_items`, because a persisted
 * set would be indistinguishable from an ordinary labeling set and `label
 * review` would happily collect five-field feedback labels over 50 machine-
 * rejected records that were never meant to enter the evaluation set at all.
 * Judgments live in the `--answers` JSON file only.
 */

const HUMAN_FILTER: {
  readonly human: 'only'
  readonly finalPathOnly: true
  readonly depth1Only: true
} = { human: 'only', finalPathOnly: true, depth1Only: true }
const REJECTED_FILTER: {
  readonly human: 'excluded'
  readonly finalPathOnly: true
  readonly depth1Only: true
} = { human: 'excluded', finalPathOnly: true, depth1Only: true }

export interface SpotcheckDrawOptions {
  readonly seed: number
  readonly nPerSide: number
}

export interface SpotcheckDrawDeps {
  readonly query: QueryApi
  readonly logger: Logger
}

export interface SpotcheckDrawResult {
  /** Bytes for `--out` — `serializeSample`-shaped, sharing criterion 3's byte-identity guarantee. */
  readonly artifactJson: string
  /** Bytes for the sibling answers stub, `${out}.answers.json`. */
  readonly answersJson: string
  readonly acceptedDrawn: number
  readonly rejectedDrawn: number
}

/**
 * Draws `nPerSide` accepted + `nPerSide` rejected prompts and returns both
 * artifacts' bytes.
 *
 * `REJECTED_FILTER`'s `depth1Only: true` is the same reasoning
 * `SAMPLE_PROMPT_FILTER` states (`label/sample.ts:184-196`), restated here for
 * the rejected side specifically: subagent transcripts are dense with
 * tool-result user records (spec:352), so an all-depth rejected draw would be
 * overwhelmingly depth-3/5 noise rather than the near-miss cases R1-R4 exist
 * to probe, and the rejected population must match the SAME depth-1
 * denominator the accepted side already does.
 *
 * SHORT-POPULATION WARNING mirrors `runSampleDraw`'s (`app/sample.ts:84-89`):
 * a stratum too small to fill its allocation is a real, legal corpus state
 * (a fresh or small corpus), not a bug, but it must never be silent. Checked
 * per side against what was actually requested (`nPerSide`), not against the
 * post-water-fill total — a caller reading only "did I get 100 items" cannot
 * tell "R3 was naturally small" from "R3 was accidentally starved by a
 * broken allocator", and this warning exists so that distinction is visible
 * even when the total still came out at 100 via water-fill from other
 * strata.
 */
export function runSpotcheckDraw(
  deps: SpotcheckDrawDeps,
  opts: SpotcheckDrawOptions,
): SpotcheckDrawResult {
  const accepted = deps.query.prompts(HUMAN_FILTER)
  const rejected = deps.query.prompts(REJECTED_FILTER)

  const result = drawSpotcheck(accepted, rejected, opts.nPerSide, opts.seed)

  if (result.acceptedDrawn < opts.nPerSide) {
    deps.logger.warn('spotcheck accepted population smaller than requested', {
      requested: opts.nPerSide,
      drawn: result.acceptedDrawn,
    })
  }
  if (result.rejectedDrawn < opts.nPerSide) {
    deps.logger.warn('spotcheck rejected population smaller than requested', {
      requested: opts.nPerSide,
      drawn: result.rejectedDrawn,
      // Per-reason sizes, so the warning names WHICH stratum was short —
      // "R3 had only 3 records" is actionable; "rejected side was short" is
      // not, on a population where R1 alone could be in the thousands.
      r1: result.rejectedBucketSizes.R1,
      r2: result.rejectedBucketSizes.R2,
      r3: result.rejectedBucketSizes.R3,
      r4: result.rejectedBucketSizes.R4,
    })
  }

  return {
    artifactJson: serializeSpotcheck(result.artifact),
    answersJson: serializeAnswers(buildAnswersStub(result.artifact)),
    acceptedDrawn: result.acceptedDrawn,
    rejectedDrawn: result.rejectedDrawn,
  }
}

/**
 * One disagreement between a hand judgment and the store's recorded verdict.
 *
 * `reason` is `null` for a disagreement on the ACCEPTED side — R1-R4 only
 * classify REJECTIONS, so a human judging an accepted item "not human" has no
 * rejection reason to report, only the fact of the disagreement itself.
 */
export interface Disagreement {
  readonly promptUuid: string
  readonly recordedIsHuman: boolean
  readonly judgedHuman: boolean
  readonly reason: RejectionReason | null
}

export interface SpotcheckScoreDeps {
  readonly query: QueryApi
}

export interface SpotcheckScoreOptions {
  readonly sampleBytes: string
  readonly answersBytes: string
}

export interface SpotcheckScoreResult {
  readonly total: number
  readonly disagreements: readonly Disagreement[]
  readonly acceptedJudgedHuman: number
  readonly rejectedJudgedHuman: number
}

/**
 * Builds a uuid -> `Prompt` index by fetching BOTH populations, once.
 *
 * `QueryApi` has no `promptByUuid` and `PromptFilter` has no uuid clause, so
 * there is no narrower query than "the accepted population plus the rejected
 * population" available at this boundary. Fetching once and indexing —
 * rather than querying per answers-file entry — keeps `scoreSpotcheck` at
 * two store round trips regardless of how many of the 100 items are being
 * scored.
 */
function indexByUuid(query: QueryApi): ReadonlyMap<string, Prompt> {
  const all = [...query.prompts(HUMAN_FILTER), ...query.prompts(REJECTED_FILTER)]
  const index = new Map<string, Prompt>()
  for (const prompt of all) {
    index.set(prompt.uuid, prompt)
  }
  return index
}

/**
 * Scores a judged answers file against the store's CURRENT verdict.
 *
 * THE VERDICT IS NEVER STORED. `--in`'s artifact carries no verdict field
 * (`SpotcheckItem` is `SampleItem`, unmodified), so this function re-queries
 * `is_human` from the store, for the SAME promptUuid, at score time — never
 * from anything written at draw time. `bd ateam-59k.1`'s settled design
 * calls this STRONGER than storing the verdict: if a rescan between draw and
 * judgment flips a prompt's `is_human` (a filter bug fix landing mid-session,
 * say), that flip is ITSELF a criterion-2 finding — it surfaces here as a
 * disagreement between the judgment and the NEW verdict, and as an
 * off-balance accepted/rejected split, rather than silently vanishing behind
 * a verdict frozen at draw time that no longer matches what the filter would
 * say today.
 *
 * REFUSES a stub with any remaining `human: null` — `parseAnswers` parses
 * such a file without complaint (parsing and the "is this ready to score"
 * precondition are different concerns, see that function's doc comment), so
 * this is the one place that precondition is actually enforced.
 *
 * `promptUuid` NOT FOUND in either population is a `FatalError`, not a
 * skipped item: `--in` and `--answers` are supposed to describe the SAME
 * drawn artifact, and a uuid absent from both `HUMAN_FILTER` and
 * `REJECTED_FILTER` populations means either the answers file does not match
 * this database, or the prompt has been deleted from the store (a rescan
 * that pruned the file it came from) — both are misconfigurations criterion
 * 2 cannot silently score around.
 */
export function scoreSpotcheck(
  deps: SpotcheckScoreDeps,
  opts: SpotcheckScoreOptions,
): SpotcheckScoreResult {
  const answers = parseAnswers(opts.answersBytes)
  assertNoBlanks(answers)

  // sampleBytes is read to confirm --in and --answers describe the same
  // artifact (same promptUuid set) — see the length/set check below — even
  // though scoring itself only needs the answers file's uuids and verdicts.
  const sample = JSON.parse(opts.sampleBytes) as { items?: readonly { promptUuid?: unknown }[] }
  const sampleUuids = new Set((sample.items ?? []).map((item) => String(item.promptUuid)))
  const answerUuids = new Set(answers.answers.map((entry) => entry.promptUuid))
  if (sampleUuids.size !== answerUuids.size || [...sampleUuids].some((u) => !answerUuids.has(u))) {
    throw new FatalError(
      'our-schema-violation',
      '--answers does not match --in: the two files describe different draws',
    )
  }

  const index = indexByUuid(deps.query)

  const disagreements: Disagreement[] = []
  let acceptedJudgedHuman = 0
  let rejectedJudgedHuman = 0

  for (const entry of answers.answers) {
    const prompt = index.get(entry.promptUuid)
    if (prompt === undefined) {
      throw new FatalError(
        'our-schema-violation',
        `spotcheck answers: promptUuid ${entry.promptUuid} not found in either the accepted or rejected population`,
      )
    }
    // Non-null by construction: assertNoBlanks already rejected any entry
    // whose `human` is null, so every entry reaching this loop carries a
    // real boolean judgment.
    const judgedHuman = entry.human === true

    if (prompt.isHuman) acceptedJudgedHuman += judgedHuman ? 1 : 0
    else rejectedJudgedHuman += judgedHuman ? 1 : 0

    if (judgedHuman !== prompt.isHuman) {
      disagreements.push({
        promptUuid: entry.promptUuid,
        recordedIsHuman: prompt.isHuman,
        judgedHuman,
        reason: prompt.isHuman
          ? null
          : rejectionReason(
              { originKind: prompt.originKind, source: prompt.source, text: prompt.text },
              prompt.isHuman,
            ),
      })
    }
  }

  return {
    total: answers.answers.length,
    disagreements,
    acceptedJudgedHuman,
    rejectedJudgedHuman,
  }
}

function assertNoBlanks(answers: AnswersStub): void {
  const blanks = answers.answers.filter((entry) => entry.human === null)
  if (blanks.length > 0) {
    throw new FatalError(
      'our-schema-violation',
      `spotcheck answers: ${String(blanks.length)} item(s) still have human: null — judge every item before scoring`,
    )
  }
}
