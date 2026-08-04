/**
 * The seeded generator and shuffle behind `label sample --seed <int>`.
 *
 * Criterion 3 requires `label sample --seed 42` to produce byte-identical
 * output twice, across runs and across machines. That rules out
 * `Math.random()`, which takes no seed — but "not Math.random" is a
 * prohibition, not a specification, and three things have to be pinned before
 * two implementations agree:
 *
 *  1. THE GENERATOR. sfc32 seeded through splitmix32, with the test vector in
 *     `tests/unit/label-random.test.ts`. Any reimplementation is checkable
 *     against that vector rather than assumed correct.
 *  2. THE SHUFFLE. Fisher-Yates descending, one `next()` per swap. This is the
 *     part a test vector on the generator does NOT cover, and it is where the
 *     realistic disagreement lives: an ascending loop, or a variant drawing
 *     two values per iteration, consumes the stream differently and produces a
 *     different permutation from identical random numbers.
 *  3. THE INPUT ORDER. Not here — `sample.ts` sorts by `(sessionId, uuid)`
 *     before calling, because a deterministic shuffle of a nondeterministic
 *     list is still nondeterministic.
 *
 * sfc32 rather than a cryptographic generator: this seeds a sample, not a
 * secret. It is small enough to verify by reading, has no dependency, and
 * passes PractRand — which is far more than reproducible sampling needs.
 */

import { FatalError } from '../domain/index.ts'

/** Yields uint32 values in `[0, 2^32)`. */
export interface Rng {
  /** The next raw 32-bit value. */
  nextUint32(): number
  /** The next float in `[0, 1)`, derived from one `nextUint32` draw. */
  next(): number
}

/**
 * Expands one 32-bit seed into the four words sfc32 needs.
 *
 * Seeding all four words with the same small integer leaves sfc32 in a
 * low-entropy state whose first outputs are visibly correlated — seeds 1, 2
 * and 3 would produce suspiciously similar first draws. splitmix32 is the
 * standard fix and costs four multiplications, once.
 */
function splitmix32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x9e3779b9) >>> 0
    let z = state
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0
    return (z ^ (z >>> 15)) >>> 0
  }
}

/**
 * sfc32 — "Small Fast Counter", 128 bits of state, period at least 2^32.
 *
 * Every operation is forced back through `>>> 0` because JavaScript's bitwise
 * operators produce signed 32-bit results, and `Math.imul` is used for the one
 * multiplication so the result does not lose precision through a double.
 */
export function createRng(seed: number): Rng {
  const mix = splitmix32(seed)
  let a = mix()
  let b = mix()
  let c = mix()
  let d = mix()

  const nextUint32 = (): number => {
    const t = (((a + b) >>> 0) + d) >>> 0
    d = (d + 1) >>> 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) >>> 0
    c = ((c << 21) | (c >>> 11)) >>> 0
    c = (c + t) >>> 0
    return t
  }

  return {
    nextUint32,
    next: () => toUnitInterval(nextUint32()),
  }
}

/**
 * Maps a uint32 onto `[0, 1)`.
 *
 * Exported so the boundary is directly testable. The divisor is 2^32, not
 * 2^32 - 1: with the latter, the largest uint32 maps to exactly 1.0 and a
 * caller doing `Math.floor(next() * n)` gets `n` — an out-of-range index that
 * appears roughly once in four billion draws. A test that samples the
 * generator cannot find that; a test that calls this function with
 * `0xFFFFFFFF` finds it immediately.
 */
export function toUnitInterval(value: number): number {
  return value / 4294967296
}

/**
 * Fisher-Yates, descending, one draw per swap. Returns a new array.
 *
 * The direction and the draw count are the contract, not implementation
 * detail. Ascending Fisher-Yates is equally correct as a shuffle and produces
 * a DIFFERENT permutation from the same seed, so two implementations that
 * disagree here both look right in isolation and disagree on every sample —
 * which would surface as a hand-labeled evaluation set scoring a classifier
 * against prompts it was never given.
 *
 * The input is not sorted here. Callers sort first; a deterministic shuffle of
 * an unordered list is not deterministic, and hiding that sort inside this
 * function would make the ordering rule invisible at the call site.
 */
export function shuffle<T>(items: readonly T[], rng: Rng): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng.next() * (i + 1))
    const a = result[i]
    const b = result[j]

    // Both indices are in range whenever `next()` honours its [0, 1) contract,
    // so reaching this throw means the generator is broken. It THROWS rather
    // than skipping the swap: skipping would return a subtly wrong permutation
    // with no error anywhere, and a sample drawn from it is unfalsifiable
    // downstream — the labeled set would simply be of different prompts than
    // the seed says. This is our data, so a violated invariant is fatal.
    if (a === undefined || b === undefined) {
      throw new FatalError(
        'invariant-violation',
        `shuffle index out of range: i=${String(i)} j=${String(j)} — rng.next() left [0, 1)`,
      )
    }

    result[i] = b
    result[j] = a
  }
  return result
}

/**
 * The first `n` items of a seeded shuffle.
 *
 * Drawing more than the list holds returns the whole list, shuffled, rather
 * than throwing: a corpus smaller than the requested sample is a legitimate
 * state on a fresh machine, and it is the caller's business to report it.
 */
export function sampleWithoutReplacement<T>(items: readonly T[], n: number, rng: Rng): T[] {
  return shuffle(items, rng).slice(0, Math.max(0, n))
}
