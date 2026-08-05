import type { LabelSetId } from '../domain/index.ts'
import type { LabelApi } from '../store/types.ts'
import {
  runReview,
  type ReviewDeps,
  type ReviewInput,
  type ReviewOutput,
  type ReviewSummary,
} from '../label/review.ts'
import { UsageError } from './usage.ts'
import { ReviewAborted } from './review-io.ts'

/**
 * `label review`'s use-case logic — the tested half of the command, mirroring
 * `src/app/sample.ts`'s split: `src/cli/**` is excluded from coverage
 * (`vitest.config.ts`), so every decision this command makes lives here, not
 * in `src/cli/label.ts`. `src/label/review.ts` (`runReview`) is BYTE-FROZEN —
 * this module wraps it rather than modifying it, exactly as `runSampleDraw`
 * wraps `drawSampleFromStore` without touching `src/label/sample.ts`.
 *
 * Two responsibilities `runReview` deliberately does not have, because they
 * are use-case concerns rather than core review-loop concerns (bd
 * ateam-cim.39, comment 2026-08-05 14:58):
 *
 *  1. THE EMPTY/UNKNOWN-SET GUARD. `LabelApi` has no existence check for a
 *     `labelSetId` (`src/store/types.ts:244-277` — `createSample`,
 *     `sampleItems`, `upsertLabel`, `labels`, that is the whole surface).
 *     `sampleItems` on an unknown id just returns `[]`, same as a label set
 *     that legitimately holds zero items. `runReviewSession` reads both
 *     `sampleItems` and `labels(id, 'human')` BEFORE calling `runReview` and
 *     turns "nothing to show" into an explicit outcome instead of letting
 *     `runReview` silently report `total: 0`.
 *  2. THE EOF-ABORT TRANSLATION. `runReview` has no concept of "the input
 *     stream closed" — that is `src/app/review-io.ts`'s `ReviewAborted`,
 *     thrown by the CLI's readline adapter and translated by
 *     `translateAskError`. This module is the only place that catches it.
 */

export interface RunReviewSessionDeps {
  readonly labels: LabelApi
  readonly input: ReviewInput
  readonly output: ReviewOutput
  /** Wall-clock source for `labeledAt`, forwarded to `runReview` unchanged. */
  readonly now?: () => string
}

export interface RunReviewSessionOptions {
  readonly labelSetId: LabelSetId
  /**
   * For the guard's error message only — never touched by `runReview` itself.
   * Naming it is what lets an operator tell "wrong id" from "wrong database"
   * apart, per the acceptance criterion in bd ateam-cim.39.
   */
  readonly dbPath: string
}

/**
 * `runReviewSession`'s result, as a DISCRIMINATED UNION rather than an
 * optional `summary` field.
 *
 * `{ outcome: 'nothing-to-do' } | { outcome: 'completed'; summary }` makes
 * "print `summary`" a compile error on the `nothing-to-do` arm, because there
 * is no `summary` to read. A `summary?: ReviewSummary` shape would instead let
 * a caller reach for `result.summary` on a set that was never opened and get
 * `undefined` silently — the exact "collapse two states into one optional"
 * mistake this codebase's other discriminated unions (e.g.
 * `SampleDrawResult.persist()`'s two inhabitants) are written to avoid.
 */
export type RunReviewSessionResult =
  | { readonly outcome: 'nothing-to-do'; readonly labelSetId: LabelSetId; readonly total: number }
  | { readonly outcome: 'completed'; readonly summary: ReviewSummary }

/**
 * Runs one `label review` invocation: guards against an empty/unknown label
 * set, prints the session banner, delegates the actual labeling loop to the
 * frozen `runReview`, and translates a clean EOF into a successful exit.
 *
 * GUARD, run before `runReview` is ever called. `items.length === 0`
 * deliberately collapses TWO cases — an unknown `labelSetId` and a label set
 * that legitimately holds zero items — into the same `UsageError`. Both are
 * unusable for a review session, so both are invocation errors (exit 2, "you
 * invoked this wrongly" — `src/domain/errors.ts:66-72`), not a run that
 * happened to do nothing. The message names BOTH the label set id and the db
 * path, because a typo in either produces the identical symptom and the
 * message is the operator's only way to tell which one is wrong; it also
 * points at `label sample`, which is the only place a label set id is ever
 * printed (`src/cli/label.ts:47-50`).
 *
 * `runReview` re-reads `sampleItems`/`labels` internally after this guard
 * already read them. That is HARMLESS and intentional — `runReview` is
 * byte-frozen and stays that way, so the guard is a use-case-layer concern
 * layered on top, not a restructuring of the core loop. Do not "optimize" the
 * double read away.
 *
 * EOF REPORTING (the corrected design from bd ateam-cim.39, comment
 * 2026-08-05 15:43, which supersedes the issue description): when the input
 * stream closes, `src/cli/review-tty.ts`'s adapter rejects the in-flight
 * `ask()` call, `translateAskError` turns that into `ReviewAborted`, and it
 * propagates up through `runReview` (which has no try/catch of its own) to
 * this function. Because it propagates as a THROWN exception rather than a
 * returned value, `runReview`'s in-progress `ReviewSummary` — the counts this
 * function would otherwise want to report — is LOST; there is no partial
 * summary sitting in a local variable to salvage, only the exception.
 *
 * Two options were available: (a) fabricate a summary from only what this
 * function knows for certain (the pre-flight counts) and mark it visibly
 * incomplete, or (b) re-derive the real counts from the store, which is the
 * only place the ground truth of "what got persisted" actually lives —
 * `upsertLabel` (`src/label/review.ts:207`) is the last thing that runs before
 * an abort can occur, so by the time `ReviewAborted` reaches this catch block
 * every answered item is already durably committed (autocommit — no
 * transaction wraps the review loop; see bd ateam-cim.39, comment 2026-08-05
 * 15:43, D3). (b) is chosen: this function re-reads `labels(id, 'human')`
 * after the abort and compares its size against `alreadyDone.size` captured
 * before the session started, which is exactly `labeledThisSession` — the same
 * quantity `runReview` computes internally, just read from its externally
 * observable effect instead of from a value that was thrown away. This is not
 * duplicated bookkeeping so much as reading the one shared source of truth
 * (the store) that both `runReview` and this fallback agree on; it does not
 * recompute anything `runReview` decided — it counts what `runReview` already
 * wrote. It cannot drift by re-counting an item that was already labeled,
 * either, because `runReview` skips those before ever asking
 * (`src/label/review.ts:184`), so the set arithmetic is exact.
 *
 * The one case it CAN over-report is a second writer against the same label
 * set concurrently — another `label review`, or anything else writing `human`
 * rows. That inflates `doneNow` and therefore the count. It is not guarded
 * here because nothing else in this command guards against it either, and the
 * consequence is a wrong number in a closing summary rather than a wrong
 * label; a third option (wrapping the injected `labels` in a counting
 * decorator so the count comes from call sites rather than the store) would
 * be immune to it, and is the right change if concurrent sessions ever become
 * a real workflow.
 * `quit` is reported `false`: `runReview`'s own `quit` flag means the `:q`
 * sentinel specifically (`src/label/review.ts:143-147`), which EOF is not.
 * This keeps the acceptance criterion — "EOF exits 0 cleanly with everything
 * answered persisted" — literally true rather than approximated.
 */
export async function runReviewSession(
  deps: RunReviewSessionDeps,
  options: RunReviewSessionOptions,
): Promise<RunReviewSessionResult> {
  const { labels, input, output } = deps
  const { labelSetId, dbPath } = options

  const items = labels.sampleItems(labelSetId)
  if (items.length === 0) {
    throw new UsageError(
      `label set ${String(labelSetId)} has no items in ${dbPath} — check the id against ` +
        `what 'label sample' printed when it created the set, and that --db points at the ` +
        `right database file`,
    )
  }

  const alreadyDone = new Set(labels.labels(labelSetId, 'human').map((label) => label.promptUuid))
  if (items.every((item) => alreadyDone.has(item.promptUuid))) {
    // Printed HERE rather than in `src/cli/label.ts`, for the same reason this
    // module exists at all: `src/cli/**` is excluded from coverage
    // (`vitest.config.ts:11`), and cim.39's acceptance criterion names this
    // message specifically ("all-labeled exits 0 with a message"). A criterion
    // whose only assertion sits in the uncovered layer is a criterion nothing
    // tests. The banner below is printed here for the same reason, so the two
    // sibling outcomes stay consistent about who owns operator output.
    output.write(
      `Label set ${String(labelSetId)}: all ${String(items.length)} item(s) already labeled — ` +
        `nothing to do.\n`,
    )
    return { outcome: 'nothing-to-do', labelSetId, total: items.length }
  }

  output.write(
    [
      `Reviewing label set ${String(labelSetId)}: ${String(items.length)} item(s), ` +
        `${String(alreadyDone.size)} already answered.`,
      "Type ':q' at an item's first prompt (Is this feedback?) to end the session early.",
      'Everything already answered is saved — it is safe to stop and resume later.',
      '',
    ].join('\n'),
  )

  const reviewDeps: ReviewDeps = {
    labels,
    input,
    output,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  }

  try {
    const summary = await runReview(reviewDeps, { labelSetId })
    output.write(
      `\nSession complete: ${String(summary.labeledThisSession)} labeled this session, ` +
        `${String(summary.total)} total in the set.\n`,
    )
    return { outcome: 'completed', summary }
  } catch (error) {
    if (error instanceof ReviewAborted) {
      const doneNow = labels.labels(labelSetId, 'human').length
      const summary: ReviewSummary = {
        total: items.length,
        alreadyLabeled: alreadyDone.size,
        labeledThisSession: doneNow - alreadyDone.size,
        quit: false,
      }
      output.write(
        `\nInput closed (EOF): ${String(summary.labeledThisSession)} labeled this session, ` +
          `${String(summary.total)} total in the set. Answered items are saved; resume any time.\n`,
      )
      return { outcome: 'completed', summary }
    }
    throw error
  }
}
