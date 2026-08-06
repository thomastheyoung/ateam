import { describe, expect, it } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  FatalError,
  HUMAN_PROMPT_SOURCES,
  type Prompt,
  type PromptSource,
} from '../../src/domain/index.ts'
import { humanPromptText } from '../../src/corpus/text.ts'
import {
  allocateStrata,
  buildAnswersStub,
  drawSpotcheck,
  parseAnswers,
  rejectionReason,
  REJECTION_REASONS,
  serializeAnswers,
  serializeSpotcheck,
  type RejectionFields,
  type SpotcheckArtifact,
} from '../../src/label/spotcheck.ts'

/**
 * `rejectionReason`/`drawSpotcheck` are ateam-59k.1's answer to criterion 2's
 * rejected-side draw. Every assertion below names the mutation it kills — see
 * `bd show ateam-59k.1`'s settled-design comment and `bd memories
 * checks-that-cannot-fail-phase-3-2` / `mutating-the-subject-is-not-enough`
 * for the discipline this file follows.
 */

const ALL_SOURCES: readonly PromptSource[] = [
  'typed',
  'queued',
  'suggestion_accepted',
  'sdk',
  'system',
  'unknown',
]
const ALL_ORIGIN_KINDS: readonly (string | null)[] = ['human', 'task-notification', null]

function prompt(sessionId: string, uuid: string, overrides: Partial<Prompt> = {}): Prompt {
  return {
    uuid: asRecordUuid(uuid),
    sessionId: asSessionId(sessionId),
    projectDir: asProjectDir('-Users-tlj-local-ateam'),
    text: `prompt text for ${uuid}`,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitBranch: null,
    cwd: null,
    ...overrides,
  }
}

describe('rejectionReason — cross-checked against humanPromptText over every cell', () => {
  // For every {6 sources} x {'human','task-notification',null} x {'', 'real text'}
  // combination, humanPromptText(fields) === null must hold whenever the
  // record is rejected (is_human = 0), and rejectionReason must return the
  // matching reason with no throw. This is the totality property the module's
  // doc comment claims; here it is checked, not merely asserted in prose.
  for (const source of ALL_SOURCES) {
    for (const originKind of ALL_ORIGIN_KINDS) {
      for (const text of ['', 'real text']) {
        const fields: RejectionFields = { originKind, source, text }
        const isRejected =
          humanPromptText({
            originKind: originKind ?? undefined,
            promptSource: source,
            content: text,
          }) === null

        it(`source=${source} originKind=${String(originKind)} text=${JSON.stringify(text)} -> ${isRejected ? 'rejected' : 'accepted'}`, () => {
          if (!isRejected) {
            // Accepted cell: rejectionReason's domain is rejections only, and
            // calling it with isHuman === true must throw (covered by its own
            // describe block below) — nothing to assert about R1-R4 here.
            return
          }
          expect(() => rejectionReason(fields, false)).not.toThrow()
          const reason = rejectionReason(fields, false)
          expect(REJECTION_REASONS).toContain(reason)
        })
      }
    }
  }

  it('R1 fires at originKind === null (one inhabitant of "not human")', () => {
    // Kills a mutant that narrows the R1 check to `originKind !== 'human' &&
    // originKind !== null` (i.e. accidentally excludes null) — this input
    // would then fall through to R2/R3/R4 reads of `source`, which is
    // 'typed' here and would misclassify or throw.
    const fields: RejectionFields = { originKind: null, source: 'typed', text: 'x' }
    expect(rejectionReason(fields, false)).toBe('R1')
  })

  it('R1 fires at a non-null, non-human originKind (the OTHER inhabitant)', () => {
    // Kills a mutant that narrows the R1 check to `originKind === null` alone
    // (bd memories nullable-field-mutation-blindspot) — a test using only the
    // null inhabitant above cannot distinguish that mutant from the correct
    // `!== 'human'` check, because both agree on originKind: null.
    const fields: RejectionFields = { originKind: 'task-notification', source: 'system', text: 'x' }
    expect(rejectionReason(fields, false)).toBe('R1')
  })

  it('R2 fires for originKind human + source system', () => {
    const fields: RejectionFields = { originKind: 'human', source: 'system', text: 'x' }
    expect(rejectionReason(fields, false)).toBe('R2')
  })

  it('R2 fires for originKind human + source unknown', () => {
    const fields: RejectionFields = { originKind: 'human', source: 'unknown', text: 'x' }
    expect(rejectionReason(fields, false)).toBe('R2')
  })

  it('R3 fires for the discriminating cell: originKind human + source sdk', () => {
    // spec:352 / text.ts:116-119: three real corpus records in exactly this
    // cell. Kills an OR-instead-of-AND implementation and a merged-R2/R3
    // implementation alike.
    const fields: RejectionFields = { originKind: 'human', source: 'sdk', text: 'x' }
    expect(rejectionReason(fields, false)).toBe('R3')
  })

  it('R4 fires for originKind human + a HUMAN_PROMPT_SOURCES member + empty text', () => {
    for (const source of HUMAN_PROMPT_SOURCES) {
      const fields: RejectionFields = { originKind: 'human', source, text: '   ' } // whitespace-only -> extractText null
      expect(rejectionReason(fields, false)).toBe('R4')
    }
  })

  it('R4 fires for exactly-empty text, not only whitespace-collapsed-to-empty', () => {
    // The test above uses '   ', which reaches R4 via extractText's TRIM. This
    // one uses '', which is already empty before trimming — a different
    // inhabitant of "no extractable text", and the one the store actually
    // writes (`normalize.ts` stores `extractText(content) ?? ''`).
    //
    // This test was previously titled "empty ARRAY content (no text block)",
    // which it does not exercise: `RejectionFields.text` is typed `string`, so
    // no array can reach it, and extractText's array branch is covered by its
    // own suite. A title naming a code path the body cannot reach is worse
    // than no test — a reader counting coverage credits the array branch to a
    // test that never touches it.
    const fields: RejectionFields = { originKind: 'human', source: 'typed', text: '' }
    expect(rejectionReason(fields, false)).toBe('R4')
  })
})

describe('rejectionReason — the invariant throw', () => {
  it('throws when isHuman === true', () => {
    // Fields chosen so that IF the isHuman guard were bypassed, the
    // function would return 'R1' cleanly rather than hit the OTHER
    // invariant throw (originKind human + human source + non-empty text) —
    // otherwise a deleted `if (isHuman)` guard would still make this test
    // pass, for the wrong reason, via that second throw site instead.
    const fields: RejectionFields = { originKind: 'not-human', source: 'typed', text: 'x' }
    let threw = false
    try {
      rejectionReason(fields, true)
    } catch (error) {
      threw = true
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).message).toContain('explains rejections only')
    }
    expect(threw).toBe(true)
  })

  it('throws invariant-violation when isHuman === false but the store and humanPromptText disagree', () => {
    // originKind human + a human source + non-empty text: humanPromptText
    // would return non-null, so is_human = 0 is a store/filter disagreement.
    const fields: RejectionFields = {
      originKind: 'human',
      source: 'typed',
      text: 'real human text',
    }
    try {
      rejectionReason(fields, false)
      expect.unreachable('expected a throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).code).toBe('invariant-violation')
    }
  })
})

describe('allocateStrata', () => {
  it('sizes (10000, 20, 3, 5) at n=50: equal-ish base with remainder to the largest, R3 gets ALL 3, total is exactly 50', () => {
    // KILLS reverting to proportional allocation, which at these sizes gives
    // ~48 R1 and ~0 for R2/R3/R4 — the exact defect ateam-59k.1's settled
    // design calls out (spec's R3 near-miss cell would go unsampled).
    const allocation = allocateStrata(50, [10000, 20, 3, 5])
    expect(allocation[2]).toBe(3) // R3: bucket has only 3, so it MUST get all 3
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(50)
    // Every non-empty bucket gets at least the floor share (base = 12 before
    // water-fill), so R1 must be far below a proportional ~48.
    expect(allocation[0]).toBeLessThan(30)
  })

  it('degrades gracefully when a stratum is empty: 3-way split, no divide-by-zero', () => {
    const allocation = allocateStrata(30, [100, 0, 10, 10])
    expect(allocation[1]).toBe(0)
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(30)
  })

  it('returns a total below n only when every bucket combined cannot supply n', () => {
    const allocation = allocateStrata(50, [2, 3, 1, 1])
    expect(allocation).toEqual([2, 3, 1, 1])
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(7)
  })

  it('the remainder goes to the LARGEST bucket when no water-fill clamping is needed', () => {
    // Isolates the remainder tie-break direction from water-fill's
    // downstream re-normalization: at (10000, 20, 3, 5)/n=50, R3/R4 get
    // clamped regardless of which bucket the remainder initially lands on,
    // so the two tie-break directions are UNOBSERVABLE at those sizes (both
    // converge to the same final allocation via water-fill). Here every
    // bucket has ample room for base+1, so the remainder's destination is
    // directly visible in the result: base=3, remainder=1, and it must go to
    // index 0 (size 100, the largest) — not index 2 (size 25, the smallest).
    expect(allocateStrata(10, [100, 50, 25])).toEqual([4, 3, 3])
  })

  it('n=0 returns an all-zero allocation without throwing', () => {
    expect(allocateStrata(0, [5, 5, 5, 5])).toEqual([0, 0, 0, 0])
  })

  it('all-empty buckets return an all-zero allocation', () => {
    expect(allocateStrata(10, [0, 0, 0, 0])).toEqual([0, 0, 0, 0])
  })

  it('water-fill needs a SECOND pass when the leftover-grant step overshoots a bucket size', () => {
    // The leftover-grant branch (after the per-bucket Math.min(room, ...)
    // pass) hands any remaining shortfall to the single largest-capacity
    // bucket WITHOUT capping it against that bucket's own size — so at these
    // sizes the first redistribution round overshoots bucket 3's true size,
    // and only the outer pass loop's second iteration reclaims the excess.
    // Regardless of internal mechanics, every bucket's final allocation must
    // never exceed its own size, and the total must still reach n.
    const allocation = allocateStrata(41, [1, 1, 1, 1000])
    expect(allocation).toEqual([1, 1, 1, 38])
    allocation.forEach((count, index) => {
      const size = [1, 1, 1, 1000][index] ?? 0
      expect(count).toBeLessThanOrEqual(size)
    })
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(41)
  })

  it('water-fill with THREE overallocated buckets and one large bucket still lands exactly on n', () => {
    const allocation = allocateStrata(40, [1, 1, 3, 1000])
    expect(allocation).toEqual([1, 1, 3, 35])
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(40)
  })

  it('the grant loop stops early once remaining hits zero, leaving a later capacity bucket untouched by that pass', () => {
    // 5 buckets, base share 5 each (n=25, all non-empty): bucket 0 (size 2) is
    // overallocated by exactly 3, and buckets 1-4 all have equal, ample room.
    // ceil(3/4)=1 per recipient, so buckets 1-3 each get +1 and the loop's
    // `if (remaining <= 0) break` fires before reaching bucket 4 at all —
    // this is the one input shape where that early exit actually triggers,
    // rather than the for-of simply running out of entries on its own.
    const allocation = allocateStrata(25, [2, 1000, 1000, 1000, 1000])
    expect(allocation).toEqual([2, 6, 6, 6, 5])
    expect(allocation.reduce((a, b) => a + b, 0)).toBe(25)
  })
})

describe('drawSpotcheck — short population warns via caller (see app-spotcheck.test.ts) and never divides by n', () => {
  function acceptedPopulation(n: number): Prompt[] {
    return Array.from({ length: n }, (_, i) =>
      prompt(`s-acc-${String(i % 4)}`, `acc-${String(i).padStart(4, '0')}`, { isHuman: true }),
    )
  }

  /** Builds a rejected population with a KNOWN, controllable per-reason count. */
  function rejectedPopulation(counts: {
    r1: number
    r2: number
    r3: number
    r4: number
  }): Prompt[] {
    const out: Prompt[] = []
    for (let i = 0; i < counts.r1; i += 1) {
      out.push(
        prompt(`s-r1`, `r1-${String(i).padStart(4, '0')}`, {
          isHuman: false,
          originKind: null,
          source: 'typed',
          text: 'tool result text',
        }),
      )
    }
    for (let i = 0; i < counts.r2; i += 1) {
      out.push(
        prompt(`s-r2`, `r2-${String(i).padStart(4, '0')}`, {
          isHuman: false,
          originKind: 'human',
          source: 'system',
          text: 'x',
        }),
      )
    }
    for (let i = 0; i < counts.r3; i += 1) {
      out.push(
        prompt(`s-r3`, `r3-${String(i).padStart(4, '0')}`, {
          isHuman: false,
          originKind: 'human',
          source: 'sdk',
          text: 'x',
        }),
      )
    }
    for (let i = 0; i < counts.r4; i += 1) {
      out.push(
        prompt(`s-r4`, `r4-${String(i).padStart(4, '0')}`, {
          isHuman: false,
          originKind: 'human',
          source: 'typed',
          text: '   ',
        }),
      )
    }
    return out
  }

  it('draws exactly nPerSide from each side when both populations are large enough', () => {
    const accepted = acceptedPopulation(40)
    const rejected = rejectedPopulation({ r1: 10000, r2: 20, r3: 3, r4: 5 })
    const result = drawSpotcheck(accepted, rejected, 20, 42)
    expect(result.acceptedDrawn).toBe(20)
    expect(result.rejectedDrawn).toBe(20)
    expect(result.artifact.items).toHaveLength(40)
  })

  it('R3 contributes ALL of its (small) population at n-per-side=25, water-fill reaching exactly 25 rejected', () => {
    const accepted = acceptedPopulation(30)
    const rejected = rejectedPopulation({ r1: 10000, r2: 20, r3: 3, r4: 5 })
    const result = drawSpotcheck(accepted, rejected, 25, 42)
    expect(result.rejectedDrawn).toBe(25)

    const r3Uuids = new Set(rejected.filter((p) => p.uuid.startsWith('r3-')).map((p) => p.uuid))
    const drawnR3 = result.artifact.items.filter((item) => r3Uuids.has(item.promptUuid))
    expect(drawnR3).toHaveLength(3)
  })

  it('a short population on BOTH sides draws all available, without throwing', () => {
    const accepted = acceptedPopulation(3)
    const rejected = rejectedPopulation({ r1: 2, r2: 0, r3: 0, r4: 0 })
    const result = drawSpotcheck(accepted, rejected, 50, 1)
    expect(result.acceptedDrawn).toBe(3)
    expect(result.rejectedDrawn).toBe(2)
    expect(result.artifact.items).toHaveLength(5)
  })
})

describe('drawSpotcheck — artifact leaks no verdict', () => {
  function acceptedPopulation(n: number): Prompt[] {
    return Array.from({ length: n }, (_, i) =>
      prompt(`s-acc`, `acc-${String(i).padStart(4, '0')}`, { isHuman: true }),
    )
  }
  function rejectedPopulation(n: number): Prompt[] {
    return Array.from({ length: n }, (_, i) =>
      prompt(`s-rej`, `rej-${String(i).padStart(4, '0')}`, {
        isHuman: false,
        originKind: null,
        source: 'typed',
        text: 'tool result',
      }),
    )
  }

  it('every item has EXACTLY the four SampleItem keys, in order (not a substring check)', () => {
    // Any other spelling of "leaks a verdict" (an extra key, a renamed key)
    // would pass a substring/contains check but fail this — deep key equality
    // on Object.keys is what a differently-spelled leak cannot evade.
    const accepted = acceptedPopulation(6)
    const rejected = rejectedPopulation(6)
    const result = drawSpotcheck(accepted, rejected, 6, 7)

    for (const item of result.artifact.items) {
      expect(Object.keys(item)).toEqual(['promptUuid', 'position', 'text', 'promptSha256'])
    }
  })

  it('ORDER LEAK: the verdict sequence along positions is neither all-accepted-first, all-rejected-first, nor sorted', () => {
    // Recovers each position's verdict FROM THE SOURCE POPULATIONS (the way
    // score would, from the store) — a key-name check alone cannot catch a
    // shuffle that quietly stopped running, because the keys would still be
    // exactly right.
    const accepted = acceptedPopulation(6)
    const rejected = rejectedPopulation(6)
    const isHumanByUuid = new Map<string, boolean>([
      ...accepted.map((p) => [p.uuid, true] as const),
      ...rejected.map((p) => [p.uuid, false] as const),
    ])

    const result = drawSpotcheck(accepted, rejected, 6, 7)
    const verdictSequence = result.artifact.items.map((item) => isHumanByUuid.get(item.promptUuid))

    expect(verdictSequence).toHaveLength(12)
    const firstHalf = verdictSequence.slice(0, 6)
    const secondHalf = verdictSequence.slice(6)
    // "All-accepted-first" means firstHalf is all true AND secondHalf is all
    // false; "all-rejected-first" is the mirror image. Checking both halves
    // together (not just firstHalf) is what actually rules both shapes out —
    // a firstHalf-only check cannot tell "all-accepted-first" apart from a
    // coincidental firstHalf that merely happens to look uniform while
    // secondHalf is mixed.
    const allAcceptedFirst =
      firstHalf.every((v) => v === true) && secondHalf.every((v) => v === false)
    const allRejectedFirst =
      firstHalf.every((v) => v === false) && secondHalf.every((v) => v === true)
    expect(allAcceptedFirst).toBe(false)
    expect(allRejectedFirst).toBe(false)

    // Not sorted: a sorted-by-verdict sequence has at most one transition
    // (true...true, false...false or the reverse). A shuffled sequence with
    // both verdicts present should have more than one transition with
    // overwhelming probability at this seed/size; assert it directly rather
    // than accepting a coincidental single-transition shuffle as "sorted".
    let transitions = 0
    for (let i = 1; i < verdictSequence.length; i += 1) {
      if (verdictSequence[i] !== verdictSequence[i - 1]) transitions += 1
    }
    expect(transitions).toBeGreaterThan(1)
  })
})

describe('drawSpotcheck — duplicate (sessionId, uuid) keys sort as a tie without throwing', () => {
  it('two prompts sharing the same sessionId and uuid are both retained and produce a deterministic order', () => {
    // sortByKey's comparator has a genuine tie branch (ka === kb -> 0), not
    // merely a defensive `?? 0` array-bounds guard: Prompt[] carries no
    // uniqueness constraint at the type level, so two records sharing a
    // (sessionId, uuid) pair — a corpus anomaly, but not one this function
    // is positioned to rule out — must sort as equal rather than throw or
    // silently drop one.
    const dup1 = prompt('s-dup', 'u-dup', { isHuman: true, text: 'first' })
    const dup2 = prompt('s-dup', 'u-dup', { isHuman: true, text: 'second' })
    const result = drawSpotcheck([dup1, dup2], [], 2, 1)
    expect(result.artifact.items).toHaveLength(2)
    expect(result.artifact.items.map((i) => i.text).sort()).toEqual(['first', 'second'])
  })
})

describe('drawSpotcheck — byte identity (criterion 3)', () => {
  function population(prefix: string, n: number, isHuman: boolean): Prompt[] {
    return Array.from({ length: n }, (_, i) =>
      prompt(`s-${prefix}`, `${prefix}-${String(i).padStart(4, '0')}`, {
        isHuman,
        ...(isHuman ? {} : { originKind: null, source: 'typed' as const, text: 'tool result' }),
      }),
    )
  }

  it('same population + same seed twice -> identical serialized bytes', () => {
    const accepted = population('acc', 30, true)
    const rejected = population('rej', 30, false)
    const a = serializeSpotcheck(drawSpotcheck(accepted, rejected, 10, 42).artifact)
    const b = serializeSpotcheck(drawSpotcheck(accepted, rejected, 10, 42).artifact)
    expect(a).toBe(b)
    // The serialized `spec.n` must be the count ACTUALLY DRAWN, not the
    // per-side request echoed back — `--n-per-side 10` over two sides is 20
    // items, and a short population makes it fewer still. Kills
    // `n: artifact.items.length` -> any literal, which no other assertion
    // reads (`spec.n` is written only by `serializeSpotcheck`, so it is
    // unobservable on the artifact itself).
    const parsed = JSON.parse(a) as { spec: { n: number }; items: readonly unknown[] }
    expect(parsed.spec.n).toBe(parsed.items.length)
    expect(parsed.items).toHaveLength(20)
  })

  it('a PERMUTED input population produces byte-identical bytes (criterion 3 across row order)', () => {
    // WHAT THE TEST ABOVE CANNOT SEE. It passes the SAME ARRAY OBJECTS to both
    // calls, so it re-runs a pure function on identical input — which proves
    // determinism-given-identical-input, a property that is trivially true and
    // is not the one criterion 3 needs. The property that matters is
    // determinism ACROSS INPUT ORDERINGS, because `sortByKey` exists solely to
    // defend against SQLite returning the same rows in a different order
    // (`store/types.ts`'s QueryApi ordering note). Verified: with the same
    // arrays passed twice, DELETING `sortByKey` from either the rejected-side
    // draw or the accepted-side draw leaves all 72 tests green.
    //
    // Kills: `sortByKey(rejected)` -> `[...rejected]`, and
    // `sortByKey(accepted)` -> `[...accepted]`. Both are silent today and both
    // make the drawn sample depend on query-plan order.
    const accepted = population('acc', 30, true)
    const rejected = population('rej', 30, false)
    const forward = serializeSpotcheck(drawSpotcheck(accepted, rejected, 10, 42).artifact)
    const reversed = serializeSpotcheck(
      drawSpotcheck([...accepted].reverse(), [...rejected].reverse(), 10, 42).artifact,
    )
    expect(reversed).toBe(forward)
  })

  it("an EMPTY stratum does not remap another stratum's rng stream", () => {
    // THE PROPERTY LANES EXIST FOR, and nothing else tests it. `LANE`'s doc
    // comment argues lanes are fixed PER REASON rather than per non-empty
    // INDEX precisely so that which strata happen to be empty on a given
    // corpus cannot change which items another stratum draws. On the real
    // corpus k is expected to be 2, not 4 — R2 and R4 may well be empty — so
    // this is the configuration the command actually runs in, not an edge case.
    //
    // R3 draws from a lane keyed to R3. Removing every R2 record must leave
    // R3's own draw a strict SUPERSET (it gets a larger allocation once one
    // fewer stratum shares the budget) drawn from the SAME stream — never a
    // different set of uuids. Kills lane numbers assigned by non-empty index,
    // and kills `LANE.<reason>` values being permuted.
    const r2 = (i: number) =>
      prompt(`s-r2`, `r2-${String(i).padStart(3, '0')}`, {
        isHuman: false,
        originKind: 'human',
        source: 'system',
        text: 'system text',
      })
    const r3 = (i: number) =>
      prompt(`s-r3`, `r3-${String(i).padStart(3, '0')}`, {
        isHuman: false,
        originKind: 'human',
        source: 'sdk',
        text: 'sdk text',
      })

    const accepted = population('acc', 30, true)
    const r3s = Array.from({ length: 20 }, (_, i) => r3(i))
    const withR2 = drawSpotcheck(
      accepted,
      [...Array.from({ length: 20 }, (_, i) => r2(i)), ...r3s],
      8,
      42,
    )
    const withoutR2 = drawSpotcheck(accepted, r3s, 8, 42)

    const r3Of = (r: ReturnType<typeof drawSpotcheck>): string[] =>
      r.artifact.items
        .map((item) => String(item.promptUuid))
        .filter((u) => u.startsWith('r3-'))
        .sort()

    const fewer = r3Of(withR2)
    const more = r3Of(withoutR2)

    // ABSOLUTE uuids, not a superset relation. A superset assertion looks
    // convincing and proves nothing: collapsing `LANE.R3` onto another lane's
    // number gives R3 a DIFFERENT but still self-consistent stream, so its
    // draw remains a superset of itself under a larger allocation, and the
    // mutant survives. Verified — `R3: 2 -> R3: 1` and dropping `laneSeed`'s
    // `+ 1` both left a superset-based version of this test green. Pinning the
    // exact uuids is what discriminates WHICH stream R3 drew from.
    expect(fewer).toEqual(['r3-002', 'r3-010', 'r3-013', 'r3-018'])
    expect(more).toEqual([
      'r3-001',
      'r3-002',
      'r3-003',
      'r3-004',
      'r3-010',
      'r3-013',
      'r3-018',
      'r3-019',
    ])
    // The superset relation still holds and is still worth stating — it is the
    // human-legible form of "same stream, larger allocation" — but it rides on
    // top of the absolute pins above rather than standing in for them.
    for (const uuid of fewer) expect(more).toContain(uuid)
  })

  it('different seeds -> different serialized bytes', () => {
    const accepted = population('acc', 30, true)
    const rejected = population('rej', 30, false)
    const a = serializeSpotcheck(drawSpotcheck(accepted, rejected, 10, 1).artifact)
    const b = serializeSpotcheck(drawSpotcheck(accepted, rejected, 10, 2).artifact)
    expect(a).not.toBe(b)
  })
})

describe('answers stub', () => {
  function artifact(): SpotcheckArtifact {
    return {
      seed: 42,
      items: [
        { promptUuid: asRecordUuid('u1'), position: 0, text: 'a', promptSha256: 'h1' },
        { promptUuid: asRecordUuid('u2'), position: 1, text: 'b', promptSha256: 'h2' },
      ],
    }
  }

  it('builds a stub with every item human: null, in artifact (position) order', () => {
    const stub = buildAnswersStub(artifact())
    expect(stub.answers).toEqual([
      { promptUuid: 'u1', human: null },
      { promptUuid: 'u2', human: null },
    ])
  })

  it('round-trips through serializeAnswers / parseAnswers', () => {
    const stub = buildAnswersStub(artifact())
    const parsed = parseAnswers(serializeAnswers(stub))
    expect(parsed).toEqual(stub)
  })

  it('parseAnswers rejects malformed JSON as a fatal error', () => {
    expect(() => parseAnswers('not json')).toThrow(FatalError)
  })

  it('parseAnswers rejects a top-level JSON value that is not an object', () => {
    expect(() => parseAnswers('"just a string"')).toThrow(FatalError)
    expect(() => parseAnswers('null')).toThrow(FatalError)
  })

  it('parseAnswers rejects a missing or non-numeric seed', () => {
    expect(() => parseAnswers(JSON.stringify({ answers: [] }))).toThrow(FatalError)
    expect(() => parseAnswers(JSON.stringify({ seed: 'not-a-number', answers: [] }))).toThrow(
      FatalError,
    )
  })

  it('parseAnswers rejects a non-array answers field', () => {
    expect(() => parseAnswers(JSON.stringify({ seed: 1, answers: 'not-an-array' }))).toThrow(
      FatalError,
    )
  })

  it('parseAnswers rejects an entry that is not an object', () => {
    expect(() => parseAnswers(JSON.stringify({ seed: 1, answers: ['not-an-object'] }))).toThrow(
      FatalError,
    )
    expect(() => parseAnswers(JSON.stringify({ seed: 1, answers: [null] }))).toThrow(FatalError)
  })

  it('parseAnswers rejects an entry with a non-string promptUuid', () => {
    const raw = JSON.stringify({ seed: 1, answers: [{ promptUuid: 42, human: null }] })
    expect(() => parseAnswers(raw)).toThrow(FatalError)
  })

  it('parseAnswers rejects a human field that is neither boolean nor null', () => {
    const raw = JSON.stringify({ seed: 1, answers: [{ promptUuid: 'u1', human: 'yes' }] })
    expect(() => parseAnswers(raw)).toThrow(FatalError)
  })

  it('parseAnswers accepts a fully-judged file (no null remaining)', () => {
    const raw = JSON.stringify({
      seed: 1,
      answers: [
        { promptUuid: 'u1', human: true },
        { promptUuid: 'u2', human: false },
      ],
    })
    const parsed = parseAnswers(raw)
    expect(parsed.answers.every((a) => a.human !== null)).toBe(true)
  })
})
