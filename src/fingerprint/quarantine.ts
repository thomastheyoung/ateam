/**
 * Excludes pasted assistant transcripts from a prompt's text, so keyword
 * matching never counts Claude's own words as the user restating a
 * preference.
 *
 * The corpus contains prompts where the user pasted Claude Code's prior
 * output back in — most often "here's what I asked last time" or "you said
 * X, is that still true?" — wrapped around the user's own new sentence. A
 * pattern match landing inside the pasted block is not the user restating
 * anything; it is Claude's own phrasing echoed back, and citing it as
 * evidence the user asked for something is a FABRICATED claim, which the H2
 * scorer marks FALSE. See `bd show ateam-3a1`'s planning comment.
 *
 * RETURNS OFFSETS INTO THE ORIGINAL STRING, NOT A CLEANED COPY. This is the
 * one property every caller depends on: `report --verify-refs` re-matches
 * every emitted evidence quote with `prompt.text.includes(quote)` against the
 * STORED prompt text, so any span this module returns must slice back to a
 * verbatim substring of the original. A cleaned/rewritten string would make
 * every downstream offset wrong in a way no test of the cleaned text alone
 * could catch.
 *
 * QUARANTINE BLOCKS, NEVER DROPS A WHOLE PROMPT. Measured on the live corpus:
 * every matched hit for the top pattern carries its match in the user's own
 * prose, not inside a pasted block. Dropping whole prompts on any hit would
 * discard roughly 19 true positives to avoid roughly 5 false ones — the wrong
 * side of the asymmetry this module exists to enforce.
 *
 * THE ERROR MUST FALL ON THE FALSE-NEGATIVE SIDE, deliberately. A false
 * positive (failing to quarantine pasted text) fabricates evidence — Claude's
 * words cited as the user's — which threatens the H2 ≥70%-true gate directly.
 * A false negative (quarantining text the user actually typed) merely
 * undercounts a claim that is already, definitionally, about *observed*
 * restatement: undercounting restatement is conservative, not wrong. Every
 * rule below is written to exclude when a line's status is ambiguous.
 *
 * RULE 3 COVERS SEVERAL SHAPES OF UNFENCED CLAUDE CODE OUTPUT, not only the
 * `⏺`/`⎿` markers it started with. Round-2 review (probing the boilerplate
 * detector's output against the live corpus) found `★ Insight ────...`
 * callout lines (x6) and bare `────...` rule lines (x7) pasted back
 * unfenced, matching neither the marker regex nor any fence/quote delimiter.
 * PE mutation review (round 3) then measured `│` at line-start in 29 prompts
 * and `├──`/`└──` in another 29 — bordered boxes and file-tree drawings,
 * the same unfenced-paste shape using structural glyphs instead of a star.
 * See `isTranscriptChromeLine`'s doc comment for why box-drawing characters,
 * specifically, are safe to match on without risking a human's own ASCII
 * `---`/`===` separator.
 */

/** A half-open span `[start, end)` of code-unit offsets into the original string. */
export interface KeptSpan {
  readonly start: number
  readonly end: number
}

/**
 * A half-open range `[start, end)` to be EXCLUDED from matching — the input
 * side of `invertRanges`, and the exact opposite of `KeptSpan` in meaning.
 *
 * Structurally identical to `KeptSpan`, and named separately anyway — purely
 * so a signature reads `excluded: readonly ExcludedRange[]` rather than
 * `readonly { readonly start: number; readonly end: number }[]`. It documents
 * which direction of meaning a parameter wants; it does NOT prevent passing
 * the wrong one. TypeScript's structural typing makes the two freely
 * interchangeable, and no reader-facing convention changes that. The check
 * that actually catches a kept/excluded swap is a test pinning the returned
 * ranges against the text they name — see `quarantinedRanges`' tests.
 */
export interface ExcludedRange {
  readonly start: number
  readonly end: number
}

/** A line matches a fence delimiter if its content, ignoring leading whitespace, starts with ``` . */
const FENCE_PREFIX = /^\s*```/

/** A line matches a `"""` delimiter the same way — the shape observed is `last session: / """ / ⏺ ...`. */
const TRIPLE_QUOTE_PREFIX = /^\s*"""/

/** Claude Code's output bullet (⏺) and its continuation marker (⎿), at line start modulo whitespace. */
const TRANSCRIPT_MARKER_LINE = /^\s*[⏺⎿]/

/**
 * Claude Code's unfenced output chrome: a `★ Insight` callout, or a bare
 * horizontal rule built from Unicode box-drawing characters. Found by
 * probing the boilerplate-detector's output for lines that recurred across
 * many prompts but were not caught by any existing rule (`bd show
 * ateam-3a1` review round 2) — `★ Insight ────...` (x6) and a bare
 * `────...` (x7), pasted back unfenced the same way `"""` blocks are.
 *
 * Matched on the Unicode box-drawing block (U+2500-U+257F, `─│┌┐└┘├┤┬┴┼` and
 * friends) plus `★` (U+2605), NOT on ASCII `-`/`=`/`_`. That distinction is
 * deliberate and load-bearing for the false-negative-only contract: a human
 * typing a markdown separator (`---`, `===`) or an ASCII progress bar is
 * common and must never be quarantined, while `─` (U+2500) is a character no
 * keyboard produces directly and Claude Code's own renderer is the only
 * plausible source of one appearing at all.
 *
 * THREE SEPARATE MATCHES, deliberately not one "mostly box-drawing" fraction
 * test — a fraction threshold would UNDER-match a `★ Insight` line whose
 * callout text is longer than its rule characters, which is the wrong side
 * of the false-negative-only contract for a rule invented specifically to
 * catch that shape:
 *   (a) the line STARTS WITH `★` (mod leading whitespace) — the callout
 *       marker itself is the signal; a real `★ Insight: ...` line matches
 *       regardless of how much prose follows it.
 *   (b) the line is COMPOSED ENTIRELY of box-drawing characters and
 *       whitespace — a bare rule (`────...`) has nothing else in it, so
 *       "entirely" costs nothing and stays strict rather than needing a
 *       fraction that could catch a line merely CONTAINING a box character
 *       (an em-dash-adjacent character in ordinary prose, say).
 *   (c) the line STARTS WITH a box-drawing structural glyph
 *       (`│├└┌┐┘┬┴┼`), symmetric with (a): measured on the live corpus,
 *       `│` alone appears at line-start in 29 prompts and `├──`/`└──` in
 *       another 29 — bordered boxes and file-tree drawings, both genuine
 *       unfenced Claude Code output, both with real prose/filenames
 *       following the glyph that a whole-line-only rule like (b) would
 *       never match. Same false-positive argument as `★`: no keyboard
 *       produces `├` or `│` directly, so a line beginning with one is not a
 *       plausible human keystroke.
 */
const STAR_CALLOUT_PREFIX = /^\s*\u{2605}/u
const BOX_STRUCTURE_PREFIX =
  /^\s*[\u{2502}\u{251C}\u{2514}\u{250C}\u{2510}\u{2518}\u{252C}\u{2534}\u{253C}]/u
const BOX_DRAWING_ONLY_LINE = /^[\s\u{2500}-\u{257F}]+$/u

function isTranscriptChromeLine(content: string): boolean {
  if (TRANSCRIPT_MARKER_LINE.test(content)) return true
  if (STAR_CALLOUT_PREFIX.test(content)) return true
  if (BOX_STRUCTURE_PREFIX.test(content)) return true
  const trimmed = content.trim()
  if (trimmed.length === 0) return false
  return BOX_DRAWING_ONLY_LINE.test(content)
}

/** One line's `[start, end)` span into the original text; `end` excludes the `\n`. */
interface IndexedLine {
  readonly start: number
  readonly end: number
}

/**
 * Splits `text` into line spans on `\n`, keeping offsets into the ORIGINAL
 * string and never decoding — so a `\r\n` line's span still ends right before
 * `\n`, carrying the trailing `\r` inside the span. That is deliberate: a
 * quarantined span always excludes a whole line, and any line-terminator
 * handling (stripping a `\r`, say) is left to the caller composing spans
 * rather than done here by trimming — which keeps this function unable to
 * mis-place an offset by fiddling with characters.
 */
function indexLines(text: string): IndexedLine[] {
  const lines: IndexedLine[] = []
  let start = 0
  for (;;) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      lines.push({ start, end: text.length })
      break
    }
    lines.push({ start, end: nl })
    start = nl + 1
  }
  return lines
}

/**
 * Byte range `[start, end)` — end is exclusive — of every quarantined region,
 * merged and sorted. Computed as a single left-to-right pass over lines so
 * that overlapping rules (a marker line inside an unclosed fence, say) can
 * only ever widen an exclusion, never leave a gap in one — which is what the
 * false-negative-only contract requires.
 *
 * EXPORTED FOR COMPOSITION, and this is the reason it is public at all. The
 * extractor needs quarantine's exclusions UNIONED with `boilerplate.ts`'s
 * detected spans and inverted ONCE, which is the call `invertRanges`' own doc
 * comment below describes. That call needs the raw EXCLUDED ranges as input.
 * `userAuthoredSpans` cannot supply them: it returns the already-INVERTED kept
 * spans, so a caller holding only that has three ways to compose and all three
 * are wrong — re-derive these rules in the extractor, intersect two separately
 * inverted lists (what the composition ruling exists to prevent), or invert
 * `userAuthoredSpans` back into ranges by hand. Each re-implements the
 * interval arithmetic that produced this module's duplicated-characters bug
 * once already. One export removes the choice.
 *
 * `userAuthoredSpans` remains the single-prompt convenience path for callers
 * with nothing to union.
 */
export function quarantinedRanges(text: string): readonly ExcludedRange[] {
  const lines = indexLines(text)
  const ranges: { start: number; end: number }[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined) break
    const content = text.slice(line.start, line.end)

    if (FENCE_PREFIX.test(content) || TRIPLE_QUOTE_PREFIX.test(content)) {
      const closer = FENCE_PREFIX.test(content) ? FENCE_PREFIX : TRIPLE_QUOTE_PREFIX
      // Find the next line, strictly after this one, that closes the same
      // delimiter kind. An unclosed fence/quote quarantines to end of text —
      // rule 4 — which this loop expresses simply by falling off the end
      // without finding `j`.
      let j = i + 1
      let closeLine: IndexedLine | undefined
      while (j < lines.length) {
        const candidate = lines[j]
        if (candidate !== undefined && closer.test(text.slice(candidate.start, candidate.end))) {
          closeLine = candidate
          break
        }
        j += 1
      }

      if (closeLine === undefined) {
        // Unclosed: quarantine from the opening fence to the end of text.
        ranges.push({ start: line.start, end: text.length })
        break
      }

      ranges.push({ start: line.start, end: closeLine.end })
      i = j + 1
      continue
    }

    if (isTranscriptChromeLine(content)) {
      ranges.push({ start: line.start, end: line.end })
      i += 1
      continue
    }

    i += 1
  }

  return mergeRanges(ranges)
}

/**
 * Merges overlapping/adjacent ranges. Input need not be sorted, need not be
 * non-negative, and — CRITICALLY — need not have `start <= end`.
 *
 * `invertRanges` is a PUBLIC composition point: it exists specifically so a
 * caller can pass `boilerplate.ts`'s spans in alongside quarantine's own
 * ranges (see `invertRanges`'s doc comment), and `boilerplate.ts` has no
 * dependency on this module and never learned "start must not exceed end" as
 * an invariant to uphold before calling in. A range with `start > end`
 * (whether from a caller bug, or eventually from something like a
 * reversed selection) MUST be normalized here, not merely trusted, or the
 * sort-by-`start` below silently produces an unsorted, overlapping merge
 * result — which is exactly the promise `userAuthoredSpans`'s doc comment
 * makes and exactly what breaks without this: `[{start:8,end:3}]` sorts
 * first (by its raw `start`, 8) despite covering [3,8), so a later range
 * starting inside that interval is treated as non-overlapping and both
 * remain in the output, unsorted and overlapping. A caller then
 * concatenating slices reproduces characters that appear in the original
 * only once — a fabricated duplicate, not merely a wrong offset. Normalizing
 * every range's `start`/`end` (and clamping `start` to 0) before sorting is
 * what makes every range that reaches the merge loop already well-formed, so
 * the loop's own overlap logic is correct BY CONSTRUCTION rather than by an
 * assumption about what callers pass in.
 */
function mergeRanges(
  ranges: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  if (ranges.length === 0) return []
  const sorted = ranges
    .map((r) => ({ start: Math.max(0, Math.min(r.start, r.end)), end: Math.max(r.start, r.end) }))
    .sort((a, b) => a.start - b.start)
  const merged: { start: number; end: number }[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) merged[merged.length - 1] = { start: last.start, end: range.end }
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

/**
 * The spans of `text` a human plausibly authored themselves — everything
 * except fenced code blocks, `"""`-delimited blocks, transcript-marker
 * lines, and (for an unclosed fence) everything after the opening fence.
 *
 * Spans are offsets into the ORIGINAL `text`, in ascending, non-overlapping
 * order, so a caller can `text.slice(span.start, span.end)` directly and so
 * concatenating every span's slice reproduces exactly the kept subsequence of
 * `text` with quarantined regions removed — never text absent from the
 * original, and never a re-encoded copy that could split a surrogate pair.
 *
 * Line boundaries are always `\n` positions (or the string's start/end), so a
 * span can never begin or end in the middle of a UTF-16 surrogate pair: an
 * astral character can only ever sit strictly inside one line's span.
 */
export function userAuthoredSpans(text: string): readonly KeptSpan[] {
  return invertRanges(text, quarantinedRanges(text))
}

/**
 * `text` minus every span in `excluded` (offsets into `text`, any order,
 * overlaps allowed) — the general "kept spans given excluded ranges"
 * primitive `userAuthoredSpans` is built on.
 *
 * Exported so the caller — the extractor, per `ateam-3a1`'s planning ruling —
 * can compose quarantine with `boilerplate.ts`'s detected lines into ONE
 * union of excluded regions with a SINGLE inversion, rather than intersecting
 * two independently-inverted kept-span lists. The composition lives HERE, not
 * in `boilerplate.ts` and not duplicated in the extractor, because this
 * module already owns the kept-span type and the merge/invert arithmetic
 * `userAuthoredSpans` needs internally; a caller wanting "quarantine ∪
 * boilerplate, then invert" gets it by passing boilerplate's spans alongside
 * quarantine's own ranges through this one function instead of re-deriving
 * interval math a third time. `boilerplate.ts` stays a pure detector with no
 * opinion on spans it did not find, and the extractor stays a caller of two
 * span-producers plus one composer rather than a third implementation of
 * span algebra.
 */
export function invertRanges(
  text: string,
  excluded: readonly ExcludedRange[],
): readonly KeptSpan[] {
  const merged = mergeRanges(excluded)
  if (merged.length === 0) return text.length > 0 ? [{ start: 0, end: text.length }] : []

  const kept: KeptSpan[] = []
  let cursor = 0
  for (const range of merged) {
    // `Math.min(range.start, text.length)` is the UPPER half of the clamp whose
    // lower half lives in `mergeRanges`. Clamping only at 0 there left this
    // asymmetric: `invertRanges('0123456789', [{start: 12, end: 20}])` returned
    // `[{start: 0, end: 12}]` — a span whose `end` names a position the text
    // does not have. `String.prototype.slice` clamps silently, so it never
    // threw; it produced a well-formed-looking span that was a claim about
    // absent text. That matters HERE specifically because these offsets become
    // `EvidenceRef.quote` positions, and `report --verify-refs` re-matches
    // quotes against the stored prompt with `text.includes(quote)`: a span
    // claiming to end at 12 in a 10-character prompt is exactly the fabricated
    // evidence this module exists to prevent, arriving through the arithmetic
    // rather than through a bad quote.
    const start = Math.min(range.start, text.length)
    if (start > cursor) kept.push({ start: cursor, end: start })
    cursor = Math.max(cursor, Math.min(range.end, text.length))
  }
  if (cursor < text.length) kept.push({ start: cursor, end: text.length })

  return kept
}
