import { describe, expect, it } from 'vitest'
import type { Claim, Decoy, Evidence, EvidenceRef } from '../../src/domain/claims.ts'
import { asProjectDir, asRecordUuid, asSessionId } from '../../src/domain/ids.ts'
import type { Prompt } from '../../src/domain/corpus.ts'
import {
  MAX_RENDERED_CLAIMS,
  allRefsVerified,
  buildReportModel,
  mergeDecoys,
  passClaimBelongsTo,
  toBlindClaim,
  validateClaims,
  validateDecoys,
  verifyEvidenceRefs,
  type ValidatedClaim,
  type ValidatedDecoy,
} from '../../src/app/first-run.ts'

/**
 * Hand-built literals only, no store, no fs — `app/first-run.ts` is pure
 * (mirrors `verify-render.ts`'s own testing posture). Sentinel values below
 * are deliberately implausible strings so a `.includes`/`.toContain` scan
 * cannot false-positive against ordinary fixture text.
 */

const SENTINEL_SESSION = 'SENTINEL-SESSION-9f3c'
const SENTINEL_UUID = 'SENTINEL-UUID-2b71'
const SENTINEL_QUOTE = 'SENTINEL-QUOTE-do-not-leak-4471'
const SENTINEL_PROJECT = 'SENTINEL-PROJECT-a812'
const SENTINEL_TIMESTAMP = 'SENTINEL-TIMESTAMP-77f0'
const SENTINEL_FALSIFIED_BY = 'SENTINEL-FALSIFIEDBY-observation-that-refutes-it'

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

function validClaim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'concise-commit-messages',
    category: 'standing-preference',
    statement: 'You restate a preference for concise commit messages.',
    quantity: { count: 49, denominator: 201, unit: 'sessions' },
    span: { sessions: 49, days: 38, projects: 6 },
    evidence: threeDistinctRefs(),
    counterCount: 3,
    falsifiedBy: SENTINEL_FALSIFIED_BY,
    ...overrides,
  }
}

function asValidated(claim: Claim): ValidatedClaim {
  const result = validateClaims([{ category: 'standing-preferences', claims: [claim] }])
  if (!result.ok) throw new Error('test fixture claim failed validation')
  return result.categories[0]!.claims[0]!
}

function asValidatedDecoy(decoy: Decoy): ValidatedDecoy {
  const result = validateDecoys([decoy])
  if (!result.ok) throw new Error('test fixture decoy failed validation')
  return result.decoys[0]!
}

function prompt(overrides: Partial<Prompt> = {}): Prompt {
  return {
    uuid: asRecordUuid(SENTINEL_UUID),
    sessionId: asSessionId(SENTINEL_SESSION),
    projectDir: asProjectDir(SENTINEL_PROJECT),
    text: `some prefix text ${SENTINEL_QUOTE} some suffix text`,
    source: 'typed',
    originKind: null,
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: SENTINEL_TIMESTAMP,
    gitBranch: null,
    cwd: null,
    ...overrides,
  }
}

describe('validateClaims', () => {
  it('accepts a report where every claim is valid', () => {
    const result = validateClaims([{ category: 'standing-preferences', claims: [validClaim()] }])
    expect(result.ok).toBe(true)
  })

  it('refuses the WHOLE report when one claim is invalid — mutant: dropped instead of refused', () => {
    const good = validClaim({ id: 'good-claim', statement: 'a valid statement here' })
    const bad = validClaim({ id: 'bad-claim', falsifiedBy: '' }) // empty falsifiedBy is invalid
    const result = validateClaims([{ category: 'standing-preferences', claims: [good, bad] }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]?.claimId).toBe('bad-claim')
  })

  it('collects every invalid claim, not just the first, so a refusal can print all offenders', () => {
    const bad1 = validClaim({ id: 'bad-1', falsifiedBy: '' })
    const bad2 = validClaim({ id: 'bad-2', counterCount: -1 })
    const result = validateClaims([{ category: 'standing-preferences', claims: [bad1, bad2] }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.problems.map((p) => p.claimId).sort()).toEqual(['bad-1', 'bad-2'])
  })
})

describe('toBlindClaim', () => {
  const claim = asValidated(validClaim())

  it('positive: statement and quantity survive the projection', () => {
    const blind = toBlindClaim(claim)
    expect(blind.statement).toBe(claim.statement)
    expect(blind.quantity).toEqual({ count: 49, denominator: 201, unit: 'sessions' })
    expect(blind.span).toEqual(claim.span)
  })

  it('never leaks evidence, falsifiedBy, or counterCount — checked via JSON.stringify, not property access', () => {
    const blind = toBlindClaim(claim)
    const json = JSON.stringify(blind)
    // JSON.stringify, not `in` or property access: a spread-built object
    // (`{...claim}`) would still fail a `'evidence' in blind` check to look
    // clean under `Object.keys` filtering upstream, but JSON.stringify walks
    // every own-enumerable property actually present on the runtime object —
    // exactly what a spread leaves behind and a field-by-field literal does
    // not. This is the assertion that catches `toBlindClaim` rewritten as
    // `{...claim}` (RULING 3's named mutant).
    expect(json).not.toContain(SENTINEL_QUOTE)
    expect(json).not.toContain(SENTINEL_SESSION)
    expect(json).not.toContain(SENTINEL_UUID)
    expect(json).not.toContain(SENTINEL_PROJECT)
    expect(json).not.toContain(SENTINEL_TIMESTAMP)
    expect(json).not.toContain(SENTINEL_FALSIFIED_BY)
    expect(json).not.toContain('evidence')
    expect(json).not.toContain('falsifiedBy')
    expect(json).not.toContain('counterCount')
  })

  it('a spread would leak — proves the assertions above are not vacuous', () => {
    // Not testing toBlindClaim here; testing that OUR test methodology would
    // actually catch the mutant it claims to catch. `Claim` is structurally
    // assignable to `BlindClaim` (RULING 3), so this compiles and demonstrates
    // exactly the leak toBlindClaim must not produce.
    const spread = { ...claim }
    const json = JSON.stringify(spread)
    expect(json).toContain(SENTINEL_QUOTE)
    expect(json).toContain(SENTINEL_FALSIFIED_BY)
  })
})

describe('verifyEvidenceRefs', () => {
  it('passes when uuid, session, project, timestamp, and quote all match', () => {
    const claim = asValidated(
      validClaim({
        evidence: [
          evidenceRef({ promptUuid: asRecordUuid(SENTINEL_UUID) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
        ],
      }),
    )
    const index = new Map([
      [SENTINEL_UUID, prompt()],
      [`${SENTINEL_UUID}-2`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-2`) })],
      [`${SENTINEL_UUID}-3`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-3`) })],
    ])
    const checks = verifyEvidenceRefs([claim], index)
    expect(allRefsVerified(checks)).toBe(true)
  })

  it('FAILS on a dangling uuid — mutant: "exists" instead of "matches"', () => {
    const claim = asValidated(validClaim())
    const index = new Map<string, Prompt>() // empty: nothing resolves
    const checks = verifyEvidenceRefs([claim], index)
    expect(allRefsVerified(checks)).toBe(false)
    const failure = checks[0]?.results[0]
    expect(failure?.ok).toBe(false)
    if (failure?.ok !== false) throw new Error('unreachable')
    expect(failure.reason).toBe('dangling-uuid')
  })

  it('FAILS when the uuid exists but the quote is not a substring — the "exists but does not match" mutant', () => {
    const claim = asValidated(
      validClaim({
        evidence: [
          evidenceRef({ quote: 'this text is not in the prompt at all' }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
        ],
      }),
    )
    const index = new Map([
      [SENTINEL_UUID, prompt()], // present, but text does not contain the ref's quote
      [`${SENTINEL_UUID}-2`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-2`) })],
      [`${SENTINEL_UUID}-3`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-3`) })],
    ])
    const checks = verifyEvidenceRefs([claim], index)
    expect(allRefsVerified(checks)).toBe(false)
    const failure = checks[0]?.results[0]
    expect(failure?.ok).toBe(false)
    if (failure?.ok !== false) throw new Error('unreachable')
    expect(failure.reason).toBe('quote-not-found')
  })

  it('FAILS on whitespace-collapsed quotes — kills a future normalizing "improvement"', () => {
    const claim = asValidated(
      validClaim({
        evidence: [
          evidenceRef({ quote: 'a b' }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
        ],
      }),
    )
    const index = new Map([
      [SENTINEL_UUID, prompt({ text: 'prefix a  b suffix' })], // double space, ref has single space
      [`${SENTINEL_UUID}-2`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-2`) })],
      [`${SENTINEL_UUID}-3`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-3`) })],
    ])
    const checks = verifyEvidenceRefs([claim], index)
    expect(allRefsVerified(checks)).toBe(false)
    const failure = checks[0]?.results[0]
    expect(failure?.ok).toBe(false)
    if (failure?.ok !== false) throw new Error('unreachable')
    expect(failure.reason).toBe('quote-not-found')
  })

  it('FAILS with non-human-prompt, not dangling-uuid, when the ref cites a system record', () => {
    const claim = asValidated(
      validClaim({
        evidence: [
          evidenceRef({ promptUuid: asRecordUuid(SENTINEL_UUID) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
          evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
        ],
      }),
    )
    const index = new Map([
      [SENTINEL_UUID, prompt({ isHuman: false })],
      [`${SENTINEL_UUID}-2`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-2`) })],
      [`${SENTINEL_UUID}-3`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-3`) })],
    ])
    const checks = verifyEvidenceRefs([claim], index)
    const failure = checks[0]?.results[0]
    expect(failure?.ok).toBe(false)
    if (failure?.ok !== false) throw new Error('unreachable')
    expect(failure.reason).toBe('non-human-prompt')
  })

  it('distinguishes session-mismatch from project-mismatch and timestamp-mismatch', () => {
    const claimWith = (ref: EvidenceRef) =>
      asValidated(
        validClaim({
          evidence: [
            ref,
            evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-2`) }),
            evidenceRef({ promptUuid: asRecordUuid(`${SENTINEL_UUID}-3`) }),
          ],
        }),
      )
    const rest = new Map([
      [`${SENTINEL_UUID}-2`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-2`) })],
      [`${SENTINEL_UUID}-3`, prompt({ uuid: asRecordUuid(`${SENTINEL_UUID}-3`) })],
    ])

    const sessionMismatch = verifyEvidenceRefs(
      [claimWith(evidenceRef({ promptUuid: asRecordUuid(SENTINEL_UUID) }))],
      new Map([[SENTINEL_UUID, prompt({ sessionId: asSessionId('other-session') })], ...rest]),
    )
    const sf = sessionMismatch[0]?.results[0]
    if (sf?.ok !== false) throw new Error('unreachable')
    expect(sf.reason).toBe('session-mismatch')

    const projectMismatch = verifyEvidenceRefs(
      [claimWith(evidenceRef({ promptUuid: asRecordUuid(SENTINEL_UUID) }))],
      new Map([[SENTINEL_UUID, prompt({ projectDir: asProjectDir('other-project') })], ...rest]),
    )
    const pf = projectMismatch[0]?.results[0]
    if (pf?.ok !== false) throw new Error('unreachable')
    expect(pf.reason).toBe('project-mismatch')

    const timestampMismatch = verifyEvidenceRefs(
      [claimWith(evidenceRef({ promptUuid: asRecordUuid(SENTINEL_UUID) }))],
      new Map([[SENTINEL_UUID, prompt({ timestamp: '1999-01-01T00:00:00Z' })], ...rest]),
    )
    const tf = timestampMismatch[0]?.results[0]
    if (tf?.ok !== false) throw new Error('unreachable')
    expect(tf.reason).toBe('timestamp-mismatch')
  })
})

describe('buildReportModel', () => {
  it('with decoys: [] the merge is identity — every real claim appears in both passes', () => {
    const claim = asValidated(validClaim())
    const validated = validateClaims([{ category: 'standing-preferences', claims: [validClaim()] }])
    if (!validated.ok) throw new Error('fixture invalid')
    const model = buildReportModel(validated.categories, [], {
      revisionId: 1,
      asOf: '2026-08-01',
      extractorVersion: 'v1',
      payloadSha256: 'deadbeef',
      ratesVersion: 'rates-1',
    })
    expect(model.blind).toHaveLength(1)
    expect(model.open).toHaveLength(1)
    expect(model.blind[0]?.claim.id).toBe(claim.id)
    expect(model.header.decoysPresent).toBe(false)
  })

  /**
   * THE TOP-SIX CAP — criterion 7 says "for each of the TOP SIX measured
   * standing preferences, THE REPORT GIVES ...".
   *
   * This is not a cosmetic limit: the number of rendered claims IS the
   * denominator of the >=70%-true gate, so it decides how many false verdicts
   * the sheet can absorb (at six, one; at eight, two). An uncapped render was
   * shipping every qualifying claim, and NOTHING failed when the cap was
   * removed entirely — verified by mutation before this test was written.
   */
  it('renders at most MAX_RENDERED_CLAIMS, dropping the lowest-ranked, in BOTH passes', () => {
    const eight = Array.from({ length: 8 }, (_, i) => validClaim({ id: `rank-${String(i)}` }))
    const validated = validateClaims([{ category: 'standing-preferences', claims: eight }])
    if (!validated.ok) throw new Error('fixture invalid')
    const model = buildReportModel(validated.categories, [], {
      revisionId: 1,
      asOf: '2026-08-01',
      extractorVersion: 'v1',
      payloadSha256: 'deadbeef',
      ratesVersion: 'rates-1',
    })

    expect(MAX_RENDERED_CLAIMS).toBe(6)
    expect(model.blind).toHaveLength(MAX_RENDERED_CLAIMS)
    expect(model.open).toHaveLength(MAX_RENDERED_CLAIMS)

    // The claims kept are the FIRST six in the order the extractor ranked
    // them (sessions desc, projects desc, slug asc), not an arbitrary six.
    // Asserting the exact ids — rather than only the length — is what
    // distinguishes `slice(0, 6)` from `slice(2, 8)` or a filter.
    expect(model.open.map((pc) => pc.claim.id)).toEqual([
      'rank-0',
      'rank-1',
      'rank-2',
      'rank-3',
      'rank-4',
      'rank-5',
    ])
    // The dropped ones are absent from BOTH passes: a claim withheld from the
    // sheet but still scoreable blind would put the two passes on different
    // denominators.
    expect(model.blind.map((pc) => pc.claim.id)).not.toContain('rank-6')
    expect(model.open.map((pc) => pc.claim.id)).not.toContain('rank-7')
  })

  it('renders every claim when fewer than the cap qualify — emit fewer, never pad', () => {
    // The floor case, asserted explicitly. Without it, a mutant that always
    // rendered exactly six (padding, or slicing a longer list into place)
    // would pass the cap test above. The ruling is "fewer than six qualify ->
    // emit fewer, LOUDLY", because hard-failing creates pressure to pad the
    // catalogue with weak patterns and that corrupts the pre-registration.
    const three = Array.from({ length: 3 }, (_, i) => validClaim({ id: `only-${String(i)}` }))
    const validated = validateClaims([{ category: 'standing-preferences', claims: three }])
    if (!validated.ok) throw new Error('fixture invalid')
    const model = buildReportModel(validated.categories, [], {
      revisionId: 1,
      asOf: '2026-08-01',
      extractorVersion: 'v1',
      payloadSha256: 'deadbeef',
      ratesVersion: 'rates-1',
    })

    expect(model.open).toHaveLength(3)
    expect(model.blind).toHaveLength(3)
  })
})

/**
 * The decoy SEAM (RULING 1): not exercised in production at H2 — `decoys` is
 * always `[]` there — but the routing logic `mergeDecoys`/`passClaimBelongsTo`
 * defer to must already be correct for H3 to wire real decoys in additively.
 * Fabricates a `Decoy` by hand; no `decoyPass` special-casing.
 */
describe('mergeDecoys / passClaimBelongsTo — the H3 seam', () => {
  it('a polarity-inverted decoy routes to the BLIND pass only', () => {
    const real = asValidated(validClaim())
    const decoy = asValidatedDecoy({
      claim: validClaim({ id: 'decoy-polarity' }),
      kind: 'polarity-inverted',
      derivedFrom: real.id,
    })
    const merged = mergeDecoys([real], [decoy])
    expect(merged).toHaveLength(2)

    const decoyPassClaim = merged.find((pc) => pc.decoyKind === 'polarity-inverted')
    expect(decoyPassClaim).toBeDefined()
    if (decoyPassClaim === undefined) throw new Error('unreachable')
    expect(passClaimBelongsTo(decoyPassClaim, 'blind')).toBe(true)
    expect(passClaimBelongsTo(decoyPassClaim, 'open')).toBe(false)
  })

  it('a count-perturbed decoy routes to the OPEN pass only', () => {
    const real = asValidated(validClaim())
    const decoy = asValidatedDecoy({
      claim: validClaim({ id: 'decoy-count' }),
      kind: 'count-perturbed',
      derivedFrom: real.id,
    })
    const merged = mergeDecoys([real], [decoy])
    const decoyPassClaim = merged.find((pc) => pc.decoyKind === 'count-perturbed')
    if (decoyPassClaim === undefined) throw new Error('unreachable')
    expect(passClaimBelongsTo(decoyPassClaim, 'open')).toBe(true)
    expect(passClaimBelongsTo(decoyPassClaim, 'blind')).toBe(false)
  })

  it('a real (non-decoy) PassClaim belongs to both passes', () => {
    const real = asValidated(validClaim())
    const merged = mergeDecoys([real], [])
    const realPassClaim = merged[0]
    if (realPassClaim === undefined) throw new Error('unreachable')
    expect(passClaimBelongsTo(realPassClaim, 'blind')).toBe(true)
    expect(passClaimBelongsTo(realPassClaim, 'open')).toBe(true)
  })
})

/**
 * N3: `validateDecoys` is `mergeDecoys`'s ONLY legal source of
 * `ValidatedDecoy` — before this existed, `mergeDecoys` cast `Decoy['claim']`
 * to `ValidatedClaim` internally with nothing enforcing that the claim had
 * ever been checked. These tests exercise the gate directly, mirroring
 * `validateClaims`'s own whole-batch-refusal tests above.
 */
describe('validateDecoys — the second ValidatedClaim construction site, closed', () => {
  it('accepts a batch where every decoy claim is valid', () => {
    const result = validateDecoys([
      { claim: validClaim({ id: 'decoy-a' }), kind: 'polarity-inverted', derivedFrom: 'real-a' },
    ])
    expect(result.ok).toBe(true)
  })

  it('refuses the WHOLE batch when one decoy claim is invalid, printing every offender', () => {
    const good = validClaim({ id: 'decoy-good' })
    const bad = validClaim({ id: 'decoy-bad', falsifiedBy: '' })
    const result = validateDecoys([
      { claim: good, kind: 'polarity-inverted', derivedFrom: 'real-a' },
      { claim: bad, kind: 'count-perturbed', derivedFrom: 'real-b' },
    ])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]?.claimId).toBe('decoy-bad')
  })

  it('an empty decoy batch is trivially valid (the H2 production case)', () => {
    const result = validateDecoys([])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.decoys).toHaveLength(0)
  })
})
