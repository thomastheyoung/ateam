import type {
  FeedbackDimension,
  FeedbackPolarity,
  FeedbackTier,
  Label,
  LabelSetId,
  SampleItem,
} from '../domain/index.ts'
import { FatalError } from '../domain/index.ts'
import type { LabelApi } from '../store/types.ts'

/**
 * `label report` — inter-rater agreement and class balance over a labeled set.
 *
 * This is OUR data (ADR-0004): every row here was written by `review.ts` or a
 * machine pass, never parsed from the corpus, so a broken invariant is a bug
 * in this codebase and gets `FatalError`, not a reported anomaly. The one
 * invariant that matters most is the hash: `label_items.prompt_sha256` was
 * frozen at draw time, `labels.prompt_sha256` was stamped when the label was
 * entered, and if they disagree the labeler was shown different text than
 * what `label_items` claims — silently, because nothing else would notice.
 * That poisons every M1 score with no error message ever, which is exactly
 * why the check is fatal rather than a warning line in a report.
 */

/** Machine-run parameters recorded before the hand-labeling pass began. */
export interface MachineRunParams {
  readonly n: number
  readonly seed: number
  readonly model: string
  readonly promptHash: string
  /** The machine pass's observed feedback rate — the prior `p` for criterion 4's band. */
  readonly observedFeedbackRate: number
}

/** Criterion 4's pre-committed band: `p ± 3σ`, `σ = sqrt(p(1-p)/200)`. */
export interface FeedbackRateBand {
  readonly p: number
  readonly sigma: number
  readonly lower: number
  readonly upper: number
}

/**
 * Computes the band from a machine-run prior.
 *
 * `p` must come from `data/labels/machine-run.json`, recorded from the
 * CURRENT corpus's machine pass — never hardcoded. The idea doc's 16.6%
 * anchor was measured on a 19-project corpus that has since roughly doubled;
 * a band built on that stale number would flag a legitimately shifted rate
 * and force exactly the "explained away" failure criterion 4 exists to
 * prevent. The 200 in the denominator is the labeled-set size the spec
 * targets (`sqrt(p(1-p)/200)`), not `params.n` — the machine pass may be run
 * over a larger or smaller batch than the 200 hand labels the band is sized
 * for, and the spec pins 200 explicitly rather than deriving it from the
 * machine run's sample size.
 */
export function computeFeedbackRateBand(params: MachineRunParams): FeedbackRateBand {
  const p = params.observedFeedbackRate
  if (!(p >= 0 && p <= 1)) {
    throw new FatalError(
      'invariant-violation',
      `observedFeedbackRate must be in [0, 1], got ${String(p)}`,
    )
  }
  const sigma = Math.sqrt((p * (1 - p)) / 200)
  return { p, sigma, lower: p - 3 * sigma, upper: p + 3 * sigma }
}

/** Whether an observed hand-labeled rate falls inside the pre-committed band. */
export function isWithinBand(observedRate: number, band: FeedbackRateBand): boolean {
  return observedRate >= band.lower && observedRate <= band.upper
}

export interface ClassBalance {
  readonly total: number
  readonly feedbackCount: number
  readonly feedbackRate: number
  readonly byTier: Readonly<Record<FeedbackTier, number>>
  readonly byDimension: Readonly<Record<FeedbackDimension, number>>
  readonly byPolarity: Readonly<Record<FeedbackPolarity, number>>
  readonly crossProjectCount: number
}

const TIER_KEYS: readonly FeedbackTier[] = ['executable', 'judged', 'one-off']
const DIMENSION_KEYS: readonly FeedbackDimension[] = ['process', 'output']
const POLARITY_KEYS: readonly FeedbackPolarity[] = ['standing', 'negative', 'praise']

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>
  for (const key of keys) out[key] = 0
  return out
}

/** Class balance across the taxonomy for one labeler's rows. */
export function computeClassBalance(rows: readonly Label[]): ClassBalance {
  const byTier = zeroCounts(TIER_KEYS)
  const byDimension = zeroCounts(DIMENSION_KEYS)
  const byPolarity = zeroCounts(POLARITY_KEYS)
  let feedbackCount = 0
  let crossProjectCount = 0

  for (const row of rows) {
    if (!row.isFeedback) continue
    feedbackCount += 1
    if (row.tier !== null) byTier[row.tier] += 1
    if (row.dimension !== null) byDimension[row.dimension] += 1
    if (row.polarity !== null) byPolarity[row.polarity] += 1
    if (row.crossProject === true) crossProjectCount += 1
  }

  return {
    total: rows.length,
    feedbackCount,
    feedbackRate: rows.length === 0 ? 0 : feedbackCount / rows.length,
    byTier,
    byDimension,
    byPolarity,
    crossProjectCount,
  }
}

/** Simple observed agreement: the share of items where both labelers agree `isFeedback`. */
export interface FeedbackAgreement {
  readonly comparedCount: number
  readonly agreeCount: number
  readonly agreementRate: number
  /** Cohen's kappa, correcting for chance agreement given each labeler's marginal rate. */
  readonly kappa: number
}

/**
 * Agreement between two labelers' `isFeedback` calls over the prompts both
 * labeled. Prompts labeled by only one side are excluded — there is nothing
 * to compare agreement against for those.
 */
export function computeFeedbackAgreement(
  humanRows: readonly Label[],
  machineRows: readonly Label[],
): FeedbackAgreement {
  const machineByPrompt = new Map(machineRows.map((row) => [row.promptUuid, row]))

  let comparedCount = 0
  let agreeCount = 0
  // Contingency cells for Cohen's kappa: only the three needed to derive each
  // labeler's marginal true-rate. The fourth cell (both false) is implied by
  // `comparedCount` and never used, so it is not tracked.
  let bothTrue = 0
  let humanTrueOnly = 0
  let machineTrueOnly = 0

  for (const humanRow of humanRows) {
    const machineRow = machineByPrompt.get(humanRow.promptUuid)
    if (machineRow === undefined) continue

    comparedCount += 1
    const h = humanRow.isFeedback
    const m = machineRow.isFeedback
    if (h === m) agreeCount += 1

    if (h && m) bothTrue += 1
    else if (h && !m) humanTrueOnly += 1
    else if (!h && m) machineTrueOnly += 1
  }

  if (comparedCount === 0) {
    return { comparedCount: 0, agreeCount: 0, agreementRate: 0, kappa: 0 }
  }

  const observedAgreement = agreeCount / comparedCount
  const humanTrueRate = (bothTrue + humanTrueOnly) / comparedCount
  const machineTrueRate = (bothTrue + machineTrueOnly) / comparedCount
  const chanceAgreement =
    humanTrueRate * machineTrueRate + (1 - humanTrueRate) * (1 - machineTrueRate)

  // kappa is undefined (0/0) when chance agreement is 1 — every row on both
  // sides is the same value, so there is no variance to explain. Reported as
  // 0 (no information beyond chance) rather than NaN, which would otherwise
  // leak into any report that formats this value.
  const kappa =
    chanceAgreement >= 1 ? 0 : (observedAgreement - chanceAgreement) / (1 - chanceAgreement)

  return { comparedCount, agreeCount, agreementRate: observedAgreement, kappa }
}

export interface LabelReport {
  readonly humanBalance: ClassBalance
  readonly band: FeedbackRateBand
  readonly withinBand: boolean
  readonly agreement: FeedbackAgreement | null
}

/**
 * Hard-fails if any label row's `promptSha256` disagrees with the frozen
 * `label_items` row it belongs to.
 *
 * This is the one check in this module that must never be downgraded to a
 * warning. `label_items` is the frozen sample — text and hash copied in at
 * draw time and never re-read from `prompts` — and `labels.promptSha256` is
 * stamped independently when a labeler answers. Agreement between the two is
 * what proves the labeler saw the text `label_items` says they saw. A silent
 * mismatch means some later drift (a re-drawn sample under an old id, a
 * migration bug, manual data surgery) has misaligned the evaluation set, and
 * every M1 score computed against it would be wrong with nothing to flag it.
 */
function verifyHashesOrFail(items: readonly SampleItem[], rows: readonly Label[]): void {
  const expected = new Map(items.map((item) => [item.promptUuid, item.promptSha256]))

  for (const row of rows) {
    const frozenHash = expected.get(row.promptUuid)
    if (frozenHash === undefined) {
      throw new FatalError(
        'invariant-violation',
        `label row for prompt ${row.promptUuid} (labeler ${row.labeler}) has no matching label_items row`,
      )
    }
    if (frozenHash !== row.promptSha256) {
      throw new FatalError(
        'invariant-violation',
        `promptSha256 mismatch for prompt ${row.promptUuid} (labeler ${row.labeler}): ` +
          `label_items has ${frozenHash}, label row has ${row.promptSha256} — the evaluation set is misaligned`,
      )
    }
  }
}

/**
 * Builds the full report for one label set: class balance, criterion 4's
 * band check, and human/machine agreement when a machine pass exists.
 *
 * `machineLabeler` defaults to undefined, meaning "no machine comparison" —
 * agreement is `null` rather than a zeroed-out struct, so a report renderer
 * can distinguish "no machine pass has run yet" from "the machine pass
 * disagreed with every human label."
 */
export function buildLabelReport(
  labelApi: LabelApi,
  labelSetId: LabelSetId,
  band: FeedbackRateBand,
  machineLabeler?: `machine:${string}`,
): LabelReport {
  const items = labelApi.sampleItems(labelSetId)
  const humanRows = labelApi.labels(labelSetId, 'human')
  const machineRows =
    machineLabeler === undefined ? [] : labelApi.labels(labelSetId, machineLabeler)

  // Every row this report touches is checked, human and machine alike — a
  // misaligned machine row would silently poison the agreement computation
  // the same way a misaligned human row poisons class balance.
  verifyHashesOrFail(items, [...humanRows, ...machineRows])

  const humanBalance = computeClassBalance(humanRows)
  const withinBand = isWithinBand(humanBalance.feedbackRate, band)
  const agreement =
    machineLabeler === undefined ? null : computeFeedbackAgreement(humanRows, machineRows)

  return { humanBalance, band, withinBand, agreement }
}
