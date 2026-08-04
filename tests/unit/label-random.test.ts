import { describe, expect, it } from 'vitest'
import { FatalError } from '../../src/domain/index.ts'
import {
  createRng,
  type Rng,
  sampleWithoutReplacement,
  shuffle,
  toUnitInterval,
} from '../../src/label/random.ts'

/**
 * The determinism criterion 3 rests on, pinned as vectors rather than as
 * properties.
 *
 * A property test ("the same seed gives the same result") passes for every
 * generator, including the wrong one. What criterion 3 actually needs is that
 * THIS generator and THIS shuffle produce THESE values — so a reimplementation
 * on another machine, in another language, or after a refactor is checkable
 * against a committed answer instead of merely self-consistent.
 *
 * If a change here makes these vectors fail, the change is not a refactor. It
 * invalidates every sample drawn before it, including any hand-labeled set.
 */

/**
 * `count` successive draws from a fresh generator.
 *
 * Wraps the call rather than passing `rng.nextUint32` to `Array.from`
 * directly: a detached method is a real hazard here, since `Array.from` hands
 * its mapper `(element, index)` and would silently start feeding an index to
 * anything that later took a parameter.
 */
function draw(seed: number, count: number): number[] {
  const rng = createRng(seed)
  return Array.from({ length: count }, () => rng.nextUint32())
}

describe('createRng — the generator vector', () => {
  it('produces the pinned first five uint32 draws for seed 42', () => {
    const draws = draw(42, 5)

    // Regenerating these to make a failing test pass would defeat their entire
    // purpose. They are the answer, not a snapshot of current behaviour.
    expect(draws).toEqual([3730666837, 1786513705, 1450338100, 2191736338, 3785014133])
  })

  it('produces the pinned first five uint32 draws for seed 0', () => {
    expect(draw(0, 5)).toEqual([3184218848, 2185019715, 663190848, 1825547549, 1776237715])
  })

  it('yields the same stream for the same seed', () => {
    expect(draw(7, 20)).toEqual(draw(7, 20))
  })

  it('yields different streams for adjacent seeds', () => {
    // What splitmix32 buys. Seeding sfc32's four words directly with a small
    // integer leaves adjacent seeds visibly correlated in their first outputs.
    expect(draw(1, 5)).not.toEqual(draw(2, 5))
    expect(draw(2, 5)).not.toEqual(draw(3, 5))
  })

  it('stays within uint32 across a long run', () => {
    const rng = createRng(99)
    for (let i = 0; i < 5000; i += 1) {
      const value = rng.nextUint32()
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(0xffffffff)
    }
  })

  it('produces floats in [0, 1) across a long run', () => {
    const rng = createRng(3)
    for (let i = 0; i < 5000; i += 1) {
      const value = rng.next()
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  it('maps the largest uint32 below 1, so no index can reach n', () => {
    // The loop above cannot catch a wrong divisor: reaching 1.0 requires
    // nextUint32() === 0xFFFFFFFF, whose probability across 5000 draws is
    // about 1.2e-6 — so dividing by 2^32 - 1 instead of 2^32 passes it
    // essentially always, and the out-of-range index it produces would appear
    // once in four billion draws with nothing to trace it to.
    //
    // Calling the conversion directly with the boundary value turns that into
    // a deterministic failure. Asserting the arithmetic inline instead would
    // prove nothing, since the expected value would be computed in this file
    // rather than by the code under test.
    expect(toUnitInterval(0xffffffff)).toBeLessThan(1)
    expect(toUnitInterval(0)).toBe(0)
    expect(Math.floor(toUnitInterval(0xffffffff) * 10)).toBe(9)
  })

  it('derives next() from exactly one nextUint32 draw', () => {
    // The draw-count contract. A float consuming two words would desynchronize
    // any implementation that consumed one, from the second call onward.
    const viaFloat = createRng(11)
    const viaRaw = createRng(11)
    viaFloat.next()
    viaRaw.nextUint32()
    expect(viaFloat.nextUint32()).toBe(viaRaw.nextUint32())
  })
})

describe('shuffle — the permutation vector', () => {
  const TEN = Object.freeze(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])

  it('produces the pinned permutation for seed 42', () => {
    // This vector covers what the generator vector cannot: the loop direction
    // and the draws-per-swap. Ascending Fisher-Yates is an equally correct
    // shuffle that yields a DIFFERENT permutation from identical random
    // numbers, so both implementations look right alone and disagree on every
    // sample they draw.
    expect(shuffle(TEN, createRng(42))).toEqual(['b', 'a', 'e', 'h', 'g', 'f', 'j', 'c', 'd', 'i'])
  })

  it('is byte-identical across repeated runs with the same seed', () => {
    // Criterion 3 stated directly: `label sample --seed 42` twice must produce
    // identical output. Compared as serialized bytes rather than by deep
    // equality, because bytes is what the criterion says.
    const first = JSON.stringify(shuffle(TEN, createRng(42)))
    const second = JSON.stringify(shuffle(TEN, createRng(42)))
    expect(first).toBe(second)
  })

  it('differs across seeds', () => {
    expect(shuffle(TEN, createRng(1))).not.toEqual(shuffle(TEN, createRng(2)))
  })

  it('is a permutation — same multiset, no loss and no duplication', () => {
    const result = shuffle(TEN, createRng(5))
    expect(result).toHaveLength(TEN.length)
    expect([...result].sort()).toEqual([...TEN].sort())
  })

  it('does not mutate its input', () => {
    const input = ['a', 'b', 'c']
    shuffle(input, createRng(1))
    expect(input).toEqual(['a', 'b', 'c'])
  })

  it('handles empty and single-element inputs', () => {
    expect(shuffle([], createRng(1))).toEqual([])
    expect(shuffle(['only'], createRng(1))).toEqual(['only'])
  })

  it('throws rather than returning a wrong permutation when the rng misbehaves', () => {
    // The failure this guards: an out-of-range index would leave one swap
    // undone, and shuffle would return a plausible-looking permutation that is
    // not the one the seed specifies. Nothing downstream could tell — the
    // labeled set would simply cover different prompts than `--seed 42` claims.
    //
    // A generator returning exactly 1.0 is the concrete way that happens, and
    // it is what dividing by 2^32 - 1 instead of 2^32 would produce.
    const broken: Rng = { nextUint32: () => 0xffffffff, next: () => 1 }

    expect(() => shuffle(['a', 'b', 'c'], broken)).toThrow(FatalError)
    expect(() => shuffle(['a', 'b', 'c'], broken)).toThrow(/out of range/)
  })

  it('reaches every permutation of a three-element list', () => {
    // A weak-but-real check that the shuffle is not systematically biased —
    // a common off-by-one in Fisher-Yates leaves some permutations
    // unreachable, which no single vector would reveal.
    const seen = new Set<string>()
    for (let seed = 0; seed < 200; seed += 1) {
      seen.add(shuffle(['a', 'b', 'c'], createRng(seed)).join(''))
    }
    expect(seen.size).toBe(6)
  })
})

describe('sampleWithoutReplacement', () => {
  it('draws n distinct items', () => {
    const items = Array.from({ length: 50 }, (_, i) => i)
    const drawn = sampleWithoutReplacement(items, 10, createRng(42))
    expect(drawn).toHaveLength(10)
    expect(new Set(drawn).size).toBe(10)
  })

  it('returns the prefix of the same seeded shuffle', () => {
    const items = Array.from({ length: 20 }, (_, i) => i)
    expect(sampleWithoutReplacement(items, 5, createRng(3))).toEqual(
      shuffle(items, createRng(3)).slice(0, 5),
    )
  })

  it('returns everything when n exceeds the population, rather than throwing', () => {
    // A corpus smaller than the requested sample is legitimate on a fresh
    // machine. Reporting the shortfall is the caller's job; failing here would
    // turn a first-run condition into a crash.
    expect(sampleWithoutReplacement([1, 2, 3], 100, createRng(1))).toHaveLength(3)
  })

  it('returns nothing for n of zero or below', () => {
    expect(sampleWithoutReplacement([1, 2, 3], 0, createRng(1))).toEqual([])
    expect(sampleWithoutReplacement([1, 2, 3], -5, createRng(1))).toEqual([])
  })
})
