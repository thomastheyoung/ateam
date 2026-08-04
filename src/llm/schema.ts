import { z } from 'zod'

/**
 * The classifier's output schema and taxonomy prompt.
 *
 * Shared between client.ts (live) and recorded.ts (fixture replay) so both
 * validate against exactly the same shape — a fixture that drifts from what
 * the live client actually parses would pass tests while silently no longer
 * describing production behavior.
 */

/** Mirrors domain/labels.ts LabelValues, minus the two fields the classifier does not set (promptUuid, confidence lives alongside it). */
export const classificationSchema = z.object({
  isFeedback: z.boolean(),
  tier: z.enum(['executable', 'judged', 'one-off']).nullable(),
  crossProject: z.boolean().nullable(),
  dimension: z.enum(['process', 'output']).nullable(),
  polarity: z.enum(['standing', 'negative', 'praise']).nullable(),
  /** The model's self-reported confidence in [0, 1]. Drives escalation. */
  confidence: z.number().min(0).max(1),
})

export type ClassificationSchema = z.infer<typeof classificationSchema>

/**
 * The taxonomy, sent as a cached system prompt ahead of every item in a
 * batch. Long and mostly stable by design — see the cache-minimum guard in
 * client.ts, which exists because a short taxonomy silently fails to cache.
 */
export const TAXONOMY_SYSTEM_PROMPT =
  `You are classifying prompts from a coding agent's conversation history against a fixed taxonomy. For each prompt, decide:

1. isFeedback (boolean): Is this prompt feedback about the agent's prior work, as opposed to a fresh task request, a question, or neutral conversation? Feedback corrects, praises, or comments on something the agent already did — "that's wrong", "good job", "use tabs not spaces next time" — rather than asking for new work.

2. tier (only if isFeedback; otherwise null): Feedback falls into exactly one of three tiers.
   - "executable": The correction compiles to a deterministic, mechanically checkable rule — a lint rule, a formatting preference, a naming convention, an exact command to run or avoid. A machine could verify compliance without judgment.
   - "judged": The correction requires holistic judgment to verify — "this explanation is too verbose", "the design doesn't fit the existing architecture". A verifier would need to read the artifact and use discretion, not just check a rule.
   - "one-off": The correction is specific to this exact situation and does not generalize into a standing rule — a one-time fix for a particular bug or a request that only makes sense in this exact context.

3. crossProject (only if isFeedback; otherwise null): Does this feedback read as a standing preference the user would want applied in other projects (true), or is it specific to the conventions of this one project/codebase (false)?

4. dimension (only if isFeedback; otherwise null): Is the feedback about *how* the work was done ("process" — e.g. "you should have asked before deleting that file", "run the tests before committing") or about the *artifact produced* ("output" — e.g. "this function is too long", "the copy is inconsistent")?

5. polarity (only if isFeedback; otherwise null): Is this a "standing" preference stated neutrally for future reference, "negative" corrective feedback about something done wrong, or "praise" for something done well?

6. confidence: Your confidence in this classification as a number between 0 and 1. Use confidence below 0.7 when the prompt is genuinely ambiguous between tiers or dimensions, when it could plausibly be feedback or not, or when the taxonomy does not cleanly apply. Do not hedge reflexively — most prompts are unambiguous and should score above 0.85.

Rules:
- If isFeedback is false, set tier, crossProject, dimension, and polarity all to null. Do not guess values for a non-feedback prompt.
- Judge each prompt independently and only on its own text. You are not shown surrounding conversation.
- When multiple tiers could apply, prefer the more specific: "executable" over "judged" over "one-off".
- A prompt that only asks a question, requests new work, or makes small talk is not feedback, even if it references past work neutrally (e.g. "can you also fix the login page" is a task request, not feedback on the login page).` as const

/** Model-agnostic; the same shape is used for the bulk and adjudication passes. */
export const CLASSIFICATION_MAX_TOKENS = 512

/** Below this, an item is treated as low-confidence and eligible for escalation. */
export const DEFAULT_ESCALATION_THRESHOLD = 0.7
