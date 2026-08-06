import { describe, expect, it } from 'vitest'
import type { Claim, Evidence, EvidenceRef } from '../../src/domain/claims.ts'
import { asProjectDir, asRecordUuid, asSessionId } from '../../src/domain/ids.ts'
import {
  validateClaims,
  type ValidatedClaim,
  type FirstRunOutcome,
} from '../../src/app/first-run.ts'
import {
  checkboxLine,
  claimHeaderLine,
  renderFirstRun,
  VERDICTS,
} from '../../src/app/first-run-render.ts'

/**
 * Hand-built literals only, no store, no fs. `renderFirstRun` is a PURE
 * `(outcome, format, pass) => string` — this file is the analogue of
 * `tests/unit/app-verify-render.test.ts` for the first-run sheet.
 */

const SENTINEL_SESSION = 'SENTINEL-SESSION-9f3c'
const SENTINEL_UUID = 'SENTINEL-UUID-2b71'
const SENTINEL_QUOTE = 'SENTINEL-QUOTE-do-not-leak-4471'
const SENTINEL_PROJECT = 'SENTINEL-PROJECT-a812'
const SENTINEL_TIMESTAMP = 'SENTINEL-TIMESTAMP-77f0'
const SENTINEL_FALSIFIED_BY = 'SENTINEL-FALSIFIEDBY-observation-that-refutes-it'
const SENTINEL_STATEMENT = 'You restate SENTINEL-STATEMENT-9182 across sessions.'

function evidenceRef(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    sessionId: asSessionId(SENTINEL_SESSION),
    promptUuid: asRecordUuid(SENTINEL_UUID),
    quote: SENTINEL_QUOTE,
    timestamp: SENTINEL_TIMESTAMP,
    projectDir: asProjectDir(SENTINEL_PROJECT),
    ...overrides,
  }
}

function threeDistinctRefs(): Evidence {
  return [
    evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-1`) }),
    evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
    evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
  ]
}

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'concise-commit-messages',
    category: 'standing-preference',
    statement: SENTINEL_STATEMENT,
    quantity: { count: 49, denominator: 201, unit: 'sessions' },
    span: { sessions: 49, days: 38, projects: 6 },
    evidence: threeDistinctRefs(),
    counterCount: 3,
    falsifiedBy: SENTINEL_FALSIFIED_BY,
    ...overrides,
  }
}

function validated(...claims: readonly Claim[]): readonly ValidatedClaim[] {
  const result = validateClaims([{ category: 'standing-preferences', claims }])
  if (!result.ok) throw new Error('test fixture claim(s) failed validation')
  return result.categories[0]?.claims ?? []
}

function renderedOutcome(claims: readonly Claim[]): FirstRunOutcome {
  const vc = validated(...claims)
  return {
    kind: 'rendered',
    model: {
      header: {
        revisionId: 7,
        asOf: '2026-08-01',
        extractorVersion: 'sp-v1',
        payloadSha256: 'deadbeef',
        ratesVersion: 'rates-2026-08',
        decoysPresent: false,
      },
      blind: vc.map((c) => ({ claim: c, decoyKind: undefined, derivedFrom: undefined })),
      open: vc.map((c) => ({ claim: c, decoyKind: undefined, derivedFrom: undefined })),
    },
    refChecks: undefined,
  }
}

/**
 * C3: `renderedOutcome` above builds `blind` and `open` from the SAME
 * claims, so the two arrays are equal by construction — a mutant that swaps
 * which array the blind renderer reads is invisible to every test built on
 * it (`model.blind === model.open` in every observable way). This builder
 * gives blind and open DIFFERENT claim ids, so a text/JSON assertion can pin
 * which array actually feeds which pass.
 */
function renderedOutcomeWithDistinctPasses(
  blindClaims: readonly Claim[],
  openClaims: readonly Claim[],
): FirstRunOutcome {
  const vBlind = validated(...blindClaims)
  const vOpen = validated(...openClaims)
  return {
    kind: 'rendered',
    model: {
      header: {
        revisionId: 7,
        asOf: '2026-08-01',
        extractorVersion: 'sp-v1',
        payloadSha256: 'deadbeef',
        ratesVersion: 'rates-2026-08',
        decoysPresent: false,
      },
      blind: vBlind.map((c) => ({ claim: c, decoyKind: undefined, derivedFrom: undefined })),
      open: vOpen.map((c) => ({ claim: c, decoyKind: undefined, derivedFrom: undefined })),
    },
    refChecks: undefined,
  }
}

describe('renderFirstRun — blind pass, mandatory mutant coverage', () => {
  const outcome = renderedOutcome([claim()])

  it('positive: statement and quantity ARE present (so leak assertions below cannot pass vacuously)', () => {
    const text = renderFirstRun(outcome, 'text', 'blind')
    expect(text).toContain(SENTINEL_STATEMENT)
    expect(text).toContain('49 of 201 sessions')
  })

  it('TEXT never contains evidence, falsifiedBy, or counterCount sentinels', () => {
    const text = renderFirstRun(outcome, 'text', 'blind')
    expect(text).not.toContain(SENTINEL_QUOTE)
    expect(text).not.toContain(SENTINEL_SESSION)
    expect(text).not.toContain(SENTINEL_PROJECT)
    expect(text).not.toContain(SENTINEL_TIMESTAMP)
    expect(text).not.toContain(SENTINEL_FALSIFIED_BY)
  })

  it('JSON never contains evidence, falsifiedBy, or counterCount sentinels — catches a spread even when text is clean', () => {
    const json = renderFirstRun(outcome, 'json', 'blind')
    expect(json).not.toContain(SENTINEL_QUOTE)
    expect(json).not.toContain(SENTINEL_SESSION)
    expect(json).not.toContain(SENTINEL_PROJECT)
    expect(json).not.toContain(SENTINEL_TIMESTAMP)
    expect(json).not.toContain(SENTINEL_FALSIFIED_BY)
    expect(json).not.toContain('"falsifiedBy"')
    expect(json).not.toContain('"counterCount"')
    expect(json).not.toContain('"evidence"')
    // Positive, so this assertion set cannot pass by rendering nothing.
    expect(json).toContain(SENTINEL_STATEMENT)
  })

  it('the mandatory DECOYS: NONE banner appears above the first claim, both formats', () => {
    const text = renderFirstRun(outcome, 'text', 'blind')
    const bannerIndex = text.indexOf('DECOYS: NONE')
    const claimIndex = text.indexOf(SENTINEL_STATEMENT)
    expect(bannerIndex).toBeGreaterThanOrEqual(0)
    expect(bannerIndex).toBeLessThan(claimIndex)
    expect(text).toContain('NOT evidence')

    const json = renderFirstRun(outcome, 'json', 'blind')
    const parsed = JSON.parse(json) as { readonly decoyBanner: readonly string[] }
    expect(parsed.decoyBanner.join(' ')).toContain('DECOYS: NONE')
  })

  it('decoysPresent: true renders the DECOYS: PRESENT banner instead (the H3 seam, unreachable at H2)', () => {
    const base = renderedOutcome([claim()])
    if (base.kind !== 'rendered') throw new Error('unreachable')
    const withDecoys: FirstRunOutcome = {
      ...base,
      model: { ...base.model, header: { ...base.model.header, decoysPresent: true } },
    }
    const text = renderFirstRun(withDecoys, 'text', 'blind')
    expect(text).toContain('DECOYS: PRESENT')
    expect(text).not.toContain('DECOYS: NONE')
  })

  it('a PassClaim tagged with a decoyKind renders a [DECOY:...] tag on both blind and open lines (the H3 seam)', () => {
    const base = renderedOutcome([claim()])
    if (base.kind !== 'rendered') throw new Error('unreachable')
    const decoyTagged = base.model.blind.map((pc) => ({
      ...pc,
      decoyKind: 'polarity-inverted' as const,
    }))
    const withDecoyTag: FirstRunOutcome = {
      ...base,
      model: { ...base.model, blind: decoyTagged, open: decoyTagged },
    }
    const blindText = renderFirstRun(withDecoyTag, 'text', 'blind')
    expect(blindText).toContain('[DECOY:polarity-inverted]')
    const openText = renderFirstRun(withDecoyTag, 'text', 'open')
    expect(openText).toContain('[DECOY:polarity-inverted]')
  })
})

/**
 * C2: `refsVerified` must reflect whether `--verify-refs` actually ran, in
 * BOTH formats — `refChecks: undefined` (never attempted) is a materially
 * different claim from `refChecks: []`/non-empty (attempted, and this is a
 * 'rendered' outcome so every ref passed). Nothing enforced this before: a
 * future refactor moving `refsVerified` onto `ReportHeader` (a natural-
 * looking change, since every other header field lives there) would compile
 * and print an unearned "yes" onto the sheet the author scores.
 */
describe('renderFirstRun — refsVerified reflects whether --verify-refs ran', () => {
  it('refChecks: undefined -> text says "not attempted", not "yes" and not "no"', () => {
    const outcome = renderedOutcome([claim()]) // refChecks: undefined by construction
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('refs verified:     not attempted')
    expect(text).not.toContain('refs verified:     yes')
  })

  it('refChecks: [] (attempted, nothing to fail) -> text says "yes"', () => {
    const base = renderedOutcome([claim()])
    if (base.kind !== 'rendered') throw new Error('unreachable')
    const outcome: FirstRunOutcome = { ...base, refChecks: [] }
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('refs verified:     yes')
    expect(text).not.toContain('not attempted')
  })

  it('refChecks: undefined -> JSON header.refsVerified is false', () => {
    const outcome = renderedOutcome([claim()])
    const json = renderFirstRun(outcome, 'json', 'open')
    const parsed = JSON.parse(json) as { readonly header: { readonly refsVerified: boolean } }
    expect(parsed.header.refsVerified).toBe(false)
  })

  it('refChecks: [] -> JSON header.refsVerified is true', () => {
    const base = renderedOutcome([claim()])
    if (base.kind !== 'rendered') throw new Error('unreachable')
    const outcome: FirstRunOutcome = { ...base, refChecks: [] }
    const json = renderFirstRun(outcome, 'json', 'open')
    const parsed = JSON.parse(json) as { readonly header: { readonly refsVerified: boolean } }
    expect(parsed.header.refsVerified).toBe(true)
  })
})

/**
 * C3 (RULING 3 seam): the blind renderer must read `model.blind`, never
 * `model.open` — the array-SELECTION layer between the two projections, not
 * the projection itself. `renderedOutcome` (used everywhere else in this
 * file) builds both arrays from the SAME claims, so they are equal by
 * construction and a mutant swapping which array feeds which pass is
 * invisible to those tests. This is the one place blind and open carry
 * DIFFERENT claim ids, so the selection itself is pinned. At H3, when a
 * `count-perturbed` decoy belongs to `open` only, this is exactly the mutant
 * that would render an open-pass-only decoy onto the blind sheet.
 */
describe('renderFirstRun — blind selects model.blind, not model.open', () => {
  it('text: blind render contains the blind-only claim id, not the open-only one', () => {
    const outcome = renderedOutcomeWithDistinctPasses(
      [claim({ id: 'blind-only-claim', statement: 'BLIND-ONLY-STATEMENT-4471' })],
      [claim({ id: 'open-only-claim', statement: 'OPEN-ONLY-STATEMENT-9182' })],
    )
    const text = renderFirstRun(outcome, 'text', 'blind')
    expect(text).toContain('blind-only-claim')
    expect(text).toContain('BLIND-ONLY-STATEMENT-4471')
    expect(text).not.toContain('open-only-claim')
    expect(text).not.toContain('OPEN-ONLY-STATEMENT-9182')
  })

  it('open: open render contains the open-only claim id, not the blind-only one', () => {
    const outcome = renderedOutcomeWithDistinctPasses(
      [claim({ id: 'blind-only-claim', statement: 'BLIND-ONLY-STATEMENT-4471' })],
      [claim({ id: 'open-only-claim', statement: 'OPEN-ONLY-STATEMENT-9182' })],
    )
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('open-only-claim')
    expect(text).toContain('OPEN-ONLY-STATEMENT-9182')
    expect(text).not.toContain('blind-only-claim')
    expect(text).not.toContain('BLIND-ONLY-STATEMENT-4471')
  })

  it('json: blind render contains the blind-only claim id, not the open-only one', () => {
    const outcome = renderedOutcomeWithDistinctPasses(
      [claim({ id: 'blind-only-claim', statement: 'BLIND-ONLY-STATEMENT-4471' })],
      [claim({ id: 'open-only-claim', statement: 'OPEN-ONLY-STATEMENT-9182' })],
    )
    const json = renderFirstRun(outcome, 'json', 'blind')
    expect(json).toContain('blind-only-claim')
    expect(json).not.toContain('open-only-claim')
  })
})

describe('renderFirstRun — open pass', () => {
  it('shows evidence, falsifiedBy, and counterCount', () => {
    const outcome = renderedOutcome([claim()])
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain(SENTINEL_QUOTE)
    expect(text).toContain(SENTINEL_FALSIFIED_BY)
    expect(text).toContain('counterCount:  3')
  })

  it('open-pass JSON also shows evidence, falsifiedBy, and counterCount', () => {
    const outcome = renderedOutcome([claim()])
    const json = renderFirstRun(outcome, 'json', 'open')
    expect(json).toContain(SENTINEL_QUOTE)
    expect(json).toContain(SENTINEL_FALSIFIED_BY)
    expect(json).toContain('"counterCount":3')
  })
})

/**
 * C4: the blind sheet is what the author scores FIRST and the entire reason
 * the pass exists (report-scoring.md's blind-pass procedure) — a
 * checkbox-free blind claim block must be caught here, not only for 'open'.
 * Parameterized over BOTH passes so a regression in either is caught by the
 * same test, not just the one historically exercised.
 */
describe('renderFirstRun — checkbox grammar, both passes', () => {
  it.each(['blind', 'open'] as const)(
    '%s pass: every claim gets exactly one checkbox per verdict, by COUNT not mere presence',
    (pass) => {
      // Asserting the exact COUNT (claims.length * VERDICTS.length), not
      // `toContain`, is also the precondition for H3 enforcing
      // exactly-one-checked: a renderer that emits zero, one, or five
      // checkboxes per claim must fail this test, not merely one that emits
      // the string '[ ] true' somewhere.
      const claims = [claim({ id: 'claim-a' }), claim({ id: 'claim-b' })]
      const outcome = renderedOutcome(claims)
      const text = renderFirstRun(outcome, 'text', pass)

      for (const verdict of VERDICTS) {
        const matches = text.split(`[ ] ${verdict}`).length - 1
        expect(matches).toBe(claims.length)
      }
    },
  )

  /**
   * S4: `claimHeaderLine` is the delimiter H3's `report score` parser must
   * anchor on to find where one claim's checkbox block starts. Asserting the
   * RENDERED text contains exactly what the exported helper produces (not a
   * hand-typed `'  claim: '` string in this test) is what keeps the export
   * and the actual render from silently drifting apart — if a future edit
   * changes the indentation inside `renderCheckboxBlock` without updating
   * `claimHeaderLine`, this test fails at the point of drift instead of
   * leaving both looking correct in isolation.
   */
  it.each(['blind', 'open'] as const)(
    '%s pass: claim delimiter line matches the exported claimHeaderLine',
    (pass) => {
      const outcome = renderedOutcome([claim({ id: 'claim-a' })])
      const text = renderFirstRun(outcome, 'text', pass)
      expect(text).toContain(claimHeaderLine('claim-a'))
    },
  )

  it('checkboxLine matches the rendered checkbox text exactly, for every verdict', () => {
    const outcome = renderedOutcome([claim({ id: 'claim-a' })])
    const text = renderFirstRun(outcome, 'text', 'open')
    for (const verdict of VERDICTS) {
      expect(text).toContain(checkboxLine(verdict))
    }
  })
})

describe('renderFirstRun — determinism', () => {
  it('two renders of the same outcome are byte-identical', () => {
    const outcome = renderedOutcome([claim(), claim({ id: 'second-claim' })])
    const a = renderFirstRun(outcome, 'text', 'open')
    const b = renderFirstRun(outcome, 'text', 'open')
    expect(a).toBe(b)

    const aj = renderFirstRun(outcome, 'json', 'blind')
    const bj = renderFirstRun(outcome, 'json', 'blind')
    expect(aj).toBe(bj)
  })
})

describe('renderFirstRun — refusal outcomes', () => {
  it('invalid-claims: refusal output does NOT contain a valid claim statement from the same run (whole-report refusal, not drop)', () => {
    const validStatement = 'VALID-SENTINEL-should-not-render-4821'
    const outcome: FirstRunOutcome = {
      kind: 'invalid-claims',
      problems: [
        {
          category: 'standing-preferences',
          claimId: 'bad-claim',
          problems: ['falsifiedBy is empty'],
        },
      ],
    }
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).not.toContain(validStatement)
    expect(text).toContain('bad-claim')
    expect(text).toContain('falsifiedBy is empty')
    expect(text).toContain('INVALID CLAIMS')
  })

  it('invalid-claims JSON never suppresses the problem list', () => {
    const outcome: FirstRunOutcome = {
      kind: 'invalid-claims',
      problems: [{ category: 'standing-preferences', claimId: 'bad-claim', problems: ['x'] }],
    }
    const json = renderFirstRun(outcome, 'json', 'open')
    const parsed = JSON.parse(json) as { readonly problems: readonly unknown[] }
    expect(parsed.problems).toHaveLength(1)
  })

  it('no-revision points at `ateam fingerprint extract`', () => {
    const outcome: FirstRunOutcome = { kind: 'no-revision' }
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('ateam fingerprint extract')
  })

  it('no-revision JSON carries the outcome tag', () => {
    const outcome: FirstRunOutcome = { kind: 'no-revision' }
    const json = renderFirstRun(outcome, 'json', 'open')
    expect(JSON.parse(json)).toEqual({ outcome: 'no-revision' })
  })

  it('run-invalid (text) suppresses per-ref detail; run-invalid (json) still carries the reason/detail', () => {
    const outcome: FirstRunOutcome = {
      kind: 'run-invalid',
      invalidity: { reason: 'partial-store', detail: '2 scan runs started and never finished' },
    }
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('RUN INVALID')
    expect(text).toContain('partial-store')
    expect(text).toContain('suppressed')

    const json = renderFirstRun(outcome, 'json', 'open')
    const parsed = JSON.parse(json) as { readonly invalidity: { readonly reason: string } }
    expect(parsed.invalidity.reason).toBe('partial-store')
  })

  it('refs-failed (text) suppresses the per-claim table but names the failing ref, skipping claims whose refs all passed', () => {
    const base = renderedOutcome([claim()])
    if (base.kind !== 'rendered') throw new Error('unreachable')
    const outcome: FirstRunOutcome = {
      kind: 'refs-failed',
      model: base.model,
      checks: [
        {
          claimId: 'concise-commit-messages',
          results: [
            {
              ok: false,
              ref: evidenceRef(),
              reason: 'dangling-uuid',
              diagnosis: `promptUuid ${SENTINEL_UUID} is not in the store's prompt index`,
            },
          ],
        },
        // A second claim whose refs ALL passed — must be skipped entirely,
        // not printed with an empty failure list. Proves the `continue` when
        // `failures.length === 0` actually elides a clean claim rather than
        // rendering a header with nothing under it.
        {
          claimId: 'a-clean-claim-with-no-failures',
          results: [{ ok: true, ref: evidenceRef() }],
        },
      ],
    }
    const text = renderFirstRun(outcome, 'text', 'open')
    expect(text).toContain('REFS FAILED')
    expect(text).toContain('dangling-uuid')
    expect(text).toContain(SENTINEL_UUID)
    expect(text).toContain('suppressed')
    expect(text).not.toContain('a-clean-claim-with-no-failures')

    const json = renderFirstRun(outcome, 'json', 'open')
    const parsed = JSON.parse(json) as {
      readonly outcome: string
      readonly checks: readonly { readonly claimId: string }[]
    }
    expect(parsed.outcome).toBe('refs-failed')
    // JSON never suppresses (unlike text) — both claims are present, including
    // the one whose refs all passed.
    expect(parsed.checks).toHaveLength(2)
    expect(json).toContain('dangling-uuid')
    expect(json).toContain('a-clean-claim-with-no-failures')
  })
})
