import type { LabelSetId, RecordUuid } from './ids.ts'

/**
 * The labeling vocabulary — the hand-labeled evaluation set that M1's
 * classifier is scored against.
 *
 * The taxonomy follows the idea doc's measured findings: 16.6% of prompts are
 * feedback, split 41.5% executable / 41.5% judged / 17% one-off, with 71.7%
 * cross-project and an even process/output divide.
 */

/** Compiles to a deterministic check, needs a verifier agent, or neither. */
export type FeedbackTier = 'executable' | 'judged' | 'one-off'

/** Is this about *how* work is done, or about the artifact produced? */
export type FeedbackDimension = 'process' | 'output'

export type FeedbackPolarity = 'standing' | 'negative' | 'praise'

export interface LabelValues {
  readonly isFeedback: boolean
  /** Null unless `isFeedback`. */
  readonly tier: FeedbackTier | null
  readonly crossProject: boolean | null
  readonly dimension: FeedbackDimension | null
  readonly polarity: FeedbackPolarity | null
}

/** `human`, or `machine:<model>`. Both coexist; the human set is ground truth. */
export type Labeler = 'human' | `machine:${string}`

export interface Label extends LabelValues {
  readonly promptUuid: RecordUuid
  readonly labeler: Labeler
  readonly labeledAt: string
  /**
   * SHA-256 of the prompt text this label was applied to.
   *
   * A resumable labeling UI over a re-drawable sample is a classic off-by-one
   * factory, and a misaligned evaluation set poisons every M1 score with no
   * error message ever. `label report` hard-fails on a mismatch, which turns
   * the worst silent failure in the milestone into a loud one.
   */
  readonly promptSha256: string
  readonly notes?: string
}

export interface MachineLabel extends LabelValues {
  readonly promptUuid: RecordUuid
  readonly confidence: number
}

export type SampleStrategy = 'uniform' | 'stratified'

export interface SampleSpec {
  readonly id?: LabelSetId
  readonly n: number
  readonly seed: number
  readonly strategy: SampleStrategy
}

/**
 * One prompt in a drawn sample.
 *
 * `position` freezes the order, so a resumed labeling session presents prompts
 * in the same sequence — the ordering is part of the reproducibility guarantee
 * in success criterion 3, not a display detail.
 */
export interface SampleItem {
  readonly promptUuid: RecordUuid
  readonly position: number
  readonly text: string
  readonly promptSha256: string
}

/**
 * What crosses the network boundary to the classifier.
 *
 * Carries prompt text and a batch-local id and NOTHING else. No cwd, no git
 * branch, no session ids, no timestamps — paths and branch names are
 * themselves sensitive. The classifier's entry point takes this type and not a
 * bare array, so the spec's "the set of prompts sent is explicit and
 * reviewable, never the whole corpus implicitly" is a type signature rather
 * than a rule someone remembers.
 */
export interface PromptBatch {
  /** Path this batch was loaded from — it must come from disk, never a live query. */
  readonly sourcePath: string
  readonly items: readonly { readonly id: string; readonly text: string }[]
}
