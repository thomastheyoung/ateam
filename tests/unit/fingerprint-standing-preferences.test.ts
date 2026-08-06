import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  SUBSTANTIVE_MIN_PROMPTS,
  countRestatement,
  isSubstantive,
  matchSpans,
  toBaselineMetric,
  toClaim,
  toMatchablePrompts,
  toSessionFacts,
  type MatchablePrompt,
  type RestatementCount,
  type SessionFacts,
} from '../../src/fingerprint/standing-preferences.ts'
import type { PreferencePattern } from '../../src/fingerprint/catalogue.ts'
import { asProjectDir, asRecordUuid, asSessionId, type SessionId } from '../../src/domain/ids.ts'
import type { Prompt } from '../../src/domain/corpus.ts'
import { BOILERPLATE_MIN_TEXTS } from '../../src/fingerprint/boilerplate.ts'
import { validateClaim, type Claim, type EvidenceRef } from '../../src/domain/claims.ts'

/**
 * `catalogue.ts` is owned by a different agent building in parallel; these
 * tests build `PreferencePattern` literals by hand against the interface
 * shape specified in planning rather than importing real catalogue entries,
 * per the instruction to not create that file here.
 */
function pattern(
  slug: string,
  phrases: readonly string[],
  overrides: Partial<PreferencePattern> = {},
): PreferencePattern {
  return {
    slug,
    phrases,
    restatementLabel: `restated: ${slug}`,
    falsifiedBy: `contradicted: ${slug}`,
    ...overrides,
  }
}

const PROJECT_DIR = asProjectDir('-Users-tlj-local-ateam')
const SESSION_A = asSessionId('session-a')
const SESSION_B = asSessionId('session-b')

let uuidCounter = 0
function freshUuid(): string {
  uuidCounter += 1
  return `uuid-${String(uuidCounter)}`
}

function makePrompt(overrides: Partial<Prompt> & { readonly text: string }): Prompt {
  return {
    uuid: asRecordUuid(freshUuid()),
    sessionId: SESSION_A,
    projectDir: PROJECT_DIR,
    source: 'typed',
    originKind: null,
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitBranch: null,
    cwd: null,
    ...overrides,
  }
}

function matchable(
  overrides: Partial<MatchablePrompt> & { readonly text: string },
): MatchablePrompt {
  return {
    uuid: asRecordUuid(freshUuid()),
    sessionId: SESSION_A,
    projectDir: PROJECT_DIR,
    timestamp: '2026-01-01T00:00:00.000Z',
    matchable: [{ start: 0, end: overrides.text.length }],
    ...overrides,
  }
}

describe('toMatchablePrompts', () => {
  it('excludes a phrase that appears only inside a block repeated across BOILERPLATE_MIN_TEXTS distinct prompts, but keeps it when it appears in a prompt own prose', () => {
    // NAMED MUTANT: `matchable = [{start:0,end:text.length}]` passthrough —
    // a detector that never excludes anything would let the pasted phrase
    // remain matchable in every one of the repeated prompts too.
    const pastedBlock = 'Before each commit, run the full validation suite and paste the output.'
    const repeated = Array.from({ length: BOILERPLATE_MIN_TEXTS }, (_, i) =>
      makePrompt({ text: `${pastedBlock}\nfix bug number ${String(i)}` }),
    )
    const organic = makePrompt({ text: `${pastedBlock} is something I typed myself just now.` })

    const result = toMatchablePrompts([...repeated, organic])

    for (const mp of result.slice(0, repeated.length)) {
      const keptText = mp.matchable.map((s) => mp.text.slice(s.start, s.end)).join('')
      expect(keptText).not.toContain(pastedBlock)
    }
    const organicResult = result[result.length - 1]
    expect(organicResult).toBeDefined()
    const organicKept = organicResult!.matchable
      .map((s) => organicResult!.text.slice(s.start, s.end))
      .join('')
    expect(organicKept).toContain(pastedBlock)
  })

  it('every input prompt is present in the output, including one entirely quarantined with empty matchable spans', () => {
    // NAMED MUTANT: silently shrinking denominator — dropping a fully
    // excluded prompt from the output rather than returning it with an
    // empty `matchable` array.
    const fullyFenced = makePrompt({ text: '```\nentirely code, nothing organic\n```' })
    const normal = makePrompt({ text: 'please use pnpm for this project' })

    const result = toMatchablePrompts([fullyFenced, normal])

    expect(result).toHaveLength(2)
    const fencedResult = result.find((r) => r.uuid === fullyFenced.uuid)
    expect(fencedResult).toBeDefined()
    expect(fencedResult!.matchable).toEqual([])
    const normalResult = result.find((r) => r.uuid === normal.uuid)
    expect(normalResult).toBeDefined()
    expect(normalResult!.matchable.length).toBeGreaterThan(0)
  })

  it('preserves the full original text, not a cleaned copy', () => {
    const original = '```\nfenced\n```\nplease use pnpm'
    const p = makePrompt({ text: original })
    const [result] = toMatchablePrompts([p])
    expect(result).toBeDefined()
    expect(result!.text).toBe(original)
  })
})

describe('matchSpans', () => {
  const pnpmPattern = pattern('use-pnpm', ['use pnpm'])

  it('a phrase straddling a matchable/excluded boundary does NOT match', () => {
    // NAMED MUTANT: concatenate-then-search. "use" ends one matchable span,
    // an excluded region sits between, and "pnpm" begins the next matchable
    // span — concatenating the slices would fabricate "use pnpm" contiguous
    // in the joined string even though it never appears contiguously in the
    // original text.
    const text = 'use [EXCLUDED] pnpm'
    // matchable spans: "use " (0-4) and " pnpm" is inside brackets except the
    // trailing "pnpm" after the bracket — construct spans that, if joined,
    // would spell "use pnpm" but do not appear contiguously in `text`.
    const prompt = matchable({
      text,
      matchable: [
        { start: 0, end: 3 }, // "use"
        { start: 16, end: 20 }, // "pnpm"
      ],
    })
    const spans = matchSpans(prompt, pnpmPattern)
    expect(spans).toEqual([])
  })

  it('matches a phrase fully contained within a single matchable span', () => {
    const text = 'please use pnpm here'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, pnpmPattern)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('use pnpm')
  })

  it('every returned span slices back to a case-insensitive equal of some phrase, including with a length-changing fold (İ)', () => {
    // NAMED MUTANT: naive `text.toLowerCase().indexOf` — 'İ'.toLowerCase()
    // has length 2 (not 1), so a folded-string offset used directly against
    // the ORIGINAL string is off by however many characters the fold grew
    // by. Using 'İ' inside the searched text (not the phrase) so a
    // length-changing fold of the HAYSTACK is exercised, matching the
    // documented failure mode precisely.
    const phraseFor = pattern('greet', ['hello'])
    const text = 'İ said hello to everyone'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, phraseFor)

    for (const span of spans) {
      const slice = text.slice(span.start, span.end)
      const matchesSomePhrase = phraseFor.phrases.some(
        (phrase) => slice.toLowerCase() === phrase.toLowerCase(),
      )
      expect(matchesSomePhrase).toBe(true)
      // And the offset must be a genuine substring boundary of the ORIGINAL text.
      expect(text.slice(span.start, span.end)).toBe(slice)
    }
  })

  it('matches case-insensitively on ordinary ASCII', () => {
    const text = 'Please USE PNPM for installs'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, pnpmPattern)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('USE PNPM')
  })

  it('phrase order in the pattern does not change the output', () => {
    // NAMED MUTANT: an implementation that stops at the first phrase match
    // per span, or otherwise lets iteration order leak into results.
    const text = 'always commit then push, and always use pnpm'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })

    const forward = pattern('order-test', ['commit then push', 'use pnpm'])
    const backward = pattern('order-test', ['use pnpm', 'commit then push'])

    expect(matchSpans(prompt, forward)).toEqual(matchSpans(prompt, backward))
  })

  it('returns all matching spans across all phrases, sorted ascending by start', () => {
    const multi = pattern('multi', ['pnpm', 'commit'])
    const text = 'commit first, then use pnpm to install'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, multi)
    expect(spans.length).toBe(2)
    expect(spans[0]!.start).toBeLessThan(spans[1]!.start)
    expect(text.slice(spans[0]!.start, spans[0]!.end).toLowerCase()).toBe('commit')
    expect(text.slice(spans[1]!.start, spans[1]!.end).toLowerCase()).toBe('pnpm')
  })

  it('returns no spans when nothing matches', () => {
    const text = 'nothing relevant here'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    expect(matchSpans(prompt, pnpmPattern)).toEqual([])
  })

  it('skips a phrase whose own case fold changes length, rather than risking a misaligned offset (haystack side, İ in the prompt text)', () => {
    // Covers the haystack-side length-preservation guard (line 186's
    // `!lengthPreserved` on the matchable span itself): a matchable span
    // containing a length-changing character must be skipped entirely rather
    // than searched via a misaligned fold.
    const weirdPhrase = pattern('weird', ['İ said hello'])
    const text = 'İ said hello to everyone'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    // Must not throw, and must not fabricate an offset. The haystack-side
    // guard (line 186's `!lengthPreserved` on the matchable span itself)
    // means the ENTIRE span containing 'İ' is skipped outright, so the
    // specific expected outcome is zero spans — not merely "if any spans are
    // returned, they're genuine substrings," which would pass vacuously were
    // `spans` empty for an unrelated reason (e.g. the guard being deleted
    // entirely and the phrase simply not matching some other way).
    const spans = matchSpans(prompt, weirdPhrase)
    expect(spans).toEqual([])
  })

  it('skips a phrase whose own case fold changes length, rather than risking a misaligned offset (phrase side, İ only in the catalogue phrase)', () => {
    // Covers the phrase-side length-preservation guard specifically: the
    // MATCHABLE TEXT is plain ASCII (so it clears the haystack-side guard and
    // reaches the per-phrase loop), but the PHRASE itself contains a
    // length-changing character. The matching contract requires catalogue
    // phrases stored lowercase, but this guard must hold regardless of what
    // a caller passes — an unsafe phrase must be skipped, not searched for
    // via a misaligned fold.
    const weirdPhrase = pattern('weird', ['İstanbul office'])
    const text = 'please use the istanbul office for this'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, weirdPhrase)
    expect(spans).toEqual([])
  })

  it('a pattern with an empty-string phrase contributes no matches for that phrase', () => {
    // Covers findAllOccurrences's `needle.length === 0` guard — an empty
    // phrase must never match every position in the haystack.
    const withEmpty = pattern('has-empty', ['', 'use pnpm'])
    const text = 'please use pnpm now'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, withEmpty)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('use pnpm')
  })

  it('two partially overlapping phrase hits merge into one wider span, extending the earlier one', () => {
    // Covers mergeSortedSpans's `span.end > last.end` TRUE branch: two hits
    // that overlap but neither fully contains the other, so the second must
    // extend the merged range's end rather than being absorbed as a no-op.
    const overlap = pattern('overlap', ['commit then push', 'push, and open'])
    const text = 'always commit then push, and open a PR'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, overlap)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('commit then push, and open')
  })

  it('a phrase fully contained within an already-covered merged span contributes no new merged range', () => {
    // Covers mergeSortedSpans's `span.end <= last.end` (overlap-but-no-extend,
    // i.e. the SECOND, narrower span sorts after the wide one at the same
    // start and does not extend it): "pnpm install" (0-12) starts at the
    // same offset as and fully contains "pnpm" (0-4). Sorted by (start, end),
    // the narrower "pnpm" (end 4) sorts BEFORE "pnpm install" (end 12) since
    // both start at 0 — so use two phrases whose wide span starts no later
    // than, and ends no earlier than, the narrow one once sorted: "pnpm
    // install now" (start 5) fully contains "install" (start 5) at the same
    // start, sorted with the shorter one first by end — construct the
    // reverse so the WIDE span is processed first.
    const wide = pattern('wide-then-narrow', ['pnpm install now', 'install'])
    const text = 'please pnpm install now please'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, wide)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('pnpm install now')
  })

  it('two phrase hits sharing the same start are sorted by end as the tiebreak', () => {
    // Covers the sort comparator's `a.end - b.end` fallback (line 139): both
    // hits start at the same offset, so start-only comparison alone cannot
    // order them.
    const sameStart = pattern('same-start', ['pnpm', 'pnpm install'])
    const text = 'please pnpm install now'
    const prompt = matchable({ text, matchable: [{ start: 0, end: text.length }] })
    const spans = matchSpans(prompt, sameStart)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toBeDefined()
    expect(text.slice(span!.start, span!.end)).toBe('pnpm install')
  })
})

describe('toSessionFacts', () => {
  it('computes correct per-session first/last timestamp from a SHUFFLED (non-timestamp-ordered) fixture', () => {
    // NAMED MUTANT: first-seen/last-seen tracking instead of min/max
    // reduction. The fixture is deliberately NOT in timestamp order — the
    // middle timestamp appears first in the array — so a first-seen/last-seen
    // implementation would report the wrong first or last value.
    const prompts: MatchablePrompt[] = [
      matchable({
        text: 'middle',
        sessionId: SESSION_A,
        timestamp: '2026-01-15T12:00:00.000Z',
      }),
      matchable({
        text: 'last chronologically, first in array',
        sessionId: SESSION_A,
        timestamp: '2026-01-20T00:00:00.000Z',
      }),
      matchable({
        text: 'first chronologically, last in array',
        sessionId: SESSION_A,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]

    const facts = toSessionFacts(prompts)
    expect(facts).toHaveLength(1)
    const [sessionFacts] = facts
    expect(sessionFacts).toBeDefined()
    expect(sessionFacts!.firstTimestamp).toBe('2026-01-01T00:00:00.000Z')
    expect(sessionFacts!.lastTimestamp).toBe('2026-01-20T00:00:00.000Z')
  })

  it('groups by sessionId, one SessionFacts per distinct session', () => {
    const prompts: MatchablePrompt[] = [
      matchable({ text: 'a1', sessionId: SESSION_A, timestamp: '2026-01-01T00:00:00.000Z' }),
      matchable({ text: 'b1', sessionId: SESSION_B, timestamp: '2026-01-02T00:00:00.000Z' }),
      matchable({ text: 'a2', sessionId: SESSION_A, timestamp: '2026-01-03T00:00:00.000Z' }),
    ]
    const facts = toSessionFacts(prompts)
    expect(facts).toHaveLength(2)
    const a = facts.find((f) => f.sessionId === SESSION_A)
    const b = facts.find((f) => f.sessionId === SESSION_B)
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(a!.promptCount).toBe(2)
    expect(b!.promptCount).toBe(1)
  })

  it('a session whose every prompt is fully excluded (empty matchable) still reports its true promptCount', () => {
    // NAMED MUTANT: deriving promptCount from surviving matchable text
    // instead of from prompt presence.
    const prompts: MatchablePrompt[] = [
      matchable({ text: 'fenced one', sessionId: SESSION_A, matchable: [] }),
      matchable({ text: 'fenced two', sessionId: SESSION_A, matchable: [] }),
      matchable({ text: 'fenced three', sessionId: SESSION_A, matchable: [] }),
    ]
    const facts = toSessionFacts(prompts)
    expect(facts).toHaveLength(1)
    const [sessionFacts] = facts
    expect(sessionFacts).toBeDefined()
    expect(sessionFacts!.promptCount).toBe(3)
  })

  it('returns empty for an empty prompt list', () => {
    expect(toSessionFacts([])).toEqual([])
  })
})

describe('isSubstantive', () => {
  function facts(promptCount: number): SessionFacts {
    return {
      sessionId: SESSION_A,
      projectDir: PROJECT_DIR,
      promptCount,
      firstTimestamp: '2026-01-01T00:00:00.000Z',
      lastTimestamp: '2026-01-01T00:00:00.000Z',
    }
  }

  it('is false at exactly MIN-1 prompts', () => {
    // NAMED MUTANT: `>` instead of `>=`, or an off-by-one boundary.
    expect(isSubstantive(facts(SUBSTANTIVE_MIN_PROMPTS - 1))).toBe(false)
  })

  it('is true at exactly MIN prompts', () => {
    expect(isSubstantive(facts(SUBSTANTIVE_MIN_PROMPTS))).toBe(true)
  })

  it('is true well above MIN', () => {
    expect(isSubstantive(facts(SUBSTANTIVE_MIN_PROMPTS + 10))).toBe(true)
  })

  it('is false for zero prompts', () => {
    expect(isSubstantive(facts(0))).toBe(false)
  })
})

/*
 * =====================================================================
 * Agent C: counting and claim-assembly layer.
 * =====================================================================
 */

const PROJECT_1 = PROJECT_DIR
const PROJECT_2 = asProjectDir('-Users-tlj-local-other')
const PROJECT_3 = asProjectDir('-Users-tlj-local-third')
const PROJECT_4 = asProjectDir('-Users-tlj-local-fourth')
const PROJECT_5 = asProjectDir('-Users-tlj-local-fifth')

const worktreePattern = pattern('worktree', ['new worktree'])

function session(id: string): SessionId {
  return asSessionId(id)
}

/** A matchable prompt with a single matchable span covering the whole text, one session per call unless overridden. */
function mp(overrides: Partial<MatchablePrompt> & { readonly text: string }): MatchablePrompt {
  return matchable(overrides)
}

describe('countRestatement', () => {
  it('TAUTOLOGY GUARD: substantiveCounterSessions is a real independent measurement, not derivable by subtraction from any single other population', () => {
    // Fixture built so restatedSessions, substantiveCounterSessions,
    // substantive-total, and non-substantive-total are ALL PAIRWISE DISTINCT
    // and substantiveCounterSessions is not derivable from any ONE of the
    // others by subtraction:
    //
    //   S1 (substantive, 3 prompts): restates the pattern -> RESTATED,
    //       but itself counts toward "restated sessions that are also
    //       substantive" -- this is the (b) case from the brief.
    //   S2 (substantive, 3 prompts): does NOT restate -> substantiveCounterSessions.
    //   S3 (NON-substantive, 2 prompts): does NOT restate, and because it
    //       is non-substantive it must NOT count toward
    //       substantiveCounterSessions -- this is the (a) case from the brief.
    //   S4 (NON-substantive, 2 prompts): RESTATES the pattern despite being
    //       non-substantive -- a restated session that is itself
    //       non-substantive, per the brief's (b) requirement combined with
    //       (a): this session must count toward restatedSessions but must
    //       NOT suppress substantiveCounterSessions or inflate the
    //       substantive total.
    //
    // totalSessions = 4, substantiveTotal = 2 (S1, S2), nonSubstantiveTotal = 2 (S3, S4).
    // restatedSessions = 2 (S1, S4). substantiveCounterSessions = 1 (S2 only:
    // S3 is excluded because it is non-substantive despite not restating).
    //
    // Naive subtraction `substantiveTotal - restatedSessions` = 2 - 2 = 0,
    // which is WRONG (real answer is 1) and also does not equal
    // totalSessions - restatedSessions (4 - 2 = 2, also wrong). Both wrong
    // numbers are pairwise distinct from the correct answer, so this
    // fixture kills the subtraction mutant regardless of which population
    // it subtracts from.
    //
    // NOTE: `nonSubstantiveTotal - 1` = 2 - 1 = 1 ALSO happens to equal the
    // correct answer in THIS fixture, so it alone would not kill a
    // `substantiveCounterSessions = nonSubstantiveTotal - 1` mutant — see
    // the SECOND fixture below, added specifically to close that gap.
    const s1 = [
      mp({
        text: 'please use a new worktree for this',
        sessionId: session('s1'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok continuing work here', sessionId: session('s1'), projectDir: PROJECT_1 }),
      mp({ text: 'looks good, thanks', sessionId: session('s1'), projectDir: PROJECT_1 }),
    ]
    const s2 = [
      mp({ text: 'just fix the bug please', sessionId: session('s2'), projectDir: PROJECT_1 }),
      mp({ text: 'ok continuing', sessionId: session('s2'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks that works', sessionId: session('s2'), projectDir: PROJECT_1 }),
    ]
    const s3 = [
      mp({
        text: 'quick question about the config',
        sessionId: session('s3'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok got it thanks', sessionId: session('s3'), projectDir: PROJECT_1 }),
    ]
    const s4 = [
      mp({
        text: 'set up a new worktree quickly',
        sessionId: session('s4'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'thanks, thats all', sessionId: session('s4'), projectDir: PROJECT_1 }),
    ]

    const allPrompts = [...s1, ...s2, ...s3, ...s4]
    const sessions = toSessionFacts(allPrompts)
    expect(sessions).toHaveLength(4)
    // Sanity-check the fixture's own substantiveness split before asserting
    // on countRestatement's output.
    const substantiveIds = sessions.filter(isSubstantive).map((f) => f.sessionId)
    expect(substantiveIds.sort()).toEqual([session('s1'), session('s2')].sort())

    const result = countRestatement(allPrompts, sessions, worktreePattern)

    expect(result.totalSessions).toBe(4)
    expect(result.restatedSessions).toBe(2) // s1, s4
    expect(result.substantiveCounterSessions).toBe(1) // s2 only

    // The core anti-tautology assertion from the brief.
    expect(result.restatedSessions + result.substantiveCounterSessions).toBeLessThan(
      result.totalSessions,
    )

    // NAMED MUTANT (verify by hand, then revert): `substantiveCounterSessions =
    // substantiveTotal - restatedSessions` = 2 - 2 = 0 !== 1 (real answer).
    // `substantiveCounterSessions = totalSessions - restatedSessions` = 4 - 2 = 2 !== 1.
    // Both subtraction forms disagree with the measured 1, which is what
    // this test exists to catch.
    const substantiveTotal = substantiveIds.length
    expect(result.substantiveCounterSessions).not.toBe(substantiveTotal - result.restatedSessions)
    expect(result.substantiveCounterSessions).not.toBe(
      result.totalSessions - result.restatedSessions,
    )
  })

  it('TAUTOLOGY GUARD (second fixture): substantiveCounterSessions is not derivable from nonSubstantiveTotal - 1 either', () => {
    // The first fixture's substantiveCounterSessions (1) happens to also
    // equal nonSubstantiveTotal - 1 (2 - 1 = 1) there, so a
    // `substantiveCounterSessions = nonSubstantiveTotal - 1` mutant would
    // have survived that test undetected (only caught incidentally
    // elsewhere, by a negative-value check on a DIFFERENT fixture). This
    // fixture is shaped so that equality does not hold:
    //
    //   S1 (substantive, restates): counts toward restatedSessions.
    //   S2, S3 (substantive, do NOT restate): both count toward
    //       substantiveCounterSessions -> substantiveCounterSessions = 2.
    //   S4, S5, S6 (NON-substantive, do NOT restate): nonSubstantiveTotal = 3,
    //       so nonSubstantiveTotal - 1 = 2 -- STILL equal to the correct
    //       answer by coincidence of this shape, so bump to four
    //       non-substantive sessions instead (S4-S7): nonSubstantiveTotal = 4,
    //       nonSubstantiveTotal - 1 = 3 != substantiveCounterSessions (2).
    const s1 = [
      mp({
        text: 'please use a new worktree here',
        sessionId: session('t2-s1'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok', sessionId: session('t2-s1'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('t2-s1'), projectDir: PROJECT_1 }),
    ]
    const s2 = [
      mp({ text: 'unrelated ask one', sessionId: session('t2-s2'), projectDir: PROJECT_1 }),
      mp({ text: 'ok', sessionId: session('t2-s2'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('t2-s2'), projectDir: PROJECT_1 }),
    ]
    const s3 = [
      mp({ text: 'unrelated ask two', sessionId: session('t2-s3'), projectDir: PROJECT_1 }),
      mp({ text: 'ok', sessionId: session('t2-s3'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('t2-s3'), projectDir: PROJECT_1 }),
    ]
    const nonSubstantive = ['t2-s4', 't2-s5', 't2-s6', 't2-s7'].flatMap((id) => [
      mp({ text: 'short one', sessionId: session(id), projectDir: PROJECT_1 }),
      mp({ text: 'short two', sessionId: session(id), projectDir: PROJECT_1 }),
    ])

    const allPrompts = [...s1, ...s2, ...s3, ...nonSubstantive]
    const sessions = toSessionFacts(allPrompts)
    expect(sessions).toHaveLength(7)
    const substantiveCount = sessions.filter(isSubstantive).length
    const nonSubstantiveCount = sessions.length - substantiveCount
    expect(substantiveCount).toBe(3) // s1, s2, s3
    expect(nonSubstantiveCount).toBe(4) // s4-s7

    const result = countRestatement(allPrompts, sessions, worktreePattern)
    expect(result.restatedSessions).toBe(1) // s1 only
    expect(result.substantiveCounterSessions).toBe(2) // s2, s3

    // NAMED MUTANT: `substantiveCounterSessions = nonSubstantiveCount - 1` =
    // 4 - 1 = 3 !== 2 (real answer) -- this is the mutant the first fixture
    // could not distinguish from a correct implementation.
    expect(result.substantiveCounterSessions).not.toBe(nonSubstantiveCount - 1)
  })

  it('daySpan is a CALENDAR span, not a count of distinct active days', () => {
    // NAMED MUTANT: distinct active days (would be 2, since matches occur on
    // exactly two calendar days with nothing in between).
    const s1 = [
      mp({
        text: 'new worktree please, day one',
        sessionId: session('s1'),
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'continuing', sessionId: session('s1'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'ok thanks', sessionId: session('s1'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const s2 = [
      mp({
        text: 'new worktree again, day ten',
        sessionId: session('s2'),
        timestamp: '2026-01-10T00:00:00.000Z',
      }),
      mp({ text: 'continuing', sessionId: session('s2'), timestamp: '2026-01-10T01:00:00.000Z' }),
      mp({ text: 'ok thanks', sessionId: session('s2'), timestamp: '2026-01-10T02:00:00.000Z' }),
    ]
    const allPrompts = [...s1, ...s2]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)

    expect(result.daySpan).toBe(10) // Jan 1 -> Jan 10 inclusive = 10 days
    expect(result.daySpan).not.toBe(2) // distinct-active-days mutant
  })

  it('daySpan is 1 for a single restated day (never 0)', () => {
    const s1 = [
      mp({
        text: 'new worktree please',
        sessionId: session('s1'),
        timestamp: '2026-03-05T00:00:00.000Z',
      }),
      mp({ text: 'continuing', sessionId: session('s1'), timestamp: '2026-03-05T01:00:00.000Z' }),
      mp({ text: 'ok thanks', sessionId: session('s1'), timestamp: '2026-03-05T02:00:00.000Z' }),
    ]
    const sessions = toSessionFacts(s1)
    const result = countRestatement(s1, sessions, worktreePattern)
    expect(result.daySpan).toBe(1)
  })

  it('projects counts RESTATED sessions only, not the whole population', () => {
    // NAMED MUTANT: population project count (5), instead of restated-only (2).
    const restatedInP1 = [
      mp({ text: 'new worktree here', sessionId: session('p1a'), projectDir: PROJECT_1 }),
      mp({ text: 'ok', sessionId: session('p1a'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('p1a'), projectDir: PROJECT_1 }),
    ]
    const restatedInP2 = [
      mp({ text: 'new worktree there', sessionId: session('p2a'), projectDir: PROJECT_2 }),
      mp({ text: 'ok', sessionId: session('p2a'), projectDir: PROJECT_2 }),
      mp({ text: 'thanks', sessionId: session('p2a'), projectDir: PROJECT_2 }),
    ]
    const noMatchP3 = [
      mp({ text: 'unrelated work here', sessionId: session('p3a'), projectDir: PROJECT_3 }),
      mp({ text: 'ok', sessionId: session('p3a'), projectDir: PROJECT_3 }),
      mp({ text: 'thanks', sessionId: session('p3a'), projectDir: PROJECT_3 }),
    ]
    const noMatchP4 = [
      mp({ text: 'unrelated work here too', sessionId: session('p4a'), projectDir: PROJECT_4 }),
      mp({ text: 'ok', sessionId: session('p4a'), projectDir: PROJECT_4 }),
      mp({ text: 'thanks', sessionId: session('p4a'), projectDir: PROJECT_4 }),
    ]
    const noMatchP5 = [
      mp({ text: 'unrelated once more', sessionId: session('p5a'), projectDir: PROJECT_5 }),
      mp({ text: 'ok', sessionId: session('p5a'), projectDir: PROJECT_5 }),
      mp({ text: 'thanks', sessionId: session('p5a'), projectDir: PROJECT_5 }),
    ]
    const allPrompts = [...restatedInP1, ...restatedInP2, ...noMatchP3, ...noMatchP4, ...noMatchP5]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)

    expect(result.projects).toBe(2)
    expect(result.projects).not.toBe(5)
  })

  it('ONE-PROJECT FALLBACK: a pattern restated in exactly one project across >=3 sessions still yields 3 refs', () => {
    // NAMED MUTANT: project-first implemented as a hard constraint (would
    // cap at 1 ref, or make toClaim return null for lack of 3 distinct refs).
    const prompts = [
      mp({
        text: 'new worktree, session one',
        sessionId: session('one'),
        projectDir: PROJECT_1,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({
        text: 'new worktree, session two',
        sessionId: session('two'),
        projectDir: PROJECT_1,
        timestamp: '2026-01-02T00:00:00.000Z',
      }),
      mp({
        text: 'new worktree, session three',
        sessionId: session('three'),
        projectDir: PROJECT_1,
        timestamp: '2026-01-03T00:00:00.000Z',
      }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)

    expect(result.refs.length).toBeGreaterThanOrEqual(3)
    const distinctPromptUuids = new Set(result.refs.map((r) => r.promptUuid))
    expect(distinctPromptUuids.size).toBeGreaterThanOrEqual(3)

    const claim = toClaim(result, worktreePattern)
    expect(claim).not.toBeNull()
  })

  it('project-first ordering: slots 1..4 still draw from 3 DIFFERENT projects, not 3 more from the dominant one', () => {
    // Project 1 has the most matching sessions/prompts (5, so it is also the
    // DOMINANT project and wins slot 0 — see the dedicated dominant-project
    // test below), projects 2 and 3 have exactly one each. A "3 earliest
    // overall" implementation would put every ref in project 1; project-first
    // (now operating on slots AFTER the dominant-project showcase) must still
    // pick one ref per distinct project from the remaining pool.
    const bigProject = Array.from({ length: 5 }, (_, i) =>
      mp({
        text: `new worktree, big project entry ${String(i)}`,
        sessionId: session(`big-${String(i)}`),
        projectDir: PROJECT_1,
        timestamp: `2026-01-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
      }),
    )
    const smallProject2 = mp({
      text: 'new worktree over here too',
      sessionId: session('small-2'),
      projectDir: PROJECT_2,
      timestamp: '2026-01-20T00:00:00.000Z',
    })
    const smallProject3 = mp({
      text: 'new worktree, third project',
      sessionId: session('small-3'),
      projectDir: PROJECT_3,
      timestamp: '2026-01-21T00:00:00.000Z',
    })

    const allPrompts = [...bigProject, smallProject2, smallProject3]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)

    // Slot 0 is the dominant-project showcase (PROJECT_1).
    expect(result.refs[0]?.projectDir).toBe(PROJECT_1)

    // Slots 1..4 (i.e. the first 4 refs total, minus the showcase) must
    // still cover all 3 distinct projects, not just re-draw from PROJECT_1.
    const projectDirsAfterShowcase = new Set(result.refs.slice(1, 4).map((r) => r.projectDir))
    expect(projectDirsAfterShowcase).toEqual(new Set([PROJECT_1, PROJECT_2, PROJECT_3]))

    // And across the whole selection, all 3 distinct projects are represented.
    const allProjectDirs = new Set(result.refs.map((r) => r.projectDir))
    expect(allProjectDirs).toEqual(new Set([PROJECT_1, PROJECT_2, PROJECT_3]))
  })

  it('quote construction: a match NOT at end-of-text is bounded by the following newline (not the string end)', () => {
    // Covers `buildQuote`'s `nextNewline === -1 ? text.length : nextNewline`
    // TRUE branch — i.e. a real newline found after the match, so the quote
    // must stop there rather than running to `text.length`.
    const text = 'first line has new worktree in it\nsecond line must never be quoted'
    const prompts = [
      mp({ text, sessionId: session('newline-bounded'), timestamp: '2026-01-01T00:00:00.000Z' }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)
    expect(result.refs.length).toBeGreaterThan(0)
    const [ref] = result.refs
    expect(ref).toBeDefined()
    expect(ref!.quote).not.toContain('second line')
    expect(text.includes(ref!.quote)).toBe(true)
  })

  it('quote construction: a clipped window already at/above the 200-char cap takes the no-deficit path', () => {
    // Covers `buildQuote`'s `if (deficit > 0)` FALSE branch: a matchable
    // span/line long enough on both sides of the match that the initial
    // +/-100-char window is not further widened.
    const filler = 'x'.repeat(150)
    const text = `${filler} new worktree ${filler}`
    const prompts = [
      mp({ text, sessionId: session('no-deficit'), timestamp: '2026-01-01T00:00:00.000Z' }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)
    expect(result.refs.length).toBeGreaterThan(0)
    const [ref] = result.refs
    expect(ref).toBeDefined()
    expect(ref!.quote.length).toBe(200)
    expect(text.includes(ref!.quote)).toBe(true)
  })

  it('QUOTE IS A CONTEXT WINDOW: a bare-term match yields a quote materially longer than the phrase, and the quote is verbatim in prompt.text', () => {
    // NAMED MUTANT: quote = the matched phrase itself ("worktree", 8 chars).
    const barePattern = pattern('bare-worktree', ['worktree'])
    const text =
      'I was thinking about how to organize this change and decided a worktree would keep it isolated from main, which seems cleaner overall.'
    const prompts = [
      mp({ text, sessionId: session('bare'), timestamp: '2026-01-01T00:00:00.000Z' }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, barePattern)

    expect(result.refs.length).toBeGreaterThan(0)
    const [ref] = result.refs
    expect(ref).toBeDefined()
    expect(ref!.quote.length).toBeGreaterThan('worktree'.length + 20)
    expect(text.includes(ref!.quote)).toBe(true)
  })

  it('QUOTE NEVER CROSSES A MATCHABLE-SPAN BOUNDARY: a match adjacent to a quarantined block stops at the boundary', () => {
    // NAMED MUTANT: quote built from the whole line/text.slice ignoring the
    // matchable span, which would pull in text on the excluded side.
    const excludedPrefix = 'ASSISTANT SAID THIS AND IT MUST NEVER BE QUOTED AS THE USER OWN WORDS '
    const text = `${excludedPrefix}new worktree please, thanks`
    // matchable span excludes everything before "new worktree" — simulating
    // a quarantine boundary sitting immediately before the match.
    const matchStart = excludedPrefix.length
    const prompts = [
      mp({
        text,
        sessionId: session('boundary'),
        matchable: [{ start: matchStart, end: text.length }],
      }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)

    expect(result.refs.length).toBeGreaterThan(0)
    const [ref] = result.refs
    expect(ref).toBeDefined()
    expect(ref!.quote.includes('ASSISTANT SAID')).toBe(false)
    expect(text.includes(ref!.quote)).toBe(true)
  })

  it('daySpan stays 0 and refs stay empty when nothing restates', () => {
    // Covers the `restatedSessionFacts.length > 0` FALSE branch: no prompt
    // anywhere matches the pattern.
    const prompts = [
      mp({
        text: 'unrelated one',
        sessionId: session('n1'),
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({
        text: 'unrelated two',
        sessionId: session('n1'),
        timestamp: '2026-01-01T01:00:00.000Z',
      }),
      mp({
        text: 'unrelated three',
        sessionId: session('n1'),
        timestamp: '2026-01-01T02:00:00.000Z',
      }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)
    expect(result.restatedSessions).toBe(0)
    expect(result.daySpan).toBe(0)
    expect(result.projects).toBe(0)
    expect(result.refs).toEqual([])
  })

  it('earliest/latest reduction picks the true min and max across more than two restated sessions (both branches of the reduce comparisons)', () => {
    // Covers the `ts < min ? ts : min` / `ts > max ? ts : max` cond-exprs'
    // "keep the accumulator" branch: three restated sessions whose
    // first/last timestamps are NOT in sorted order, so the reduction must
    // actually compare rather than just take the first or last element.
    const s1 = [
      mp({
        text: 'new worktree mid',
        sessionId: session('mid'),
        timestamp: '2026-01-15T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('mid'), timestamp: '2026-01-15T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('mid'), timestamp: '2026-01-15T02:00:00.000Z' }),
    ]
    const s2 = [
      mp({
        text: 'new worktree earliest',
        sessionId: session('earliest'),
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('earliest'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('earliest'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const s3 = [
      mp({
        text: 'new worktree latest',
        sessionId: session('latest'),
        timestamp: '2026-01-20T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('latest'), timestamp: '2026-01-20T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('latest'), timestamp: '2026-01-20T02:00:00.000Z' }),
    ]
    // Deliberately fed mid, earliest, latest — NOT already sorted — so the
    // reduction must genuinely compare every element against the running
    // accumulator on both sides.
    const allPrompts = [...s1, ...s2, ...s3]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)
    expect(result.daySpan).toBe(20) // Jan 1 -> Jan 20 inclusive
  })

  it('a single prompt with two matches sorts its own candidate refs without needing the uuid tiebreak (same-uuid comparison)', () => {
    // Covers `compareByTimestampThenUuid`'s `a.promptUuid === b.promptUuid`
    // TRUE branch: one prompt matches the pattern twice (same uuid, same
    // timestamp, two spans), so its two candidate EvidenceRefs compare
    // equal-timestamp AND equal-uuid against each other during sort.
    const multiMatchPattern = pattern('two-phrases', ['new worktree', 'worktree off main'])
    const prompts = [
      mp({
        text: 'please use a new worktree, ideally a worktree off main for this',
        sessionId: session('multi'),
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('multi'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('multi'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, multiMatchPattern)
    expect(result.refs.length).toBeGreaterThan(0)
  })

  it('DEFECT 2 REGRESSION: ref[0] comes from the DOMINANT project, not from an earlier marginal match in a rare project', () => {
    // Shaped like the real corpus case: a bare "worktree" match that is
    // chronologically EARLIEST and sits in a RARE project (one restated
    // session) would, under pure earliest-overall-per-project ordering, win
    // slot 0 purely because it happens to be first in time and the only ref
    // from its project. The dominant project here (PROJECT_1) has many more
    // DISTINCT restated sessions — it is where the user was actually doing
    // this kind of work — so it must win slot 0 instead, even though every
    // one of its matches is chronologically LATER than the rare-project one.
    const barePattern = pattern('bare-worktree', ['worktree'])

    // Rare project: ONE restated session, with the EARLIEST timestamp in the
    // whole population, but an incidental/marginal use of the term.
    const rareProjectIncidental = mp({
      text: "let's rotate the password. should you also save it in the main repo, not just this worktree?",
      sessionId: session('rare-incidental'),
      projectDir: PROJECT_5,
      timestamp: '2026-01-01T00:00:00.000Z',
    })

    // Dominant project: FIVE distinct restated sessions, all with LATER
    // timestamps than the rare-project match, all textbook restatements.
    const dominantProjectSessions = Array.from({ length: 5 }, (_, i) =>
      mp({
        text: `create a new worktree and let's work on the spike, entry ${String(i)}`,
        sessionId: session(`dominant-${String(i)}`),
        projectDir: PROJECT_1,
        timestamp: `2026-01-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
      }),
    )

    const allPrompts = [rareProjectIncidental, ...dominantProjectSessions]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, barePattern)

    expect(result.refs.length).toBeGreaterThan(0)
    expect(result.refs[0]?.projectDir).toBe(PROJECT_1)
    expect(result.refs[0]?.sessionId).not.toBe(session('rare-incidental'))

    // The rare-project incidental match is still represented somewhere
    // (project-first still supports "across N projects"), just not first.
    const rareRefIndex = result.refs.findIndex((r) => r.sessionId === session('rare-incidental'))
    expect(rareRefIndex).toBeGreaterThan(0)

    // THE COUNT DOES NOT MOVE: reordering refs must not change any number.
    expect(result.restatedSessions).toBe(6) // rare-incidental + 5 dominant
    expect(result.projects).toBe(2)
  })

  it('MORE THAN 5 DISTINCT PROJECTS: the project-first pass itself is capped at MAX_EVIDENCE_REFS', () => {
    // Covers `selectEvidenceRefs`'s project-first loop `break` (the "already
    // at cap" branch is reached WITHIN the per-project pass itself, before
    // the fallback pass ever runs): 6 distinct projects, each restated in
    // exactly one session, so the project-first pass alone produces 6
    // candidates and must stop at 5.
    const projects = [
      PROJECT_1,
      PROJECT_2,
      PROJECT_3,
      PROJECT_4,
      PROJECT_5,
      asProjectDir('-Users-tlj-local-sixth'),
    ]
    const allPrompts = projects.flatMap((proj, i) => [
      mp({
        text: `new worktree in project ${String(i)}`,
        sessionId: session(`proj-${String(i)}`),
        projectDir: proj,
        timestamp: `2026-01-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
      }),
      mp({ text: 'ok', sessionId: session(`proj-${String(i)}`), projectDir: proj }),
      mp({ text: 'thanks', sessionId: session(`proj-${String(i)}`), projectDir: proj }),
    ])
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)
    expect(result.projects).toBe(6)
    expect(result.refs.length).toBe(5)
    const distinctRefProjects = new Set(result.refs.map((r) => r.projectDir))
    expect(distinctRefProjects.size).toBe(5)
  })

  it('deterministic tie-break: equal timestamps break ties by promptUuid ascending', () => {
    const sameTimestamp = '2026-01-01T00:00:00.000Z'
    const promptB = mp({
      text: 'new worktree from prompt b',
      sessionId: session('tie-b'),
      projectDir: PROJECT_2,
      timestamp: sameTimestamp,
      uuid: asRecordUuid('zzz-last'),
    })
    const promptA = mp({
      text: 'new worktree from prompt a',
      sessionId: session('tie-a'),
      projectDir: PROJECT_2,
      timestamp: sameTimestamp,
      uuid: asRecordUuid('aaa-first'),
    })
    // Feed in an order that would expose an unstable/non-deterministic sort.
    const prompts = [promptB, promptA]
    const sessions = toSessionFacts(prompts)
    const result1 = countRestatement(prompts, sessions, worktreePattern)
    const result2 = countRestatement(
      [...prompts].reverse(),
      toSessionFacts([...prompts].reverse()),
      worktreePattern,
    )

    expect(result1.refs.map((r) => r.promptUuid)).toEqual(result2.refs.map((r) => r.promptUuid))
    expect(result1.refs[0]?.promptUuid).toBe(asRecordUuid('aaa-first'))
  })
})

describe('toClaim', () => {
  it('returns null when backed by only 2 distinct prompts', () => {
    // NAMED MUTANT: fabricating a claim from < 3 distinct prompts instead of
    // propagating toEvidence's null.
    const prompts = [
      mp({
        text: 'new worktree please',
        sessionId: session('only'),
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({
        text: 'ok continuing',
        sessionId: session('only'),
        timestamp: '2026-01-01T01:00:00.000Z',
      }),
      mp({
        text: 'thanks that works',
        sessionId: session('only'),
        timestamp: '2026-01-01T02:00:00.000Z',
      }),
    ]
    const sessions = toSessionFacts(prompts)
    const result = countRestatement(prompts, sessions, worktreePattern)

    // Sanity: this fixture only ever produces refs from ONE distinct prompt
    // (the single matching prompt), so toEvidence must reject it.
    const distinctPromptUuids = new Set(result.refs.map((r) => r.promptUuid))
    expect(distinctPromptUuids.size).toBeLessThan(3)

    expect(toClaim(result, worktreePattern)).toBeNull()
  })

  it('returns null when restatedSessions is zero', () => {
    const noMatch: RestatementCount = {
      slug: 'worktree',
      restatedSessions: 0,
      totalSessions: 10,
      substantiveCounterSessions: 5,
      projects: 0,
      daySpan: 0,
      refs: [],
    }
    expect(toClaim(noMatch, worktreePattern)).toBeNull()
  })

  it('every emitted Claim passes validateClaim with zero problems', () => {
    const s1 = [
      mp({
        text: 'new worktree for this one',
        sessionId: session('v1'),
        projectDir: PROJECT_1,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('v1'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('v1'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const s2 = [
      mp({
        text: 'new worktree again please',
        sessionId: session('v2'),
        projectDir: PROJECT_2,
        timestamp: '2026-01-05T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('v2'), timestamp: '2026-01-05T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('v2'), timestamp: '2026-01-05T02:00:00.000Z' }),
    ]
    const s3 = [
      mp({
        text: 'and a new worktree here too',
        sessionId: session('v3'),
        projectDir: PROJECT_3,
        timestamp: '2026-01-08T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('v3'), timestamp: '2026-01-08T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('v3'), timestamp: '2026-01-08T02:00:00.000Z' }),
    ]
    const allPrompts = [...s1, ...s2, ...s3]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)

    const claim = toClaim(result, worktreePattern)
    expect(claim).not.toBeNull()
    const problems = validateClaim(claim!)
    expect(problems).toEqual([])
  })

  it('statement asserts observed restatement using restatementLabel, count, and denominator', () => {
    const s1 = [
      mp({ text: 'new worktree', sessionId: session('s1'), timestamp: '2026-01-01T00:00:00.000Z' }),
      mp({ text: 'ok', sessionId: session('s1'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('s1'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const s2 = [
      mp({
        text: 'new worktree again',
        sessionId: session('s2'),
        projectDir: PROJECT_2,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('s2'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('s2'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const s3 = [
      mp({
        text: 'new worktree once more',
        sessionId: session('s3'),
        projectDir: PROJECT_3,
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      mp({ text: 'ok', sessionId: session('s3'), timestamp: '2026-01-01T01:00:00.000Z' }),
      mp({ text: 'thanks', sessionId: session('s3'), timestamp: '2026-01-01T02:00:00.000Z' }),
    ]
    const allPrompts = [...s1, ...s2, ...s3]
    const sessions = toSessionFacts(allPrompts)
    const result = countRestatement(allPrompts, sessions, worktreePattern)
    const claim = toClaim(result, worktreePattern)
    expect(claim).not.toBeNull()
    expect(claim!.statement).toContain(worktreePattern.restatementLabel)
    expect(claim!.statement).toContain(String(result.restatedSessions))
    expect(claim!.statement).toContain(String(result.totalSessions))
    expect(claim!.category).toBe('standing-preference')
    expect(claim!.id).toBe(worktreePattern.slug)
    expect(claim!.falsifiedBy).toBe(worktreePattern.falsifiedBy)
    expect(claim!.quantity.unit).toBe('sessions')
  })

  it('FIRST-HOP PINNING: every Claim field reads its RestatementCount counterpart exactly, including span.sessions vs totalSessions', () => {
    // DEFECT 1 regression test. `toBaselineMetric`'s property test only pins
    // the SECOND hop (Claim -> BaselineMetric); this pins the FIRST hop
    // (RestatementCount -> Claim), which was previously entirely unpinned —
    // mutating `span.sessions: count.restatedSessions` to
    // `span.sessions: count.totalSessions` at the toClaim call site passed
    // every existing test, because no test asserted `claim.span.sessions`
    // against anything other than itself.
    //
    // Fixture deliberately makes restatedSessions, totalSessions,
    // substantiveCounterSessions, daySpan, and projects ALL DIFFERENT
    // numbers, so swapping any one of them for another in toClaim's return
    // object is independently detectable:
    //   - 6 total sessions (s1..s6)
    //   - 2 restate the pattern (s1, s2), BOTH in the same project ->
    //     restatedSessions = 2, projects = 1 (kept distinct from every other
    //     number below on purpose)
    //   - s3, s4 are substantive and do NOT restate -> substantiveCounterSessions = 2
    //   - s5, s6 are non-substantive and do NOT restate -> excluded from substantiveCounterSessions
    //   - s1 restates on day 1, s2 on day 7 -> daySpan = 7
    // Final distinct set: {totalSessions: 6, restatedSessions: 2,
    // substantiveCounterSessions: 2, projects: 1, daySpan: 7} -- wait,
    // restatedSessions and substantiveCounterSessions would collide at 2, so
    // substantiveCounterSessions is bumped to 3 non-restating substantive
    // sessions (s3, s4, s5) instead, with s6, s7 non-substantive.
    const s1 = [
      mp({
        text: 'new worktree day one',
        sessionId: session('p-s1'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-01T00:00:00.000Z',
      }),
      mp({
        text: 'and another new worktree right after',
        sessionId: session('p-s1'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-01T01:00:00.000Z',
      }),
      mp({
        text: 'thanks',
        sessionId: session('p-s1'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-01T02:00:00.000Z',
      }),
    ]
    const s2 = [
      mp({
        text: 'new worktree day seven',
        sessionId: session('p-s2'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-07T00:00:00.000Z',
      }),
      mp({
        text: 'ok',
        sessionId: session('p-s2'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-07T01:00:00.000Z',
      }),
      mp({
        text: 'thanks',
        sessionId: session('p-s2'),
        projectDir: PROJECT_1,
        timestamp: '2026-02-07T02:00:00.000Z',
      }),
    ]
    const s3 = [
      mp({
        text: 'unrelated substantive session a',
        sessionId: session('p-s3'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok', sessionId: session('p-s3'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('p-s3'), projectDir: PROJECT_1 }),
    ]
    const s4 = [
      mp({
        text: 'unrelated substantive session b',
        sessionId: session('p-s4'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok', sessionId: session('p-s4'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('p-s4'), projectDir: PROJECT_1 }),
    ]
    const s5 = [
      mp({
        text: 'unrelated substantive session c',
        sessionId: session('p-s5'),
        projectDir: PROJECT_1,
      }),
      mp({ text: 'ok', sessionId: session('p-s5'), projectDir: PROJECT_1 }),
      mp({ text: 'thanks', sessionId: session('p-s5'), projectDir: PROJECT_1 }),
    ]
    const s6 = [
      mp({ text: 'unrelated short session a', sessionId: session('p-s6'), projectDir: PROJECT_1 }),
      mp({ text: 'ok', sessionId: session('p-s6'), projectDir: PROJECT_1 }),
    ]

    const allPrompts = [...s1, ...s2, ...s3, ...s4, ...s5, ...s6]
    const sessions = toSessionFacts(allPrompts)
    expect(sessions).toHaveLength(6)
    const result = countRestatement(allPrompts, sessions, worktreePattern)

    // Sanity-check the fixture actually produces 5 pairwise-distinct numbers
    // before trusting the pinning assertions below.
    expect(result.totalSessions).toBe(6)
    expect(result.restatedSessions).toBe(2)
    expect(result.substantiveCounterSessions).toBe(3)
    expect(result.projects).toBe(1)
    expect(result.daySpan).toBe(7)
    const distinctValues = new Set([
      result.totalSessions,
      result.restatedSessions,
      result.substantiveCounterSessions,
      result.projects,
      result.daySpan,
    ])
    expect(distinctValues.size).toBe(5)

    const claim = toClaim(result, worktreePattern)
    expect(claim).not.toBeNull()

    // THE PINNING ASSERTIONS (defect 1's fix): every Claim field that
    // originates from a RestatementCount field must equal THAT field, not
    // some other field of the same RestatementCount.
    expect(claim!.span.sessions).toBe(result.restatedSessions)
    expect(claim!.span.sessions).toBe(claim!.quantity.count) // the invariant the statement string implicitly asserts
    expect(claim!.quantity.count).toBe(result.restatedSessions)
    expect(claim!.quantity.denominator).toBe(result.totalSessions)
    expect(claim!.span.days).toBe(result.daySpan)
    expect(claim!.span.projects).toBe(result.projects)
    expect(claim!.counterCount).toBe(result.substantiveCounterSessions)
  })
})

describe('toBaselineMetric', () => {
  it('reads every field from the Claim, matching a hand-built example', () => {
    const evidence: readonly [EvidenceRef, EvidenceRef, EvidenceRef] = [
      {
        sessionId: session('a'),
        promptUuid: asRecordUuid('u1'),
        quote: 'quote one',
        timestamp: '2026-01-01T00:00:00.000Z',
        projectDir: PROJECT_1,
      },
      {
        sessionId: session('b'),
        promptUuid: asRecordUuid('u2'),
        quote: 'quote two',
        timestamp: '2026-01-02T00:00:00.000Z',
        projectDir: PROJECT_1,
      },
      {
        sessionId: session('c'),
        promptUuid: asRecordUuid('u3'),
        quote: 'quote three',
        timestamp: '2026-01-03T00:00:00.000Z',
        projectDir: PROJECT_2,
      },
    ]
    const claim: Claim = {
      id: 'worktree',
      category: 'standing-preference',
      statement: 'Restated ... in 3 of 10 sessions, spanning 3 days across 2 projects.',
      quantity: { count: 3, denominator: 10, unit: 'sessions' },
      span: { sessions: 3, days: 3, projects: 2 },
      evidence,
      counterCount: 4,
      falsifiedBy: 'contradiction',
    }
    const metric = toBaselineMetric(claim)
    expect(metric.preferenceSlug).toBe(claim.id)
    expect(metric.restatementCount).toBe(claim.quantity.count)
    expect(metric.sessionCount).toBe(claim.span.sessions)
    expect(metric.daySpan).toBe(claim.span.days)
    expect(metric.projectCount).toBe(claim.span.projects)
    expect(metric.evidence).toBe(claim.evidence)
  })

  it('PROPERTY: for an arbitrary generated Claim, every BaselineMetric field equals its Claim counterpart', () => {
    // NAMED MUTANT: any independent derivation (e.g. `sessionCount:
    // claim.quantity.count` instead of `claim.span.sessions`, or a
    // recomputed value instead of a read).
    const evidenceRefArb = fc.record({
      sessionId: fc.string({ minLength: 1 }).map((s) => asSessionId(s)),
      promptUuid: fc.string({ minLength: 1 }).map((s) => asRecordUuid(s)),
      quote: fc.string({ minLength: 1 }),
      timestamp: fc.constant('2026-01-01T00:00:00.000Z'),
      projectDir: fc.string({ minLength: 1 }).map((s) => asProjectDir(s)),
    })
    const claimArb = fc
      .record({
        id: fc.string({ minLength: 1 }),
        statement: fc.string({ minLength: 1 }),
        count: fc.nat({ max: 1000 }),
        denominator: fc.integer({ min: 1, max: 1000 }),
        sessions: fc.integer({ min: 1, max: 1000 }),
        days: fc.nat({ max: 1000 }),
        projects: fc.integer({ min: 1, max: 1000 }),
        counterCount: fc.nat({ max: 1000 }),
        falsifiedBy: fc.string({ minLength: 1 }),
        e1: evidenceRefArb,
        e2: evidenceRefArb,
        e3: evidenceRefArb,
      })
      .map((r): Claim => ({
        id: r.id,
        category: 'standing-preference',
        statement: r.statement,
        quantity: { count: r.count, denominator: r.denominator, unit: 'sessions' },
        span: { sessions: r.sessions, days: r.days, projects: r.projects },
        evidence: [r.e1, r.e2, r.e3],
        counterCount: r.counterCount,
        falsifiedBy: r.falsifiedBy,
      }))

    fc.assert(
      fc.property(claimArb, (claim) => {
        const metric = toBaselineMetric(claim)
        expect(metric.preferenceSlug).toBe(claim.id)
        expect(metric.restatementCount).toBe(claim.quantity.count)
        expect(metric.sessionCount).toBe(claim.span.sessions)
        expect(metric.daySpan).toBe(claim.span.days)
        expect(metric.projectCount).toBe(claim.span.projects)
        expect(metric.evidence).toBe(claim.evidence)
      }),
    )
  })
})
