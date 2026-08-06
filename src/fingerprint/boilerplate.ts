/**
 * Detects repeated pasted blocks so the caller can exclude them from
 * pattern matching without dropping the prompts that carry them.
 *
 * THE MEASURED PROBLEM (verified on the live corpus, `bd show ateam-3a1`'s
 * planning comment; not re-derived here). 27 prompts contain ONE identical
 * pasted instruction block ("Before each commit, PE code reviews... my job
 * security depends on it") wrapped around DIFFERENT task text. Contamination
 * is UNEVEN across patterns — 68% of one, 71% of another, 0% of a third — so
 * it REORDERS the ranking, not merely inflates every count by the same
 * factor. A ranking bug is worse than an inflation bug: nothing downstream
 * looks obviously wrong.
 *
 * WHY WHOLE-PROMPT DEDUP CANNOT CATCH THIS, AND WHY THIS MODULE EXISTS
 * SEPARATELY. `count(distinct text)` on the same 68 prompts returns 63 — the
 * block is a prefix in some prompts and a suffix in others, wrapped around
 * varying task text, so no two full prompts are byte-identical and whole-
 * prompt dedup reports "no duplicates" and passes. That is a check that
 * cannot fail — the exact defect class `bd memories checks-that-cannot-fail`
 * names. Detection has to operate at a grain finer than the whole prompt.
 *
 * THE UNIT IS A LINE, not a sentence or a hand-normalized "block". A pasted
 * instruction paragraph is, by construction, one or more `\n`-delimited
 * lines — `corpus/text.ts`'s `extractText` already establishes `\n` as the
 * join character between text segments, so a line is the grain the corpus
 * itself uses, not one invented here. Choosing a line rather than a whole
 * paragraph is what makes prefix/suffix wrapping irrelevant to detection: a
 * repeated line is the same string regardless of what precedes or follows it
 * in a given prompt, so a block that is a PREFIX in prompt A and a SUFFIX in
 * prompt B is still counted as the same repeated unit — position never
 * enters the comparison. A sentence-level unit would work too but would
 * fragment a multi-sentence pasted block into several independent counts for
 * no benefit; a line is the smallest unit that stays exactly as pasted.
 *
 * Lines are compared VERBATIM (trimmed of surrounding whitespace only, never
 * case-folded or otherwise normalized) — matching quarantine.ts's discipline
 * that a false negative (missing a genuine paste) is the safe side of the
 * error and a false positive (excluding organic text) is not. Blank lines
 * are never counted: a blank line recurs in nearly every multi-paragraph
 * prompt for reasons that have nothing to do with pasted boilerplate, and
 * counting it would either produce a useless universal "block" or, worse,
 * quarantine unrelated paragraph breaks.
 *
 * THE THRESHOLD, `BOILERPLATE_MIN_TEXTS`. The measured instance recurs in 27
 * prompts, but pinning the constant to that number would make the module
 * fitted to one corpus snapshot rather than a general defense. The bar is
 * set at 5: high enough that two people independently typing the same short
 * organic phrase ("looks good, ship it") across a handful of unrelated
 * sessions is very unlikely to reach it by chance, low enough to catch real
 * pasted boilerplate (which recurs in dozens of prompts here, and by
 * definition recurs across MULTIPLE sessions, not merely multiple prompts in
 * one) with wide margin. It is a named, exported constant — not inlined —
 * specifically so a future corpus with different paste habits can be
 * re-tuned in one place with a stated rationale, rather than by editing a
 * literal buried in a comparison.
 *
 * A SECOND THRESHOLD, `BOILERPLATE_MIN_LINE_LENGTH`, IS REQUIRED ALONGSIDE
 * IT — occurrence count alone cannot separate the two populations that
 * actually recur at corpus scale. Run against the real corpus
 * (`data/evidence.db`, 868 prompts) at N=5, the excluded-line list split
 * CLEANLY into two populations with a wide gap between them:
 *
 *   <=16 chars: "yes" x30, `"""` x92, "merge" x5, "commit" x9, "open PR" x14,
 *   "status?" x5, "go ahead" x11, "What landed" x5, "last session:" x11,
 *   "Models guidance:" x25, "merge when green" x5 — every one an ORGANIC
 *   short reply or instruction the user plausibly typed themselves, several
 *   of which are literal vocabulary the extractor's own preference patterns
 *   need to see ("commit" recurring 9 times is signal for `commit-then-push`,
 *   not noise to remove).
 *
 *   >=24 chars: "- Use Fable for planning" x25 through the 741-char "Enter
 *   plan mode and put together a thorough plan..." block x17, plus its
 *   751-char "continue: Enter plan mode..." variant x8 (the 10-char
 *   "continue: " prefix accounts for the length difference between the two)
 *   — every one genuine pasted instruction text, including the exact
 *   27-prompt block this module was built to catch.
 *
 * No line in the corpus fell between 17 and 23 chars at N=5. That gap is not
 * a coincidence of this snapshot: a pasted INSTRUCTION is long because it
 * carries content (a rule, a list item, a paragraph), while an organic
 * repeated line is short because it is a REPLY — a status update, an
 * acknowledgement, a one-word command. Raising `BOILERPLATE_MIN_TEXTS`
 * cannot separate these populations instead: "yes" (x30) only drops below a
 * raised occurrence bar AFTER real boilerplate like "- Use Fable for
 * planning" (x25) already has, because occurrence count and line length are
 * independent axes and the organic population OUT-OCCURS the pasted one.
 * Length is the axis that actually separates them.
 *
 * The value is set at 20 — inside the observed 17-23 gap, closer to the
 * lower (pasted-text) edge than the upper (organic-reply) edge, so that a
 * future corpus whose organic replies run a little longer ("status update
 * please" — 22 chars) still clears the bar over "commit" (9). A line must
 * satisfy BOTH thresholds — recur in enough distinct texts AND be long
 * enough to plausibly be instruction prose rather than a reply — before it
 * counts as boilerplate.
 *
 * LIMITATIONS, STATED PLAINLY RATHER THAN LEFT IMPLICIT (PE review round 2:
 * the paragraphs above read as if length cleanly separates the two
 * populations in general, when what was actually shown is that it separates
 * them ON THIS CORPUS):
 *
 *   - A pasted macro whose every line is under 20 chars is UNDETECTABLE by
 *     this module, by construction, no matter how many prompts it recurs
 *     in — it will be reported as organic. No instance of this shape has
 *     been observed in the corpus measured so far.
 *   - That is the DELIBERATE side of the asymmetry, not an oversight:
 *     excluding a genuinely organic short instruction (mistaking "commit"
 *     for boilerplate) fabricates a denominator error the H2 scorer marks
 *     FALSE, while missing a short paste only undercounts contamination
 *     that was already going to be undercounted by this whole module's
 *     conservative design. Same false-negative-only contract as
 *     `quarantine.ts`.
 *   - THE DISCRIMINATOR THIS MODULE IS NOT BUILDING, named so the gap is a
 *     documented deferral rather than a silent one: cross-SESSION dispersion
 *     plus positional stability. A pasted macro recurs across many DISTINCT
 *     SESSIONS in a fixed shape (the same block, verbatim, unrelated to what
 *     else is in the prompt); an organic short reply recurs in varying
 *     company (different preceding/following lines, different projects,
 *     different times of day) and its repetition is coincidental rather than
 *     mechanical. That second axis could in principle catch a short pasted
 *     macro this module's length rule misses. It is deliberately NOT built
 *     here: the corpus offered no instance of a short repeated macro to
 *     validate such a discriminator against, and building an unvalidated
 *     second discriminator on top of an already-sufficient one is the
 *     over-engineering trap — a detector nobody can confirm is correct is
 *     not an improvement over one with a stated, honest limitation.
 */

/**
 * A line occurring verbatim in at least this many DISTINCT texts is treated
 * as a pasted block rather than organic repetition. See the module comment
 * for why 5, not the measured 27.
 */
export const BOILERPLATE_MIN_TEXTS = 5

/**
 * A line shorter than this many (trimmed) characters is never boilerplate,
 * no matter how many distinct texts it recurs in. See the module comment for
 * the two populations measured at corpus scale ("yes" x30, `"""` x92 versus
 * "- Use Fable for planning" x25) and why 20 — inside the observed gap
 * between 16 and 24 — is the value that separates them.
 */
export const BOILERPLATE_MIN_LINE_LENGTH = 20

/** A quarantine-shaped span: `[start, end)` offsets into ONE text. */
export interface BoilerplateSpan {
  readonly start: number
  readonly end: number
}

/** One text in the corpus this module scans, keyed by whatever the caller uses to identify it. */
export interface BoilerplateInput<Id> {
  readonly id: Id
  readonly text: string
}

/** Per-text result: which spans of `text` are boilerplate lines. Every input id is present, even with an empty span list. */
export interface BoilerplateResult<Id> {
  readonly id: Id
  readonly spans: readonly BoilerplateSpan[]
}

interface LineSpan {
  readonly start: number
  readonly end: number
  readonly normalized: string
}

/**
 * Non-blank lines of `text` as `[start, end)` spans into `text`, with a
 * trimmed copy for comparison. Blank lines are omitted — see the module
 * comment.
 *
 * NOTED, NOT REMOVED (PE mutation review round 3): this guard is currently
 * REDUNDANT with `BOILERPLATE_MIN_LINE_LENGTH` in `detectBoilerplate` — a
 * blank line trims to `''`, length 0, which can never clear a positive
 * length threshold, so `detectBoilerplate`'s own length filter already
 * excludes every blank line from the frequency table regardless of whether
 * this function also drops them. Verified by mutation: deleting this guard
 * changes no test outcome as long as `BOILERPLATE_MIN_LINE_LENGTH > 0`. Kept
 * anyway as defense-in-depth and because the module's OWN contract ("blank
 * lines are never counted") should not depend on a second module's threshold
 * happening to stay above zero — if `BOILERPLATE_MIN_LINE_LENGTH` were ever
 * lowered to 0, this guard would become the only thing enforcing it.
 */
function nonBlankLines(text: string): LineSpan[] {
  const spans: LineSpan[] = []
  let start = 0
  for (;;) {
    const nl = text.indexOf('\n', start)
    const end = nl === -1 ? text.length : nl
    const normalized = text.slice(start, end).trim()
    if (normalized.length > 0) spans.push({ start, end, normalized })
    if (nl === -1) break
    start = nl + 1
  }
  return spans
}

/**
 * Finds lines occurring verbatim in at least `BOILERPLATE_MIN_TEXTS` DISTINCT
 * input texts AND at least `BOILERPLATE_MIN_LINE_LENGTH` characters long,
 * and returns their spans grouped back by input id.
 *
 * BOTH thresholds must hold. "yes" recurring 30 times clears
 * `BOILERPLATE_MIN_TEXTS` alone but is 3 characters — an organic reply, not
 * a paste — and is excluded by the length bar; "- Use Fable for planning"
 * recurring 25 times clears both. Occurrence count alone cannot make this
 * distinction (the organic population out-occurs the pasted one at corpus
 * scale), which is the entire reason the length threshold exists — see the
 * module comment for the measured populations on both sides of it.
 *
 * "Distinct texts", not "occurrences" — a line repeated five times within one
 * long paste is one text's contribution, not five, so a single input can
 * never satisfy the threshold alone. This is what makes the detector a
 * cross-prompt check rather than a within-prompt one, matching the shape of
 * the actual defect (one instruction block pasted into many SEPARATE
 * prompts).
 *
 * The full input set is walked TWICE by construction: once to count which
 * normalized lines are widespread, once to re-walk each text and emit spans
 * for the lines that qualified. That order is what makes exclusion decisions
 * independent of input order — every text's own boilerplate lines are
 * decided against the same, order-free frequency table, so shuffling the
 * input array can change nothing about which spans are returned. Every input
 * id is present in the output, including ones with an empty span list — the
 * caller needs the full population back to keep excluded-but-present prompts
 * in its denominator, which is the entire reason this module exists rather
 * than a filter that drops rows.
 *
 * COMPOSITION WITH QUARANTINE. This module returns spans to exclude, in the
 * same `[start, end)` shape as `quarantine.ts`'s internal ranges, and takes
 * no dependency on quarantine — it has no opinion on WHY a line should be
 * excluded, only that it recurs. The union with quarantine's own excluded
 * regions is computed by `quarantine.ts`'s exported `invertRanges`: a caller
 * passes this module's spans for one prompt alongside quarantine's ranges for
 * the same prompt's text through that single function to get one inverted,
 * merged set of kept spans. See `invertRanges`'s doc comment for why the
 * union lives there rather than here or in the extractor.
 *
 * RULING ON DOUBLE-HANDLING A BARE `"""` DELIMITER LINE. Before the length
 * threshold, a bare `"""` line (3 chars, recurring 92 times at corpus scale —
 * one occurrence per quarantine-block boundary) was independently flagged by
 * BOTH modules: quarantine.ts excludes it as the open/close marker of a
 * `"""`-block (rule 2), and this module excluded it again as a widely-
 * repeated line. `BOILERPLATE_MIN_LINE_LENGTH` now removes it from this
 * module's output as a side effect — 3 chars never clears 20 — which is the
 * correct outcome but was not the reason the length rule was added.
 * Recorded here in case a future change to the length threshold reopens the
 * question: double-handling a delimiter line is HARMLESS even when it
 * happens, because both modules produce the same `[start,end)` shape and
 * `invertRanges` merges overlapping/identical ranges before inverting (see
 * its own doc comment) — two detectors agreeing that one line is excluded is
 * not a bug, it costs nothing at the union step, and boilerplate.ts is
 * intentionally kept with NO dependency on quarantine.ts so this module
 * never has to know quarantine already claimed a line to do its own job
 * correctly.
 */
export function detectBoilerplate<Id>(
  inputs: readonly BoilerplateInput<Id>[],
): readonly BoilerplateResult<Id>[] {
  const linesByInput = inputs.map((input) => ({ id: input.id, lines: nonBlankLines(input.text) }))

  // Lines under the length bar are never counted toward the frequency table
  // at all, not merely filtered out of the result afterward. Both amount to
  // the same verdict today, but excluding them here means a short organic
  // line can never occupy a slot in `textsPerLine`/`boilerplateLines`
  // regardless of how the qualifying check below is written — a smaller
  // surface for a future edit to that check to get wrong. This placement is
  // not what makes the length rule safe, though: the length rule is a single
  // early-`continue`, and deleting it kills the three round-2 tests that
  // exist specifically to catch that (`fingerprint-boilerplate.test.ts`'s
  // "NAMED MUTANT (corpus-scale escape...)" block) either way. The TESTS are
  // what make deleting it visible; this placement only narrows where a
  // *different* future bug could reintroduce the same failure.
  //
  // SIDE EFFECT, confirmed rather than left implicit: a short (under-length)
  // line sitting INSIDE an otherwise-boilerplate block still splits that
  // block's span in two around itself, since each line is evaluated
  // independently — the short line is never merged into its neighbors'
  // spans. That leaks the short line into the caller's KEPT text rather than
  // excluding it as part of the surrounding paste. This is harmless at the
  // composition step: `quarantine.ts`'s `invertRanges` merges whatever
  // ranges it is given, so a caller unioning this module's spans with
  // quarantine's own ranges is unaffected by the gap being one line wide
  // instead of zero. It is stated here because it was previously unsaid, not
  // because it needs fixing — the alternative (bridging short lines between
  // two qualifying long lines) would reintroduce exactly the kind of
  // unvalidated heuristic `N2`'s limitations paragraph above declines to
  // build.
  const textsPerLine = new Map<string, Set<Id>>()
  for (const { id, lines } of linesByInput) {
    for (const line of lines) {
      if (line.normalized.length < BOILERPLATE_MIN_LINE_LENGTH) continue
      let seenBy = textsPerLine.get(line.normalized)
      if (seenBy === undefined) {
        seenBy = new Set<Id>()
        textsPerLine.set(line.normalized, seenBy)
      }
      seenBy.add(id)
    }
  }

  const boilerplateLines = new Set<string>()
  for (const [normalized, seenBy] of textsPerLine) {
    if (seenBy.size >= BOILERPLATE_MIN_TEXTS) boilerplateLines.add(normalized)
  }

  return linesByInput.map(({ id, lines }) => ({
    id,
    spans: lines
      .filter((line) => boilerplateLines.has(line.normalized))
      .map((line) => ({ start: line.start, end: line.end })),
  }))
}
