import { describe, expect, it } from 'vitest'
import { invertRanges, userAuthoredSpans, type KeptSpan } from '../../src/fingerprint/quarantine.ts'

/**
 * `userAuthoredSpans` is the module H2's evidence-quote integrity rests on:
 * every quote `report --verify-refs` checks is re-matched with
 * `prompt.text.includes(quote)` against the ORIGINAL stored text, so a span
 * that does not slice back to a verbatim substring silently poisons that
 * check. These tests are written to the mutant list in `ateam-3a1`'s
 * planning comment, not merely to "cover" the module.
 */

/** Concatenates every kept span's slice — the reconstruction property every test below leans on. */
function keptText(original: string, spans: readonly KeptSpan[]): string {
  return spans.map((s) => original.slice(s.start, s.end)).join('')
}

describe('userAuthoredSpans — no quarantine markers', () => {
  it('keeps the whole string as one span when nothing matches', () => {
    // Baseline: a prompt with no pasted transcript must be untouched, not
    // accidentally fragmented by an over-eager rule.
    const text = 'Please use conventional commits from now on.'
    const spans = userAuthoredSpans(text)
    expect(spans).toEqual([{ start: 0, end: text.length }])
    expect(keptText(text, spans)).toBe(text)
  })

  it('returns no spans for empty text', () => {
    // Degenerate input must not produce a phantom [0,0) span a caller would
    // then slice into an empty string and mistake for "kept content".
    expect(userAuthoredSpans('')).toEqual([])
  })
})

describe('fenced code blocks — rule 1', () => {
  it('excludes a match strictly inside a ``` fence (no-op mutant)', () => {
    // NAMED MUTANT: "quarantine no-ops → match inside ``` fence not kept."
    // If the fence rule silently does nothing, this whole block — including
    // the word "prefer" — reappears in the kept spans.
    const text = [
      'before the fence',
      '```',
      'prefer tabs over spaces',
      '```',
      'after the fence',
    ].join('\n')
    const spans = userAuthoredSpans(text)
    const kept = keptText(text, spans)
    expect(kept).not.toContain('prefer tabs over spaces')
    expect(kept).not.toContain('```')
  })

  it('keeps text BEFORE the fence', () => {
    // NAMED MUTANT: "BEFORE a fence still kept." A detector that quarantines
    // from the start of the prompt (rather than from the opening delimiter)
    // would fail this.
    const text = ['I always want tests first', '```', 'code goes here', '```'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toContain('I always want tests first')
  })

  it('keeps text AFTER a closed fence', () => {
    const text = ['```', 'code goes here', '```', 'and after, please use pnpm'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toContain('and after, please use pnpm')
  })

  it('excludes from an UNCLOSED fence to end of text — rule 4', () => {
    // NAMED MUTANT: "after an UNCLOSED fence not kept." An implementation
    // that only excludes matched fence PAIRS would leave everything after a
    // dangling opening fence in the kept spans, including anything the model
    // wrote past that point.
    const text = [
      'keep this part',
      '```',
      'this trails off with no closing fence, prefer rebase',
    ].join('\n')
    const spans = userAuthoredSpans(text)
    const kept = keptText(text, spans)
    expect(kept).toContain('keep this part')
    expect(kept).not.toContain('prefer rebase')
    // The last kept span must end exactly at the fence line's start, not run
    // past it.
    const last = spans[spans.length - 1]
    expect(last).toBeDefined()
    expect(text.slice(0, last!.end)).not.toContain('```')
  })

  it('tolerates leading whitespace before the fence marker', () => {
    const text = ['  ```', 'indented fence, still a fence, prefer squash', '  ```'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('prefer squash')
  })
})

describe('triple-quote blocks — rule 2', () => {
  it('excludes the observed shape: last session: / """ / marker lines', () => {
    // The shape named explicitly in the planning ruling.
    const text = [
      'last session:',
      '"""',
      '⏺ I fixed the bug by adding a null check',
      '⎿ Ran 4 tests, all passed',
      '"""',
      'is that still how you want it done?',
    ].join('\n')
    const spans = userAuthoredSpans(text)
    const kept = keptText(text, spans)
    expect(kept).not.toContain('I fixed the bug')
    expect(kept).not.toContain('Ran 4 tests')
    expect(kept).toContain('last session:')
    expect(kept).toContain('is that still how you want it done?')
  })

  it('excludes a match strictly inside a """ block (no-op mutant)', () => {
    // NAMED MUTANT: "inside `"""` not kept."
    const text = ['"""', 'always use worktrees for parallel work', '"""'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('always use worktrees')
  })
})

describe('transcript-marker lines — rule 3', () => {
  it('excludes a single ⏺ line without needing a fence', () => {
    // NAMED MUTANT: "on a ⏺ line not kept." Marker lines are pasted output
    // even outside any fence/quote block — Claude Code renders them with no
    // surrounding delimiter of its own.
    const text = [
      'my new instruction:',
      '⏺ Applied the elite-architect pattern',
      'continue with that',
    ].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('Applied the elite-architect pattern')
    expect(kept).toContain('my new instruction:')
    expect(kept).toContain('continue with that')
  })

  it('excludes a ⎿ continuation line', () => {
    const text = ['⎿ Read 12 files', 'please always read before editing'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('Read 12 files')
    expect(kept).toContain('please always read before editing')
  })

  it('tolerates leading whitespace before the marker', () => {
    const text = ['  ⏺ indented output line', 'keep me'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('indented output line')
    expect(kept).toContain('keep me')
  })
})

describe('unfenced Claude Code chrome — rule 3 extension (review round 2)', () => {
  // Found by running the FULL pipeline against the real corpus: a
  // `★ Insight` callout and a bare box-drawing rule line, pasted back
  // unfenced, were not caught by any rule and leaked into the boilerplate
  // detector's output as high-frequency "organic" lines. No unit test in
  // round 1 exercised this shape, which is exactly why it escaped.
  it('excludes a ★ Insight callout line, keeping surrounding prose', () => {
    // The rule is a SINGLE-LINE marker, matching `⏺`/`⎿`'s own shape — it is
    // not a block opener like a fence or `"""`, so only the callout line
    // itself is excluded. The text on adjacent lines is unaffected either
    // way, whether it is more pasted output or the user's own words.
    const text = [
      'here is what you told me last time:',
      '★ Insight ────────────────────────────────────',
      'is that still the plan?',
    ].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('★ Insight')
    expect(kept).toContain('here is what you told me last time:')
    expect(kept).toContain('is that still the plan?')
  })

  it('excludes a bare box-drawing rule line', () => {
    const text = ['before', '────────────────────────────────────', 'after'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('─')
    expect(kept).toContain('before')
    expect(kept).toContain('after')
  })

  it('does NOT exclude an ASCII markdown separator — the false-positive guard', () => {
    // The rule is scoped to Unicode box-drawing characters specifically so a
    // human's own `---`/`===` separator, which is common and typed on any
    // keyboard, is never mistaken for Claude Code's renderer output.
    const text = ['above the line', '---', 'below the line'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toContain('above the line')
    expect(kept).toContain('---')
    expect(kept).toContain('below the line')
  })

  it('does NOT exclude ordinary prose containing an em dash', () => {
    const text = 'a line with — an em dash inside it, not a rule'
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toBe(text)
  })

  it('N3 — excludes a file-tree line starting with ├── , keeping the rest of the line', () => {
    // Measured on the live corpus: `├──`/`└──` at line-start appears in 29
    // prompts — a bordered box or file-tree drawing pasted back unfenced,
    // same shape as `★ Insight` but using structural box-drawing glyphs
    // instead of a star.
    const text = ['before', '├── src/fingerprint/quarantine.ts', 'after'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('src/fingerprint/quarantine.ts')
    expect(kept).toContain('before')
    expect(kept).toContain('after')
  })

  it('N3 — excludes a bordered-box line starting with │', () => {
    const text = ['│ some cell content in a table Claude rendered', 'my own next line'].join('\n')
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).not.toContain('some cell content')
    expect(kept).toContain('my own next line')
  })

  it('N3 — does NOT exclude a line merely containing │ or ├ mid-line, only a line STARTING with one', () => {
    // Symmetric with the ★ rule: the glyph must be the line's own marker,
    // not incidental to a sentence the user wrote.
    const text = 'I typed something like a│b or c├d in my message, not at line start'
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toBe(text)
  })

  it('C2d — does NOT exclude prose that merely CONTAINS a box-drawing character', () => {
    // NAMED MUTANT: replacing `/^[\s\u{2500}-\u{257F}]+$/u` (entirely) with
    // `/[\u{2500}-\u{257F}]/u` (contains) broke nothing in round-1 tests —
    // the only existing false-positive guard used an em dash (U+2014), which
    // sits OUTSIDE the box-drawing block and never exercises this rule at
    // all. A "contains" version would quarantine any prose that happens to
    // mention or include a box-drawing character alongside real words, which
    // is exactly the false-positive the module header says must never
    // happen. `─` (U+2500) here is a genuine box-drawing character, not an
    // em dash — the two are easy to conflate visually but are different code
    // points, which is the point of this test.
    const text = 'use the ─ character in your output, and prefer rebase'
    const kept = keptText(text, userAuthoredSpans(text))
    expect(kept).toBe(text)
  })
})

describe('offsets are verbatim substrings of the original', () => {
  it('every span slices back to exactly what it claims, for a mixed-rule text', () => {
    // NAMED MUTANT class: "offsets wrong". Asserted directly rather than only
    // via keptText, since a bug could accidentally cancel out under
    // concatenation but not under a per-span check.
    const text = [
      'intro line',
      '```',
      'excluded code',
      '```',
      'middle line',
      '⏺ excluded marker',
      'tail line',
    ].join('\n')
    const spans = userAuthoredSpans(text)
    for (const span of spans) {
      const slice = text.slice(span.start, span.end)
      expect(text.indexOf(slice, span.start)).toBe(span.start)
    }
    const kept = keptText(text, spans)
    expect(kept).toContain('intro line')
    expect(kept).toContain('middle line')
    expect(kept).toContain('tail line')
    expect(kept).not.toContain('excluded')
  })

  it('concatenating kept spans never yields text absent from the original', () => {
    const text = ['a', '"""', 'b excluded', '"""', 'c', '```', 'd excluded unterminated'].join('\n')
    const spans = userAuthoredSpans(text)
    const kept = keptText(text, spans)
    // Every character of `kept` must appear, in order, within `text` — the
    // strongest form of "not fabricated" is that `kept` is literally a
    // subsequence-as-substring composition, which `indexOf` search per span
    // (above) already proves per-span; here we additionally confirm the
    // whole reconstruction is contiguous-subset, not just individually valid.
    let searchFrom = 0
    for (const span of spans) {
      const idx = text.indexOf(text.slice(span.start, span.end), searchFrom)
      expect(idx).toBeGreaterThanOrEqual(searchFrom)
      searchFrom = idx + (span.end - span.start)
    }
    expect(kept.length).toBeLessThan(text.length)
  })

  it('never splits an astral-plane emoji surrogate pair', () => {
    // NAMED requirement: "Include an astral-plane emoji case so a surrogate
    // pair is never split." U+1F680 ROCKET is a surrogate pair in UTF-16;
    // slicing between its two code units corrupts it silently (produces a
    // lone surrogate, not a crash), so this must be checked by value, not
    // merely by "did not throw".
    const rocket = '\u{1F680}'
    expect(rocket.length).toBe(2) // sanity: confirms this is in fact a surrogate pair in JS
    const text = `ship it ${rocket} today\n\`\`\`\ncode ${rocket} block\n\`\`\`\ndone ${rocket}`
    const spans = userAuthoredSpans(text)
    const kept = keptText(text, spans)
    // The rocket outside the fence must survive intact, not as a lone
    // surrogate half.
    expect(kept).toContain(`ship it ${rocket} today`)
    expect(kept).toContain(`done ${rocket}`)
    // The rocket inside the fence must be fully excluded, not half-excluded
    // (which would leave one stray surrogate unit behind).
    expect(kept).not.toContain('code')
    expect(kept.includes('\uD83D') && !kept.includes(rocket)).toBe(false)
  })
})

describe('determinism', () => {
  it('the same input twice yields identical output', () => {
    // NAMED MUTANT: nondeterminism. Nothing in this module reads a clock or
    // randomness, but the property is asserted directly rather than assumed.
    const text = ['a', '```', 'b', '```', '⏺ c', 'd'].join('\n')
    expect(userAuthoredSpans(text)).toEqual(userAuthoredSpans(text))
  })
})

describe('invertRanges — the shared composition primitive', () => {
  it('inverts a single excluded range', () => {
    const text = '0123456789'
    expect(invertRanges(text, [{ start: 2, end: 5 }])).toEqual([
      { start: 0, end: 2 },
      { start: 5, end: 10 },
    ])
  })

  it('merges overlapping excluded ranges before inverting (composition with boilerplate spans)', () => {
    // This is the property the extractor leans on: quarantine's own ranges
    // and boilerplate's detected spans can overlap (a boilerplate line
    // sitting inside an otherwise-kept region adjacent to a quarantined
    // block), and the union must not double-count or leave a gap.
    const text = '0123456789'
    const spans = invertRanges(text, [
      { start: 2, end: 5 },
      { start: 4, end: 7 }, // overlaps the previous range
    ])
    expect(spans).toEqual([
      { start: 0, end: 2 },
      { start: 7, end: 10 },
    ])
  })

  it('a range fully contained within an already-merged range does not shrink it', () => {
    // Mutant this catches: merging that always takes the LATER range's end
    // (instead of the wider of the two) would shrink [2,10] to [2,6] here,
    // silently un-excluding text between 6 and 10.
    const text = '0123456789'
    expect(
      invertRanges(text, [
        { start: 2, end: 10 },
        { start: 4, end: 6 },
      ]),
    ).toEqual([{ start: 0, end: 2 }])
  })

  it('returns the whole text when nothing is excluded', () => {
    expect(invertRanges('hello', [])).toEqual([{ start: 0, end: 5 }])
  })

  it('returns no spans when the whole text is excluded', () => {
    expect(invertRanges('hello', [{ start: 0, end: 5 }])).toEqual([])
  })

  it('C1 — normalizes an inverted range (start > end) rather than duplicating text', () => {
    // REAL BUG, found by PE mutation review, not by any test in round 1:
    // `[{start: 8, end: 3}]` sorted by its RAW start (8) landed after a
    // later, lower range, so the merge loop treated it as non-overlapping
    // and both survived — unsorted, overlapping output whose concatenated
    // slices duplicate characters 3-7 of the original. `invertRanges` is the
    // PUBLIC composition seam `boilerplate.ts`'s spans flow through, and
    // that module never learned "start <= end" as an invariant to uphold, so
    // normalizing must happen HERE, not by trusting callers.
    const text = '0123456789'
    const spans = invertRanges(text, [{ start: 8, end: 3 }])
    expect(spans).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 10 },
    ])
    // The general property every caller relies on: ascending, non-overlapping,
    // and the concatenation contains no character twice.
    expect(keptText(text, spans)).toBe('01289')
  })

  it('C1 — clamps a negative start to 0 rather than only working by luck', () => {
    // Correct today because `cursor` starts at 0, but that is an accident of
    // `invertRanges`'s own loop, not a property `mergeRanges` enforces — a
    // negative start must be clamped at the source so `mergeRanges` is
    // correct standalone, independent of who calls it.
    expect(invertRanges('0123456789', [{ start: -5, end: 3 }])).toEqual([{ start: 3, end: 10 }])
  })

  it('C1 — clamps a range PAST the end of the text, not only one before its start', () => {
    // The residual half of C1's clamp, found by probing the fix rather than
    // by re-reading it: `mergeRanges` bounded the LOWER end at 0 and left the
    // upper end unbounded, so this returned `[{start: 0, end: 12}]` for a
    // 10-character string — a span naming a position the text does not have.
    //
    // It never threw, which is why nothing caught it: `String.slice` clamps
    // silently, so the span reads as well-formed and yields plausible text.
    // The reason it matters is downstream — these offsets become
    // `EvidenceRef.quote` positions, and `report --verify-refs` re-matches
    // every quote against the stored prompt. A span claiming to end past the
    // prompt's end is a claim about text that does not exist, which is the
    // fabricated evidence this module exists to prevent, reached through the
    // interval arithmetic instead of through a bad quote.
    const text = '0123456789'
    expect(invertRanges(text, [{ start: 12, end: 20 }])).toEqual([{ start: 0, end: text.length }])
    // A range straddling the end keeps only what precedes it, and never
    // reports an `end` beyond the text.
    expect(invertRanges(text, [{ start: 7, end: 99 }])).toEqual([{ start: 0, end: 7 }])
  })

  it('C1 — every returned span indexes real text, for every shape of input', () => {
    // The property the three cases above are instances of, asserted directly
    // so a future edit to the clamp cannot satisfy them individually while
    // breaking the invariant they exist to protect. Deliberately includes the
    // degenerate shapes (empty range, range at each boundary, unsorted pair)
    // because those are where interval arithmetic goes wrong.
    const text = '0123456789'
    const inputs: readonly (readonly { readonly start: number; readonly end: number }[])[] = [
      [{ start: 8, end: 3 }],
      [{ start: -5, end: 3 }],
      [{ start: 12, end: 20 }],
      [{ start: 5, end: 5 }],
      [{ start: 0, end: text.length }],
      [
        { start: 6, end: 8 },
        { start: 1, end: 3 },
      ],
    ]
    for (const excluded of inputs) {
      let previousEnd = 0
      for (const span of invertRanges(text, excluded)) {
        expect(span.start).toBeGreaterThanOrEqual(previousEnd) // ascending, non-overlapping
        expect(span.end).toBeLessThanOrEqual(text.length) // indexes real text
        expect(span.start).toBeLessThanOrEqual(span.end) // never inverted
        previousEnd = span.end
      }
    }
  })

  it('C1 — adjacent ranges (touching, not overlapping) merge into one', () => {
    expect(
      invertRanges('0123456789', [
        { start: 2, end: 5 },
        { start: 5, end: 7 },
      ]),
    ).toEqual([
      { start: 0, end: 2 },
      { start: 7, end: 10 },
    ])
  })

  it('C1 — a range at position 0 and a range touching end-of-text both invert correctly', () => {
    expect(
      invertRanges('0123456789', [
        { start: 0, end: 2 },
        { start: 8, end: 10 },
      ]),
    ).toEqual([{ start: 2, end: 8 }])
  })

  it('C1 — empty excluded-range input on non-empty text returns the whole text (regression guard, not new behavior)', () => {
    expect(invertRanges('abc', [])).toEqual([{ start: 0, end: 3 }])
  })
})
