import { describe, expect, it } from 'vitest'
import {
  BOILERPLATE_MIN_LINE_LENGTH,
  BOILERPLATE_MIN_TEXTS,
  detectBoilerplate,
  type BoilerplateInput,
  type BoilerplateResult,
} from '../../src/fingerprint/boilerplate.ts'

/**
 * `detectBoilerplate` exists because prompt-level dedup is a check that
 * cannot fail on the corpus's real defect (`bd memories
 * checks-that-cannot-fail`): the pasted block is wrapped as a prefix in some
 * prompts and a suffix in others, so `distinct(text)` sees 63 of 68 distinct
 * strings and reports nothing wrong. Every test here is written against that
 * failure mode, not against "does the function run".
 */

const PASTED_BLOCK =
  'Before each commit, PE code reviews the diff and my job security depends on it.'

function input(id: string, text: string): BoilerplateInput<string> {
  return { id, text }
}

/** Finds one input's result by id — `noUncheckedIndexedAccess` means array access is `T | undefined`, so tests assert presence explicitly. */
function resultFor(
  results: readonly BoilerplateResult<string>[],
  id: string,
): BoilerplateResult<string> {
  const found = results.find((r) => r.id === id)
  expect(found).toBeDefined()
  return found!
}

/**
 * Finds one input by id with the same presence-asserting discipline as
 * `resultFor`. S1 (PE review round 3): `inputs[i]?.text ?? ''` silently makes
 * an assertion vacuous on an index miss — a bug that reordered `results`
 * relative to `inputs` would compare the WRONG text against an empty-string
 * fallback rather than fail loudly. `find` by id, paired with an explicit
 * `toBeDefined`, cannot vacuously pass that way: an id mismatch fails the
 * `toBeDefined` before any slice comparison runs.
 */
function inputFor(
  inputs: readonly BoilerplateInput<string>[],
  id: string,
): BoilerplateInput<string> {
  const found = inputs.find((p) => p.id === id)
  expect(found).toBeDefined()
  return found!
}

describe('detects a block repeated as a prefix in some texts and a suffix in others', () => {
  // This is the exact shape of the measured defect: the SAME line wrapped
  // around DIFFERENT task text, sometimes leading, sometimes trailing.
  it('finds the shared line regardless of position, at exactly the threshold', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      i % 2 === 0
        ? input(`p${String(i)}`, `${PASTED_BLOCK}\nfix the login bug in session ${String(i)}`)
        : input(`p${String(i)}`, `refactor the parser in session ${String(i)}\n${PASTED_BLOCK}`),
    )
    const results = detectBoilerplate(inputs)
    // S2 (PE review round 3): asserting only `spans.length > 0` does not
    // test the "regardless of position" claim in this test's own name — a
    // detector that flagged the WRONG line (say, one that happened to also
    // recur by coincidence of the fixture) would still pass a bare
    // length check. Asserting the slice equals PASTED_BLOCK is what actually
    // confirms the shared block was found, in both its prefix and suffix
    // position.
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      expect(r.spans).toHaveLength(1)
      const [span] = r.spans
      expect(span).toBeDefined()
      expect(text.slice(span!.start, span!.end)).toBe(PASTED_BLOCK)
    }
  })

  it('the differing task text is NOT flagged as boilerplate — only the shared line is', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`p${String(i)}`, `${PASTED_BLOCK}\nunique task text number ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      const excludedText = r.spans.map((s) => text.slice(s.start, s.end)).join('')
      expect(excludedText).toContain(PASTED_BLOCK)
      expect(excludedText).not.toContain('unique task text')
    }
  })
})

describe('NAMED MUTANT — detector no-ops on a block repeated around different text', () => {
  it('excludes the block AND keeps the containing prompt present in the result set', () => {
    // A no-op detector would either (a) find nothing, so spans stays empty,
    // or (b) drop the prompt from the output entirely. Both are checked: the
    // caller needs every id back — including ones with matches — so it can
    // count the containing prompt in ITS denominator per the planning
    // ruling ("keep the prompt in the DENOMINATOR").
    const ids = Array.from({ length: BOILERPLATE_MIN_TEXTS + 2 }, (_, i) => `session-${String(i)}`)
    const inputs = ids.map((id, i) =>
      input(id, `${PASTED_BLOCK}\ntask for ${id} number ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)

    expect(results).toHaveLength(inputs.length)
    for (const id of ids) {
      const r = resultFor(results, id)
      expect(r.spans.length).toBeGreaterThan(0) // excluded
    }
    // Every original id is present in the result set — the prompt was not
    // dropped, only its boilerplate line was marked.
    expect(new Set(results.map((r) => r.id))).toEqual(new Set(ids))
  })
})

describe('NAMED MUTANT — dedup at prompt level instead of block level', () => {
  it('fails a distinct(text)-style implementation: every text is unique, but one line recurs', () => {
    // Each full prompt text is DISTINCT (different task text every time), so
    // a `Set<string>` over whole prompts, or any dedup keyed on the full
    // text, would see zero duplicates and detect nothing. This test would
    // PASS against such an implementation only if it wrongly reports no
    // boilerplate — so the assertion is that boilerplate IS found despite
    // every prompt being unique as a whole.
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(
        `near-identical-${String(i)}`,
        `${PASTED_BLOCK}\nsession ${String(i)}: fix bug variant ${String(i)} in module ${String(i)}`,
      ),
    )
    // Sanity: confirm the fixture really does have distinct whole-prompt text,
    // so a passing test cannot be attributed to accidental duplication.
    expect(new Set(inputs.map((p) => p.text)).size).toBe(inputs.length)

    const results = detectBoilerplate(inputs)
    const anyExcluded = results.some((r) => r.spans.length > 0)
    expect(anyExcluded).toBe(true)

    // And the excluded slice is specifically the shared line, not the whole
    // (unique) prompt — proving detection operated below the whole-prompt
    // grain.
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      const excludedLength = r.spans.reduce((sum, s) => sum + (s.end - s.start), 0)
      expect(excludedLength).toBeLessThan(text.length)
      expect(excludedLength).toBeGreaterThan(0)
    }
  })
})

describe('NAMED MUTANT — threshold off-by-one at N', () => {
  it('exactly N-1 occurrences is NOT boilerplate', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS - 1 }, (_, i) =>
      input(`under-${String(i)}`, `${PASTED_BLOCK}\ntask ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans).toEqual([])
    }
  })

  it('exactly N occurrences IS boilerplate', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`at-${String(i)}`, `${PASTED_BLOCK}\ntask ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans.length).toBeGreaterThan(0)
    }
  })
})

describe('a line repeated many times WITHIN one text does not count toward the threshold alone', () => {
  it('one input repeating a line N times is still only ONE distinct text', () => {
    // "Distinct texts", not "occurrences" — see the module comment. A line
    // appearing N times inside a single long paste must not itself satisfy
    // the cross-prompt threshold.
    const repeatedInOne = Array.from({ length: BOILERPLATE_MIN_TEXTS }, () => PASTED_BLOCK).join(
      '\n',
    )
    const results = detectBoilerplate([input('solo', repeatedInOne)])
    const r = resultFor(results, 'solo')
    expect(r.spans).toEqual([])
  })
})

describe('blank lines are never treated as boilerplate', () => {
  it('a shared blank line across many prompts is not flagged', () => {
    // FIXTURE LINES MUST EXCEED BOILERPLATE_MIN_LINE_LENGTH (20). This test
    // predates the length rule and was silently disarmed by it: the original
    // fixture lines ("first paragraph N", "", "second paragraph N") are 17,
    // 0, and 18 chars — all under 20 — so `expect(r.spans).toEqual([])` held
    // for BOTH real reasons (the length bar OR the blank-line guard),
    // meaning a deleted blank-line guard would still pass this test. PE
    // mutation review (round 2) found this vacuity by mutating the guard and
    // watching the suite stay green.
    //
    // CORRECTION FROM ROUND 2 (PE mutation review, round 3, verified by
    // actually deleting the guard and re-running): padding the paragraph
    // lines past 20 chars, as done here, does NOT independently kill the
    // blank-line-guard mutant either — a blank line trims to `''` (length 0),
    // which can never clear BOILERPLATE_MIN_LINE_LENGTH regardless of how
    // long the SURROUNDING lines are, so `detectBoilerplate`'s length filter
    // already excludes every blank line from the frequency table whether or
    // not `nonBlankLines`'s own guard exists. See that function's doc
    // comment for the "noted, not removed" ruling. This test therefore
    // proves the CONTRACT ("a shared blank line is never flagged") rather
    // than the specific guard — it is not vacuous about the contract, but it
    // cannot distinguish which of the two mechanisms enforces it, because
    // today both do. If `BOILERPLATE_MIN_LINE_LENGTH` is ever lowered to 0,
    // this test becomes the ONLY thing standing between a blank line and a
    // false positive, and it would need re-checking against a direct mutant
    // of `nonBlankLines` at that point.
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 3 }, (_, i) =>
      input(
        `b${String(i)}`,
        `this is the first paragraph, well past twenty characters, number ${String(i)}\n\nthis is the second paragraph, also well past twenty characters, number ${String(i)}`,
      ),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans).toEqual([])
    }
  })

  it('every returned span is non-empty (start < end) — guards against a blank-line span slipping through as a zero-width match', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 3 }, (_, i) =>
      input(`nonempty-${String(i)}`, `${PASTED_BLOCK}\n\ntask number ${String(i)} follows here`),
    )
    for (const r of detectBoilerplate(inputs)) {
      for (const s of r.spans) {
        expect(s.end).toBeGreaterThan(s.start)
      }
    }
  })
})

describe('offsets are verbatim substrings of their own text', () => {
  it('every returned span slices back to exactly the repeated line', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`v${String(i)}`, `intro ${String(i)}\n${PASTED_BLOCK}\noutro ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      for (const span of r.spans) {
        expect(text.slice(span.start, span.end)).toBe(PASTED_BLOCK)
      }
    }
  })
})

describe('determinism', () => {
  it('the same input twice yields identical output', () => {
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`d${String(i)}`, `${PASTED_BLOCK}\ntask ${String(i)}`),
    )
    expect(detectBoilerplate(inputs)).toEqual(detectBoilerplate(inputs))
  })

  it('shuffled input order yields an identical SET of detected blocks', () => {
    // NAMED requirement: "shuffled input order ⇒ identical set of detected
    // blocks." Order-independence is what lets the caller not care which
    // order prompts stream in from the store.
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 4 }, (_, i) =>
      input(`s${String(i)}`, `${PASTED_BLOCK}\ntask ${String(i)}`),
    )
    const shuffled = [...inputs].reverse()

    const straight = detectBoilerplate(inputs)
    const reversed = detectBoilerplate(shuffled)

    const asSet = (
      results: readonly BoilerplateResult<string>[],
      byId: readonly BoilerplateInput<string>[],
    ): Set<string> =>
      new Set(
        results.flatMap((r) => {
          const text = inputFor(byId, r.id).text
          return r.spans.map((s) => `${r.id}:${text.slice(s.start, s.end)}`)
        }),
      )

    expect(asSet(straight, inputs)).toEqual(asSet(reversed, shuffled))
  })
})

describe('astral-plane content is never split', () => {
  it('a repeated line containing a surrogate pair slices back intact', () => {
    const rocket = '\u{1F680}'
    const blockWithEmoji = `${PASTED_BLOCK} ${rocket}`
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`e${String(i)}`, `${blockWithEmoji}\ntask ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      expect(r.spans.length).toBeGreaterThan(0)
      for (const span of r.spans) {
        expect(text.slice(span.start, span.end)).toBe(blockWithEmoji)
      }
    }
  })
})

describe('NAMED MUTANT (corpus-scale escape, review round 2) — the length rule', () => {
  // Found by running the detector against the real corpus, not by unit
  // testing: 129/868 prompts got spans, and the excluded-line list split
  // cleanly into an organic-reply population ("yes" x30, "commit" x9,
  // "go ahead" x11 — all <=16 chars) and a genuine-paste population
  // ("- Use Fable for planning" x25 through the 741-char plan-mode block —
  // all >=24 chars). Occurrence count alone cannot separate them: raising
  // BOILERPLATE_MIN_TEXTS toward 27 drops "yes" (x30) only AFTER it has
  // already dropped real boilerplate recurring 25 times. This is the mutant
  // that escapes if someone deletes the length rule and leaves only the
  // occurrence check — every test above this describe block would still
  // pass, because none of them uses a short, high-frequency, ORGANIC line.
  it('a SHORT line repeated >= MIN_TEXTS times is NOT boilerplate ("commit", 6 chars, corpus-observed x9)', () => {
    const shortLine = 'commit'
    expect(shortLine.length).toBeLessThan(BOILERPLATE_MIN_LINE_LENGTH)
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 4 }, (_, i) =>
      input(`short-${String(i)}`, `${shortLine}\nfix the bug in module ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans).toEqual([])
    }
  })

  it('a LONG line repeated the SAME number of times IS boilerplate', () => {
    // Same occurrence count as the case above, only the length differs —
    // isolates the length rule as the deciding factor, not sample size.
    const longLine = '- Use Fable for planning, Sonnet for implementing, Opus for review'
    expect(longLine.length).toBeGreaterThanOrEqual(BOILERPLATE_MIN_LINE_LENGTH)
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 4 }, (_, i) =>
      input(`long-${String(i)}`, `${longLine}\nfix the bug in module ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans.length).toBeGreaterThan(0)
    }
  })

  it('boundary: exactly MIN_LINE_LENGTH - 1 characters is NOT boilerplate', () => {
    const line = 'x'.repeat(BOILERPLATE_MIN_LINE_LENGTH - 1)
    expect(line.length).toBe(BOILERPLATE_MIN_LINE_LENGTH - 1)
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 2 }, (_, i) =>
      input(`under-len-${String(i)}`, `${line}\ntask ${String(i)}`),
    )
    for (const r of detectBoilerplate(inputs)) {
      expect(r.spans).toEqual([])
    }
  })

  it('boundary: exactly MIN_LINE_LENGTH characters IS boilerplate (given enough occurrences)', () => {
    const line = 'x'.repeat(BOILERPLATE_MIN_LINE_LENGTH)
    expect(line.length).toBe(BOILERPLATE_MIN_LINE_LENGTH)
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 2 }, (_, i) =>
      input(`at-len-${String(i)}`, `${line}\ntask ${String(i)}`),
    )
    for (const r of detectBoilerplate(inputs)) {
      expect(r.spans.length).toBeGreaterThan(0)
    }
  })

  it('a bare `"""` delimiter line (3 chars) never qualifies as boilerplate on its own, regardless of occurrence count', () => {
    // Documents the double-handling ruling in the module comment: quarantine
    // owns this line (rule 2), and the length rule keeps this module from
    // independently flagging it too, as a side effect rather than a
    // dependency on quarantine.
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS + 10 }, (_, i) =>
      input(`quote-${String(i)}`, `"""\nsome text ${String(i)}\n"""`),
    )
    for (const r of detectBoilerplate(inputs)) {
      expect(r.spans).toEqual([])
    }
  })

  it('N1 — confirms the documented side effect: a short line inside a boilerplate block splits its span in two', () => {
    // Not a bug to fix — see the doc comment on `detectBoilerplate`'s "SIDE
    // EFFECT" paragraph. Recorded as a test so the documented behavior stays
    // true rather than silently drifting.
    const shortMiddle = 'ok' // well under BOILERPLATE_MIN_LINE_LENGTH
    const longLineA = 'this is the first long boilerplate line, over twenty chars'
    const longLineB = 'this is the second long boilerplate line, also over twenty'
    const block = [longLineA, shortMiddle, longLineB].join('\n')
    const inputs = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      input(`split-${String(i)}`, `${block}\ntask ${String(i)}`),
    )
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      const text = inputFor(inputs, r.id).text
      // Two separate spans, not one bridging span — the short line in
      // between is never merged into its neighbors.
      expect(r.spans.length).toBeGreaterThanOrEqual(2)
      const slices = r.spans.map((s) => text.slice(s.start, s.end))
      expect(slices).toContain(longLineA)
      expect(slices).toContain(longLineB)
      expect(slices).not.toContain(shortMiddle)
      // The short line itself is absent from every excluded span — i.e. it
      // is left in the caller's kept text, which is the side effect.
      for (const s of r.spans) {
        expect(text.slice(s.start, s.end)).not.toBe(shortMiddle)
      }
    }
  })
})

describe('NAMED MUTANT — comparison is verbatim, not case-folded', () => {
  // The module comment states lines are compared "never case-folded... a
  // false negative (missing a genuine paste) is the safe side of the error
  // and a false positive... is not" — case-folding two DIFFERENT strings
  // together (e.g. a genuine paste next to a coincidentally-similar organic
  // line differing only in case) risks exactly the false-positive side the
  // module is built to avoid. Mutating `.trim()` to `.trim().toLowerCase()`
  // in the comparison key passed all 42 round-1 tests, because every fixture
  // used one fixed case throughout.
  it('mixed-case copies of the same block are NOT merged into one boilerplate line', () => {
    const upper = PASTED_BLOCK.toUpperCase()
    const lower = PASTED_BLOCK.toLowerCase()
    expect(upper.length).toBeGreaterThanOrEqual(BOILERPLATE_MIN_LINE_LENGTH)
    // 3 lowercase + 3 uppercase: neither case alone reaches BOILERPLATE_MIN_TEXTS
    // (5), so if comparison were case-folded the combined 6 would wrongly
    // clear the bar as "the same line". Verbatim comparison must see two
    // distinct 3-occurrence lines, neither of which qualifies.
    const inputs = [
      ...Array.from({ length: 3 }, (_, i) =>
        input(`lower-${String(i)}`, `${lower}\ntask ${String(i)}`),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        input(`upper-${String(i)}`, `${upper}\ntask ${String(i)}`),
      ),
    ]
    expect(inputs.length).toBeLessThan(BOILERPLATE_MIN_TEXTS * 2)
    for (const r of detectBoilerplate(inputs)) {
      expect(r.spans).toEqual([])
    }
  })
})

describe('NAMED MUTANT — leading/trailing whitespace is trimmed before comparison', () => {
  // Removing `.trim()` entirely passed all 42 round-1 tests: no fixture had
  // the same logical line indented differently across texts. Pasting the
  // same instruction block from different contexts (a quoted reply, a list
  // item, a raw paste) commonly varies only in surrounding whitespace, so
  // the trim is load-bearing for catching the real defect, not cosmetic.
  it('indented and unindented copies of the same line are recognized as the same boilerplate', () => {
    const indented = `    ${PASTED_BLOCK}`
    const plain = PASTED_BLOCK
    const inputs = [
      ...Array.from({ length: 3 }, (_, i) =>
        input(`indent-${String(i)}`, `${indented}\ntask ${String(i)}`),
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        input(`plain-${String(i)}`, `${plain}\ntask ${String(i)}`),
      ),
    ]
    expect(inputs.length).toBe(BOILERPLATE_MIN_TEXTS)
    const results = detectBoilerplate(inputs)
    for (const r of results) {
      expect(r.spans.length).toBeGreaterThan(0)
    }
    // And the excluded slice is each text's OWN verbatim substring — the
    // indented copies keep their leading spaces in the span (only the
    // COMPARISON is trimmed, not the stored offsets), so slicing still
    // reproduces exactly what that text contains.
    const indentedResult = resultFor(results, 'indent-0')
    const rawIndentedText = `${indented}\ntask 0`
    for (const span of indentedResult.spans) {
      expect(rawIndentedText.slice(span.start, span.end)).toBe(indented)
    }
  })
})
