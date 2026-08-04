import { createHash } from 'node:crypto'
import { HUMAN_PROMPT_SOURCES, type PromptSource } from '../domain/index.ts'

/**
 * The human-prompt filter and the prompt-text extraction rule, in one place.
 *
 * The spec states these as two adjacent rules and they are easy to mistake for
 * one. Extraction ("concatenate text blocks in document order joined by \n,
 * trim, treat empty as not-a-prompt") governs WHAT TEXT a record carries. The
 * filter is a three-way AND over `origin.kind`, `promptSource`, and that text
 * being non-empty, and governs WHETHER A PERSON TYPED IT. A module that owns
 * only the first cannot answer the second: eight of the eleven combinations
 * the corpus actually contains differ only in the two fields extraction never
 * sees, so a test of extraction alone passes every row while proving nothing.
 *
 * Both live here because the cost of disagreement is asymmetric and silent:
 *
 *  - Disagree about extraction, and every hand-entered label fails its
 *    checksum — `labels.prompt_sha256` is computed by `label/` over text the
 *    normalizer stored, and the two must be byte-identical. That destroys the
 *    most expensive artifact in M0 with no error message.
 *  - Disagree about the filter, and the human-prompt count is wrong by up to
 *    27x with nothing to crash, because filtering on `type === "user"` alone
 *    reads ~100% where the true rate is 3.63% of depth-1 user records.
 *
 * `isHuman` on `Prompt` is defined as the result of `humanPromptText` being
 * non-null. ADR-0004 pins that it is "computed once, in corpus/, and carried";
 * this module is that once. Phase 2's normalizer calls it, stores the verdict,
 * and no downstream module re-derives it.
 *
 * Deliberately NOT importing `corpus/schema.ts`. Taking structural fields
 * rather than a Zod-inferred record keeps the dependency pointing one way —
 * the schemas can produce something assignable to `PromptFields`, while this
 * module never learns the schemas exist. That is what lets the fixture agent
 * and the walker agent work in parallel rather than in sequence.
 */

/**
 * The three fields the filter reads, and nothing else.
 *
 * `promptSource` and `originKind` are `string | undefined` rather than the
 * narrowed `PromptSource` union on purpose: this function sits at the corpus
 * boundary, where an unrecognized value is ordinary content rather than an
 * error. A union here would push callers into a cast at exactly the point the
 * data stops being trustworthy.
 */
export interface PromptFields {
  readonly promptSource: string | undefined
  readonly originKind: string | undefined
  readonly content: string | readonly unknown[]
}

/**
 * Every `PromptSource` except the `'unknown'` sentinel, which is produced
 * rather than matched. Kept beside the mapper because the two must agree.
 */
const KNOWN_PROMPT_SOURCES: ReadonlySet<PromptSource> = new Set<PromptSource>([
  'typed',
  'queued',
  'suggestion_accepted',
  'sdk',
  'system',
])

/** A content block carrying text. Anything else contributes nothing. */
interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

function isTextBlock(block: unknown): block is TextBlock {
  if (block === null || typeof block !== 'object') return false
  const candidate = block as { type?: unknown; text?: unknown }
  return candidate.type === 'text' && typeof candidate.text === 'string'
}

/**
 * The text of a prompt, or null if it carries none.
 *
 * Array content is a human prompt. Measured over the full depth-1 corpus: of
 * 974 records passing the origin and source checks, 967 carry string content
 * and 7 carry an array — every one a [text, image] pair, i.e. a typed prompt
 * with a pasted screenshot. Treating array content as non-human loses 0.72%
 * recall, which is small enough that a 50-record spot-check would very likely
 * see none of them and large enough to be wrong. That is why the case is
 * spelled out rather than left to the implementer.
 *
 * Non-text blocks contribute nothing: the `[Image #N]` marker a human sees is
 * rendered by Claude Code at display time and is not stored in the record.
 */
export function extractText(content: string | readonly unknown[]): string | null {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  const text = content
    .filter(isTextBlock)
    .map((block) => block.text)
    .join('\n')
    .trim()

  return text.length > 0 ? text : null
}

/**
 * The text a human actually composed, or null if this record is not a human
 * prompt.
 *
 * Returns the text rather than a boolean because array-content prompts need
 * their blocks extracted and every caller needs the same extraction. A
 * `isHumanPrompt(): boolean` would force each caller to extract again, which
 * is where two implementations of the join rule come from.
 *
 * The three clauses are an AND, and the order is a short-circuit, not a
 * preference. The corpus contains three records with `promptSource: 'sdk'` and
 * `origin.kind: 'human'` carrying array content with real text — the cell that
 * an OR-instead-of-AND implementation, or one trusting `origin` alone, gets
 * wrong. Three records in 1.2GB is exactly the size of error that ships.
 */
export function humanPromptText(fields: PromptFields): string | null {
  if (fields.originKind !== 'human') return null

  const source = fields.promptSource
  if (source === undefined) return null
  if (!HUMAN_PROMPT_SOURCES.has(source as PromptSource)) return null

  return extractText(fields.content)
}

/**
 * Narrows a raw `promptSource` to the domain union.
 *
 * Both an absent field and a value nobody has seen before become `'unknown'`.
 * They are genuinely the same thing to every consumer — neither is human, both
 * are reported as-is by `corpus stats` — and collapsing them here means
 * `prompts.prompt_source` (declared NOT NULL) has one answer rather than each
 * agent choosing between `''`, `'absent'`, and `'unknown'`.
 *
 * Note that a record could in principle carry the literal string `'unknown'`,
 * which is indistinguishable from the sentinel afterwards. That is harmless:
 * the filter rejects both, and neither is a human source. The alternative —
 * a separate `'absent'` member — would add a case to every switch downstream
 * to encode a distinction nothing acts on.
 */
export function toPromptSource(raw: string | undefined): PromptSource {
  if (raw === undefined) return 'unknown'
  return KNOWN_PROMPT_SOURCES.has(raw as PromptSource) ? (raw as PromptSource) : 'unknown'
}

/**
 * SHA-256 of prompt text, lowercase hex.
 *
 * Takes the already-extracted text rather than a record, so there is exactly
 * one answer to "hashed before or after extraction". `label_items` and
 * `labels` both store this, and `label report` hard-fails on a mismatch — a
 * misaligned evaluation set would poison every M1 score with no error ever.
 */
export function promptSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
