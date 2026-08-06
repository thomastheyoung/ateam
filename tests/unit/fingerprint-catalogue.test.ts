import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../src/domain/canonical.ts'
import { EXTRACTOR_VERSION } from '../../src/fingerprint/extractor-version.ts'
import { PREFERENCE_PATTERNS, type PreferencePattern } from '../../src/fingerprint/catalogue.ts'

/**
 * `CATALOGUE_DIGESTS` closes `ateam-cim.15`'s shape for this module: a
 * digest guard that can actually fail rather than one where an unset key and
 * an unset comparison silently agree.
 *
 * The naive version of this test — `computeDigest(PREFERENCE_PATTERNS) ===
 * CATALOGUE_DIGESTS[EXTRACTOR_VERSION]` alone — is a check that CANNOT
 * fail in exactly one important case: bump `EXTRACTOR_VERSION` to a new
 * value and forget to add a matching entry to `CATALOGUE_DIGESTS`, and the
 * lookup returns `undefined`. A hand-computed digest is never `undefined`,
 * so the `===` comparison fails loudly in that case too — UNLESS a future
 * refactor of this test ever compares two `undefined`s (e.g. by computing
 * the "expected" digest from the same missing-key lookup instead of from a
 * fresh hash of `PREFERENCE_PATTERNS`), at which point it would start
 * silently agreeing that vacuous, unbumped state is correct. The explicit
 * `EXTRACTOR_VERSION in CATALOGUE_DIGESTS` assertion below is what makes
 * "a digest entry exists for the current version at all" its own
 * independently-failing check, so the digest-value assertion can never be
 * the only thing standing between a real drift and a green suite.
 *
 * The recorded digest is sha256 of `canonicalJson(PREFERENCE_PATTERNS)` —
 * the SAME canonical-JSON helper `src/store/cow.ts` serializes fingerprint
 * payloads with, and the same `createHash('sha256')` construction
 * `src/store/cow.ts`'s local `sha256Hex` uses over the canonical bytes. Using
 * canonical (sorted-key) JSON rather than a plain `JSON.stringify` is what
 * makes the digest stable if a future edit reorders `PreferencePattern`'s
 * object-literal keys without changing any value — a change that would
 * otherwise flip the digest for a reason that is not a change of MEANING.
 */
const CATALOGUE_DIGESTS: Readonly<Record<string, string>> = {
  // v1: the original hygiene rule (>=8 chars AND a space, no exceptions).
  // Kept, not deleted, on the digest table's own stated purpose — it is a
  // HISTORY, and superseded entries stay so a rollback to '1' would still
  // pass this guard rather than silently vacuously (see the module comment
  // below on why the `in` check matters). This is also what makes the `in`
  // check exercised against two live entries rather than one, per the
  // coordinator's correction round.
  '1': 'fde313b07cd73bbf87a27bfe40659a89bfb8eb05ced91291de7a7d485b82a683',
  // v2: corrected — measured phrase behavior through the real pipeline
  // (post-quarantine, post-boilerplate) rather than raw sqlite `LIKE`
  // counts, and replaced the "must contain a space" hygiene rule with a
  // measured `jargonAllowance` for bare-token phrases. See catalogue.ts's
  // module comment and extractor-version.ts's History block for the full
  // reasoning.
  '2': '94a0883cfe24a90b6045d2a0dc3f53225a228495990f0f280300bcfc88887ad0',
  // v3: label fidelity. v2 broadened `phrases` to bare tokens but left
  // `restatementLabel` describing the prior narrow list, and that label
  // becomes the claim's statement verbatim — so claims asserted more than
  // their tokens could support and their own evidence contradicted them.
  // Labels restated; `open beads` removed, since it matched only the
  // state-QUERY speech act v2's analysis had already rejected the bare token
  // for. See extractor-version.ts's History block.
  '3': 'ad03906eccc32f80ee93805a41458a63b3af73196693251d4b096703d1513dd9',
}

function digestOf(patterns: readonly PreferencePattern[]): string {
  return createHash('sha256').update(canonicalJson(patterns)).digest('hex')
}

const KEBAB_CASE = /^[a-z0-9]+(-[a-z0-9]+)*$/

describe('PREFERENCE_PATTERNS digest guard', () => {
  it('has a digest entry for the current EXTRACTOR_VERSION', () => {
    // Fails the moment EXTRACTOR_VERSION is bumped without a matching entry
    // added here — see the module comment above for why this must be a
    // separate assertion from the digest-equality check below, not folded
    // into it.
    expect(EXTRACTOR_VERSION in CATALOGUE_DIGESTS).toBe(true)
  })

  it('matches the recorded digest for the current EXTRACTOR_VERSION', () => {
    const recorded = CATALOGUE_DIGESTS[EXTRACTOR_VERSION]
    expect(recorded).toBeDefined()
    expect(digestOf(PREFERENCE_PATTERNS)).toBe(recorded)
  })
})

/**
 * Admission threshold for a bare (no-space) phrase's jargonAllowance,
 * matching catalogue.ts's module comment: refs are a SAMPLE of the matched
 * set (H2 draws >=3 per claim), so at a true non-preference rate p, the
 * chance all 3 sampled refs are clean is `(1-p)^3` — at p=0.10 that is
 * already only 72.9%, meaning a ~27% chance at least one of three shown
 * refs is bad. Loosening this constant reopens exactly the failure mode
 * the coordinator's correction round exists to close; see catalogue.ts for
 * the full derivation.
 */
const JARGON_ALLOWANCE_MAX_RATE = 0.1

describe('phrase hygiene', () => {
  for (const pattern of PREFERENCE_PATTERNS) {
    for (const phrase of pattern.phrases) {
      it(`${pattern.slug}: "${phrase}" is >= 8 chars`, () => {
        expect(phrase.length).toBeGreaterThanOrEqual(8)
      })

      const hasSpace = phrase.includes(' ')
      if (!hasSpace) {
        it(`${pattern.slug}: bare token "${phrase}" has a matching jargonAllowance`, () => {
          expect(pattern.jargonAllowance).toBeDefined()
          expect(pattern.jargonAllowance?.phrase).toBe(phrase)
        })
      }
    }
  }

  it('every jargonAllowance clears the admission threshold, measured against real hits', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      const allowance = pattern.jargonAllowance
      if (allowance === undefined) continue

      // The allowance must justify a phrase that is actually IN this
      // pattern — a stale or mistargeted allowance (left over from a phrase
      // that was since removed) must fail loudly rather than silently
      // vouching for nothing.
      expect(pattern.phrases).toContain(allowance.phrase)

      expect(allowance.postExclusionHits).toBeGreaterThan(0)
      expect(allowance.nonPreferenceHits).toBeGreaterThanOrEqual(0)
      expect(allowance.nonPreferenceHits).toBeLessThanOrEqual(allowance.postExclusionHits)

      const rate = allowance.nonPreferenceHits / allowance.postExclusionHits
      expect(rate).toBeLessThanOrEqual(JARGON_ALLOWANCE_MAX_RATE)
    }
  })

  it('every jargonAllowance.measuredAt is a valid ISO date', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      const allowance = pattern.jargonAllowance
      if (allowance === undefined) continue
      expect(Number.isNaN(Date.parse(allowance.measuredAt))).toBe(false)
    }
  })
})

describe('slug shape', () => {
  it('every slug is non-empty and kebab-case', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      expect(pattern.slug.length).toBeGreaterThan(0)
      expect(pattern.slug).toMatch(KEBAB_CASE)
    }
  })

  it('every slug is unique', () => {
    const slugs = PREFERENCE_PATTERNS.map((p) => p.slug)
    expect(new Set(slugs).size).toBe(slugs.length)
  })
})

describe('label completeness', () => {
  it('every restatementLabel is non-empty', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      expect(pattern.restatementLabel.trim().length).toBeGreaterThan(0)
    }
  })

  it('every falsifiedBy is non-empty', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      expect(pattern.falsifiedBy.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('no redundant phrase within a single pattern', () => {
  // A phrase that is a substring of another phrase IN THE SAME PATTERN adds
  // no additional matching power — every prompt the shorter phrase would
  // catch, the longer one already catches whenever the shorter is a true
  // substring, or the shorter one over-catches independently, either way
  // signaling a redundant entry rather than independent evidence.
  for (const pattern of PREFERENCE_PATTERNS) {
    it(`${pattern.slug}: no phrase is a substring of another`, () => {
      for (const a of pattern.phrases) {
        for (const b of pattern.phrases) {
          if (a === b) continue
          expect(b.includes(a)).toBe(false)
        }
      }
    })
  }
})

describe('case-fold contract', () => {
  // The catalogue's own doc comment states the contract: phrases are stored
  // lowercase, and the matcher folds candidate text to lowercase before
  // comparing. This test enforces the storage half directly — a phrase with
  // any uppercase character would silently never match a lowercase-folded
  // candidate, which is exactly the kind of drift a pre-registered, reviewed
  // catalogue should not be able to develop unnoticed.
  it('every phrase is already lowercase', () => {
    for (const pattern of PREFERENCE_PATTERNS) {
      for (const phrase of pattern.phrases) {
        expect(phrase).toBe(phrase.toLowerCase())
      }
    }
  })
})
