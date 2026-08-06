import { describe, expect, it } from 'vitest'
import { renderStats } from '../../src/app/stats.ts'
import { RATES_VERSION } from '../../src/domain/tokens.ts'
import type { CorpusStats } from '../../src/store/types.ts'
import {
  admitStatsInput,
  type AdmittedStats,
  type RatesAdmittedStats,
  type StatsPayload,
} from '../../src/app/verify-stats-input.ts'

/**
 * `admitStatsInput` is the admission gate `corpus verify` runs on whatever
 * arrives over `ateam corpus stats --json | ateam corpus verify`'s pipe. Per
 * `bd memories test-blind-spot`: assert absolutely, not relatively, and a
 * green suite proves nothing about a test's ability to fail — every
 * assertion below pins an EXACT value, not just "truthy" or "not equal to
 * the wrong thing", and every scenario was run once with its production line
 * reverted to confirm it actually goes red.
 */

const READER_VERSION = '1.2.3'

const BASE_STATS: CorpusStats = {
  filesSeen: 2501,
  filesParsed: 597,
  // Strictly less than filesParsed: BASE_STATS models a store that has, at
  // some point, been scanned with --full — nested files were parsed in
  // addition to depth-1 ones. Picked deliberately unequal to `filesParsed`
  // so this file's default fixture exercises the nested case rather than
  // the equal one (a fixture where the two always match cannot distinguish
  // a correctly depth-scoped query from one that silently mirrors
  // `filesParsed`).
  filesParsedDepth1: 220,
  sessions: 597,
  projects: 40,
  totalUserRecords: 27831,
  humanPrompts: 1011,
  humanPromptRateDepth1: 0.0363,
  byModel: [
    {
      model: 'claude-opus-5',
      turns: 4821,
      usage: { input: 30566, output: 11150089, cacheCreation: 64204319, cacheRead: 4167860540 },
      billableEquivalent: 4_500_000_000,
    },
  ],
  ratesVersion: RATES_VERSION,
  unknownTypeCounts: { 'ai-title': 12 },
  anomalyCounts: {
    'corrupt-line': 3,
    'unknown-record-type': 0,
    'schema-mismatch': 2,
    'missing-leaf': 0,
    'orphan-record': 0,
    cycle: 0,
    'duplicate-uuid': 0,
    'unexpected-depth': 1,
    'multiple-session-ids': 0,
    'cross-file-uuid': 0,
  },
  rejectionsByField: [{ field: 'message.role', count: 2 }],
  branchStats: {
    sessionsWithBranches: 14,
    abandonedPrompts: 6,
    finalPathPrompts: 591,
  },
  lastScanRunId: 42,
  lastScanFinishedAt: '2026-08-04T12:00:00.000Z',
  // Clean store by default (`ateam-2y8`).
  unfinishedScanRuns: 0,
}

/** Builds a real `corpus stats --json` payload the way the CLI actually does. */
function realJson(stats: CorpusStats = BASE_STATS, readerVersion = READER_VERSION): string {
  return renderStats(stats, 'json', { readerVersion })
}

describe('admitStatsInput', () => {
  // Test 1: the highest-value test in this file. It proves the schema tracks
  // the REAL producer (`renderStats`'s `renderJson` branch) rather than a
  // guess about its shape — if `stats.ts` ever adds, renames, or retypes a
  // field, this is the test that notices, not a hand-rolled JSON.stringify
  // literal that would happily drift alongside a schema written from the
  // same misunderstanding.
  //
  // MUTATION: changed `if (!envelopeResult.success)` to `if (false)` (forcing
  // stage 2 to always run) — this test stayed GREEN, because a well-formed
  // payload passes the body schema regardless of which stage ran first. The
  // mutation that DOES catch this test is reverting the final `{ ok: true,
  // stats: ... }` return to `{ ok: false, kind: 'invalid-body', detail: '' }`
  // — confirmed RED, restored.
  it('admits a well-formed payload from a matching version', () => {
    const json = realJson()
    const result = admitStatsInput(json, READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: asserted ok above')
    expect(result.stats.readerVersion).toBe(READER_VERSION)
    expect(result.stats.ratesVersion).toBe(RATES_VERSION)
    expect(result.stats.filesSeen).toBe(2501)
    expect(result.stats.filesParsed).toBe(597)
    expect(result.stats.filesParsedDepth1).toBe(220)
    expect(result.stats.filesSeenToParsedRatio).toBeCloseTo(2501 / 597)
    expect(result.stats.sessions).toBe(597)
    expect(result.stats.projects).toBe(40)
    expect(result.stats.totalUserRecords).toBe(27831)
    expect(result.stats.humanPrompts).toBe(1011)
    expect(result.stats.humanPromptRateDepth1).toBeCloseTo(0.0363)
    expect(result.stats.lastScanRunId).toBe(42)
    expect(result.stats.lastScanFinishedAt).toBe('2026-08-04T12:00:00.000Z')
    expect(result.stats.byModel).toEqual([
      {
        model: 'claude-opus-5',
        turns: 4821,
        usage: { input: 30566, output: 11150089, cacheCreation: 64204319, cacheRead: 4167860540 },
        billableEquivalent: 4_500_000_000,
      },
    ])
    expect(result.stats.branchStats).toEqual({
      sessionsWithBranches: 14,
      abandonedPrompts: 6,
      finalPathPrompts: 591,
    })
    expect(result.stats.anomalyCounts).toEqual({
      'corrupt-line': 3,
      'unknown-record-type': 0,
      'schema-mismatch': 2,
      'missing-leaf': 0,
      'orphan-record': 0,
      cycle: 0,
      'duplicate-uuid': 0,
      'unexpected-depth': 1,
      'multiple-session-ids': 0,
      'cross-file-uuid': 0,
    })
    expect(result.stats.rejectionsByField).toEqual([{ field: 'message.role', count: 2 }])
    expect(result.stats.unknownTypeCounts).toEqual({ 'ai-title': 12 })
  })

  // Test 2.
  //
  // MUTATION: changed `catch (err) {` body to `return { ok: true, stats: {} as AdmittedStats }`
  // — RED (the `kind` assertion failed, receiving `undefined` where
  // `'unparseable'` was expected). Restored.
  it('reports non-JSON input as unparseable, without throwing', () => {
    expect(() => admitStatsInput('{not json', READER_VERSION, RATES_VERSION)).not.toThrow()

    const result = admitStatsInput('{not json', READER_VERSION, RATES_VERSION)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('unparseable')
  })

  // Test 3. Valid JSON, valid-enough envelope-wise even ({} has neither
  // field, so it fails the ENVELOPE stage) — the point is that this is a
  // DIFFERENT `kind` than test 2's actual non-JSON, which is the exact
  // distinction the spec (line 350) requires diagnostics to make.
  //
  // MUTATION: changed the envelope failure branch's `kind: 'invalid-body'`
  // to `kind: 'unparseable'` — RED (`toBe('invalid-body')` received
  // `'unparseable'`). Restored.
  it('reports valid JSON that is not stats-shaped as invalid-body, not unparseable', () => {
    const result = admitStatsInput('{"hello":1}', READER_VERSION, RATES_VERSION)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('invalid-body')
  })

  // Test 4.
  //
  // MUTATION: changed `actualReaderVersion !== expectedReaderVersion` to
  // `actualReaderVersion === expectedReaderVersion` — RED. Inverting the
  // gate breaks admission for every MATCHING-version payload too (it now
  // reports `version-mismatch` for a match and admits a real mismatch), so
  // this mutation cascades beyond test 4 alone — tests 1, 6, 7, and the
  // brand proof all went red as well, since each depends on a matching
  // version actually being admitted. Restored.
  it('reports a readerVersion mismatch, carrying both version strings', () => {
    const json = realJson(BASE_STATS, '9.9.9')
    const result = admitStatsInput(json, READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('version-mismatch')
    if (result.kind !== 'version-mismatch') throw new Error('unreachable: asserted kind above')
    expect(result.expectedReaderVersion).toBe(READER_VERSION)
    expect(result.actualReaderVersion).toBe('9.9.9')
    expect(result.expectedRatesVersion).toBe(RATES_VERSION)
    expect(result.actualRatesVersion).toBe(RATES_VERSION)
  })

  // Test 5: proves stage separation. A valid envelope (matching
  // readerVersion) paired with a body that is missing/garbage everywhere
  // else must be reported as `invalid-body`, NOT `version-mismatch` — the
  // version check has to have already passed for the body stage to run at
  // all, and this is the test that would fail if the two stages were
  // collapsed or reordered.
  //
  // MUTATION: changed stage 2 to run `Envelope.safeParse` again instead of
  // `StatsBody.safeParse` — RED (`result.ok` received `true`: the garbage
  // body fields are all extra/unknown to `Envelope`'s `looseObject`, which
  // ignores them and "succeeds" vacuously). Test 7 (negative `filesSeen`)
  // went red the same way, for the same reason — both depend on the body
  // stage actually running `StatsBody`. Restored.
  it('separates envelope success from body failure, still reporting the matched versions', () => {
    const garbage = JSON.stringify({
      readerVersion: READER_VERSION,
      ratesVersion: RATES_VERSION,
      filesSeen: 'not-a-number',
    })
    const result = admitStatsInput(garbage, READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('invalid-body')
    if (result.kind !== 'invalid-body') throw new Error('unreachable: asserted kind above')
    expect(result.detail.length).toBeGreaterThan(0)
  })

  // Test 6: forward compatibility. `looseObject` throughout means an extra
  // field a NEWER producer added must not cause rejection.
  //
  // Zod v4's PLAIN `z.object` is not equivalent to v3's `.strict()` — it
  // silently STRIPS unknown keys rather than rejecting them (verified: a
  // plain `z.object` against `{a:'x', b:'extra'}` returns `success: true`
  // with `b` dropped). So the mutation that actually threatens `looseObject`
  // here is `z.strictObject`, not `z.object` — and the `result.ok` assertion
  // alone cannot distinguish "admitted with the field silently dropped" from
  // "admitted with the field intact", which is why this also asserts the
  // extra field's VALUE survived, not just that admission succeeded.
  //
  // MUTATION: changed `z.looseObject` to `z.strictObject` in `StatsBody` —
  // RED (`result.ok` received `false`; `kind` was `'invalid-body'`, naming
  // the unrecognized key). Restored.
  it('admits a payload carrying an extra unknown field, with its value intact', () => {
    const parsed: unknown = JSON.parse(realJson())
    const withExtra = JSON.stringify({
      ...(parsed as Record<string, unknown>),
      futureField: 'from-a-newer-binary',
    })
    const result = admitStatsInput(withExtra, READER_VERSION, RATES_VERSION)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: asserted ok above')
    expect((result.stats as unknown as Record<string, unknown>).futureField).toBe(
      'from-a-newer-binary',
    )
  })

  // Test 7: field-level tightness. `looseObject` forgives unknown fields but
  // must not forgive a value that violates a field-level constraint —
  // `filesSeen` must be a nonnegative integer.
  //
  // MUTATION: changed `NonNegativeInt` (`z.number().int().nonnegative()`) to
  // plain `z.number()` for `filesSeen` in `StatsBody` — RED (`result.ok`
  // received `true` for a payload with `filesSeen: -1`). Restored.
  it('rejects a negative filesSeen', () => {
    const parsed = JSON.parse(realJson()) as Record<string, unknown>
    const negative = JSON.stringify({ ...parsed, filesSeen: -1 })
    const result = admitStatsInput(negative, READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('invalid-body')
  })

  // Same tightness, for `filesParsedDepth1` specifically — added alongside
  // the field itself (ateam-cim.36) rather than assumed to inherit
  // `NonNegativeInt`'s coverage from the field above.
  it('rejects a negative filesParsedDepth1', () => {
    const parsed = JSON.parse(realJson()) as Record<string, unknown>
    const negative = JSON.stringify({ ...parsed, filesParsedDepth1: -1 })
    const result = admitStatsInput(negative, READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable: asserted !ok above')
    expect(result.kind).toBe('invalid-body')
  })

  // The other pinned inhabitant: filesParsedDepth1 EQUAL to filesParsed (a
  // store nothing below depth 1 has ever been parsed into). BASE_STATS above
  // pins the nested (strictly-less) case; this pins the non-nested one, so
  // neither case is left to accident.
  it('admits filesParsedDepth1 equal to filesParsed for a depth-1-only store', () => {
    const depth1Only: CorpusStats = { ...BASE_STATS, filesParsed: 597, filesParsedDepth1: 597 }
    const result = admitStatsInput(realJson(depth1Only), READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: asserted ok above')
    expect(result.stats.filesParsedDepth1).toBe(597)
    expect(result.stats.filesParsedDepth1).toBe(result.stats.filesParsed)
  })

  // Test 8: the brand proofs. Both directions are compile-time-only and
  // proven with `@ts-expect-error`, not `expect()` — a runtime assertion
  // cannot observe a type error, and these exist to prove the ERROR fires,
  // not to prove some runtime behavior.
  it('brand proofs (compile-time only — failure is a red build, not a red assertion)', () => {
    const result = admitStatsInput(realJson(), READER_VERSION, RATES_VERSION)
    if (!result.ok) throw new Error('unreachable: this payload is well-formed')

    // (a) A raw parsed `StatsPayload` — NOT run through `admitStatsInput`'s
    // version comparison — must not be assignable where `AdmittedStats` is
    // required. Using `result.stats` directly would trivially satisfy the
    // target type, so this constructs an UNBRANDED value of the same shape
    // instead, standing in for "some other code path parsed the body but
    // never compared versions".
    const unbranded: StatsPayload = result.stats
    function takesAdmitted(stats: AdmittedStats): AdmittedStats {
      return stats
    }
    // @ts-expect-error -- a plain StatsPayload is not an AdmittedStats; the
    // version comparison must run to mint the brand, and this line is the
    // proof that skipping it does not typecheck.
    takesAdmitted(unbranded)

    // (b) A hand-forged object literal that merely CLAIMS the brand (via a
    // type assertion written as a literal annotation, not `as`) must also
    // fail — the brand's private `unique symbol` key cannot be supplied by
    // any object literal, so no amount of copying `result.stats`'s shape by
    // hand can forge it.
    // @ts-expect-error -- object literals cannot supply the `unique symbol`
    // brand key; only the cast inside `admitStatsInput`, immediately below
    // its version-match check, can mint an `AdmittedStats`.
    const forged: AdmittedStats = { ...unbranded }
    void forged
  })

  // The RATES brand. Its whole purpose is to convert the RATESVERSION RULING
  // — "a rates skew invalidates billableEquivalent and nothing else, so the
  // rates-dependent checks must scope around it" — from an obligation a
  // future check can forget into one it cannot compile without honouring.
  // A `ratesVersionMatches: boolean` would not do this: nothing forces a
  // check to read a boolean, and the check that forgets still builds.
  it('withholds ratesStats on a rates skew while still admitting the payload', () => {
    // A payload whose readerVersion matches but whose ratesVersion does not.
    // The mismatch is induced through the EXPECTED argument rather than by
    // hand-editing the JSON, because `renderJson` stamps `RATES_VERSION`
    // itself — so this is the same skew an operator gets by piping from a
    // binary built against a different rate table.
    const result = admitStatsInput(realJson(), READER_VERSION, 'rates-from-another-build')

    // Absolutely first: the payload IS admitted. If this regressed to a
    // refusal, the assertion below would still "pass" vacuously by never
    // being reached under a thrown error, and the RULING would have been
    // silently reversed into the whole-payload refusal it argues against.
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: a rates skew must NOT refuse the payload')

    // The count checks keep their input...
    expect(result.stats.filesSeen).toBe(BASE_STATS.filesSeen)
    // ...and the rates-dependent ones have none.
    expect(result.ratesStats).toBeUndefined()
  })

  it('mints ratesStats when both versions match', () => {
    const result = admitStatsInput(realJson(), READER_VERSION, RATES_VERSION)

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: asserted ok above')

    // Non-degenerate before relative: prove it is a real payload, not merely
    // "defined". A `ratesStats` that was present but empty would satisfy a
    // bare `toBeDefined()` while carrying nothing a check could use.
    expect(result.ratesStats).toBeDefined()
    expect(result.ratesStats?.filesSeen).toBe(BASE_STATS.filesSeen)
    // Same object, two brands — the narrowing is a type-level fact, not a
    // copy. A future edit that cloned the payload here would silently double
    // the memory of every verify run over a 1.2GB corpus's stats.
    expect(result.ratesStats).toBe(result.stats)
  })

  // The NULL inhabitants. Every other test in this file sends a payload from
  // a store that has scanned — `BASE_STATS` pins `lastScanRunId: 42`, a real
  // timestamp, and `filesParsed: 597`, so all three nullable fields arrive
  // non-null and their `.nullable()` is never exercised. That is the
  // recorded nullable blind spot in mirror image: the rule as written says
  // to pin a non-null value, and doing ONLY that leaves `.nullable()`,
  // `.optional()`, and a plain non-nullable schema indistinguishable —
  // measured, `.nullable()` → `.optional()` on `lastScanRunId` passed 11/11.
  //
  // The payload this test sends is not exotic. It is what a FRESH store
  // emits, so rejecting it would break the first thing a new operator tries:
  // scan nothing, pipe stats into verify. The failure would read as a
  // producer defect that does not exist.
  it('admits a never-scanned store, whose fence and ratio fields are all null', () => {
    const neverScanned: CorpusStats = {
      ...BASE_STATS,
      // `filesParsed: 0` is what makes `renderJson` emit a null ratio (see
      // its `stats.filesParsed === 0 ? null : ...`), so this is the real
      // producer's null, not one hand-written into a JSON literal.
      filesParsed: 0,
      // A store that never scanned parsed nothing at any depth either.
      filesParsedDepth1: 0,
      lastScanRunId: null,
      lastScanFinishedAt: null,
    }
    const json = realJson(neverScanned)

    // Absolutely first: prove the producer actually emitted nulls, before
    // asserting anything about how the gate treats them. Without this, a
    // `renderJson` that silently stopped emitting these keys would leave the
    // admission assertion below passing for the wrong reason.
    const emitted = JSON.parse(json) as Record<string, unknown>
    expect(emitted.lastScanRunId).toBeNull()
    expect(emitted.lastScanFinishedAt).toBeNull()
    expect(emitted.filesSeenToParsedRatio).toBeNull()

    const result = admitStatsInput(json, READER_VERSION, RATES_VERSION)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable: a never-scanned store is a valid payload')
    expect(result.stats.lastScanRunId).toBeNull()
    expect(result.stats.filesSeenToParsedRatio).toBeNull()
  })

  it('a rates-dependent check cannot be handed a rates-skewed payload', () => {
    const skewed = admitStatsInput(realJson(), READER_VERSION, 'rates-from-another-build')
    expect(skewed.ok).toBe(true)
    if (!skewed.ok) throw new Error('unreachable: asserted ok above')

    // Stands in for W3a's `token-sums` / `cache-read-ratio` checks, which
    // read `billableEquivalent` and are therefore meaningless under a rate
    // table this binary does not share.
    function takesRatesAdmitted(stats: RatesAdmittedStats): number {
      return stats.filesSeen
    }

    // @ts-expect-error -- `AdmittedStats` is not a `RatesAdmittedStats`. This
    // line is the entire point of the second brand: passing a payload whose
    // rate table was never compared is a COMPILE error at the only checks it
    // could mislead, not a runtime judgement each of them must remember.
    takesRatesAdmitted(skewed.stats)
  })
})
