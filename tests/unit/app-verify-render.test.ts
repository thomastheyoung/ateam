import { describe, expect, it } from 'vitest'
import { renderVerify } from '../../src/app/verify-render.ts'
import {
  CHECK_SPECS,
  type CheckId,
  type CheckOutcome,
  type VerifyReport,
} from '../../src/app/verify-types.ts'

/**
 * Hand-built `VerifyReport` literals only. NO database, NO filesystem —
 * `renderVerify` is pure, per its own doc comment, and these tests exist to
 * prove that purity is exploitable: every scenario below is a literal, not a
 * fixture read off disk. Mirrors `tests/unit/app-stats.test.ts`'s style.
 */

const READER_VERSION = '3.2.0-wave3b'
const RATES_VERSION = 'rates-2026-08'

/** One passing outcome per Measurement variant, keyed by the CheckId that spec-wise produces that shape. */
const ALL_PASS_CHECKS: Readonly<Record<CheckId, CheckOutcome>> = {
  'find-agreement-files': {
    status: 'pass',
    measurement: { kind: 'relative', observed: 2501, reference: 2498, toleranceFraction: 0.01 },
  },
  'find-agreement-sessions': {
    status: 'pass',
    measurement: { kind: 'exact', observed: 597, reference: 597 },
  },
  'find-agreement-projects': {
    status: 'pass',
    measurement: { kind: 'relative', observed: 40, reference: 40, toleranceFraction: 0.01 },
  },
  'human-rate-band': {
    status: 'pass',
    measurement: { kind: 'band', value: 0.0363, lo: 0.02, hi: 0.08 },
  },
  'independent-filter': {
    status: 'pass',
    measurement: {
      kind: 'setDifference',
      countA: 1011,
      countB: 1011,
      missingFromA: [],
      missingFromACount: 0,
      missingFromB: [],
      missingFromBCount: 0,
    },
  },
  'token-sums': {
    status: 'pass',
    measurement: { kind: 'exact', observed: 4_500_000_000, reference: 4_500_000_000 },
  },
  'branch-liveness': {
    status: 'pass',
    measurement: { kind: 'threshold', value: 214, bound: 0, comparator: '>' },
  },
  'cache-read-ratio': {
    status: 'pass',
    measurement: { kind: 'threshold', value: 4167860540, bound: 30566, comparator: '>' },
  },
  'schema-rejection-rate': {
    status: 'pass',
    measurement: { kind: 'threshold', value: 0.0004, bound: 0.001, comparator: '<' },
  },
  'double-scan-identity': {
    status: 'pass',
    measurement: { kind: 'exact', observed: 597, reference: 597 },
  },
}

function allPassReport(overrides: Partial<Record<CheckId, CheckOutcome>> = {}): VerifyReport {
  return {
    readerVersion: READER_VERSION,
    ratesVersion: RATES_VERSION,
    invalidity: [],
    checks: { ...ALL_PASS_CHECKS, ...overrides },
  }
}

describe('renderVerify — failing report exact text (highest-value test)', () => {
  it('asserts the real string for a FAIL outcome, not just the presence of the word FAIL', () => {
    const report = allPassReport({
      'human-rate-band': {
        status: 'fail',
        measurement: { kind: 'band', value: 0.27, lo: 0.02, hi: 0.08 },
        diagnosis: 'human-prompt share is 27.00%, far above the [2.00%, 8.00%] band',
        likelyCause: 'filtering on type === "user" alone, without promptSource/origin.kind',
      },
    })

    const text = renderVerify(report, 'text')

    const expectedBlock =
      '  [INDEPENDENT] FAIL      Human-prompt share of depth-1 user records within [2%, 8%]\n' +
      '                          value 27.00% within band [2.00%, 8.00%]\n' +
      '                          diagnosis: human-prompt share is 27.00%, far above the [2.00%, 8.00%] band\n' +
      '                          likely cause: filtering on type === "user" alone, without promptSource/origin.kind'

    expect(text).toContain(expectedBlock)

    // Mutation check 1: reverting renderCheckBlock's 'fail' case to reuse the
    // 'pass' case's two-line block (dropping diagnosis/likelyCause) must make
    // this fail. Verified manually: with those two lines/pushes removed,
    // expectedBlock (asserted above) no longer appears in the output, and
    // this test goes red. Restored afterward; see the task report for the
    // recorded RED/GREEN result.
  })
})

describe('renderVerify — indeterminate is never confusable with pass', () => {
  it('renders UNCOMPUTABLE, not PASS or FAIL, with both reason and missing shown', () => {
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'indeterminate',
        reason: 'stats snapshot came from a --full scan with no per-line rejection counts',
        missing: 'parsed-line denominator for schema-rejection-rate',
      },
    })

    const text = renderVerify(report, 'text')

    expect(text).toContain('UNCOMPUTABLE')
    expect(text).toContain(
      'reason: stats snapshot came from a --full scan with no per-line rejection counts',
    )
    expect(text).toContain('missing: parsed-line denominator for schema-rejection-rate')

    // Never rendered as a pass for this check specifically.
    const schemaLineIdx = text.indexOf('Schema-rejection rate')
    expect(schemaLineIdx).toBeGreaterThanOrEqual(0)
    const schemaBlock = text.slice(schemaLineIdx - 40, schemaLineIdx + 200)
    expect(schemaBlock).not.toMatch(/\bPASS\b/)
    expect(schemaBlock).not.toMatch(/\bFAIL\b/)

    // Summary must not count it as passed.
    expect(text).toMatch(/Summary: 9 passed, 0 failed, 1 uncomputable/)

    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as {
      checks: Record<string, { status: string }>
      summary: { passed: number; uncomputable: number }
    }
    expect(parsed.checks['schema-rejection-rate']?.status).toBe('indeterminate')
    expect(parsed.summary.passed).toBe(9)
    expect(parsed.summary.uncomputable).toBe(1)
  })

  it('mutation check 2: an indeterminate rendered via the pass branch must fail this test', () => {
    // Simulates the mutation by hand: if renderCheckBlock's switch collapsed
    // 'indeterminate' into 'pass' (reusing the PASS label and dropping
    // reason/missing), the assertions below would fail. Verified manually
    // against a temporarily mutated copy of verify-render.ts; restored.
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'indeterminate',
        reason: 'no per-line rejection counts in this snapshot',
        missing: 'parsed-line denominator',
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toMatch(/UNCOMPUTABLE\s+Schema-rejection rate/)
    expect(text).not.toMatch(/PASS\s+Schema-rejection rate/)
  })
})

describe('renderVerify — every kind label appears', () => {
  it('renders INDEPENDENT, SELF-ASSERT, MIXED, and REPORTED for a report exercising all four', () => {
    // ALL_PASS_CHECKS already covers every kind across its ten entries:
    // independent (5), self-assert (3: find-agreement-sessions,
    // branch-liveness, double-scan-identity), mixed (1: schema-rejection-rate),
    // reported (1: cache-read-ratio).
    const report = allPassReport()
    const text = renderVerify(report, 'text')

    expect(text).toContain('[INDEPENDENT]')
    expect(text).toContain('[SELF-ASSERT]')
    expect(text).toContain('[MIXED]')
    expect(text).toContain('[REPORTED]')
  })

  it('mutation check 3: dropping the kind tag from renderCheckBlock must fail this test', () => {
    // Verified manually: removing `kindTag` from the pushed line collapses
    // all four assertions above to failures. Restored afterward.
    const report = allPassReport()
    const text = renderVerify(report, 'text')
    for (const tag of ['[INDEPENDENT]', '[SELF-ASSERT]', '[MIXED]', '[REPORTED]']) {
      expect(text).toContain(tag)
    }
  })
})

describe('renderVerify — JSON canonical byte-identity', () => {
  it('two renders of the same report produce byte-identical JSON', () => {
    const report = allPassReport()
    const first = renderVerify(report, 'json')
    const second = renderVerify(report, 'json')
    expect(first).toBe(second)
  })

  it('mutation check 4: a nanosecond clock read injected into renderJson must fail this test', () => {
    // Mutation-tested by hand: adding `renderedAtNanos:
    // process.hrtime.bigint().toString()` to renderJson's object literal
    // made both calls below disagree (hrtime's nanosecond resolution
    // differs between the two calls even within one test), turning this RED.
    // Reverted afterward; see the task report for the exact RED output.
    const report = allPassReport()
    const first = renderVerify(report, 'json')
    const second = renderVerify(report, 'json')
    expect(first).toBe(second)
  })
})

describe('renderVerify — JSON round-trips', () => {
  it('parses, and every check verdict survives', () => {
    const report = allPassReport({
      'find-agreement-files': {
        status: 'fail',
        measurement: { kind: 'relative', observed: 2000, reference: 2498, toleranceFraction: 0.01 },
        diagnosis: 'observed 2000 vs reference 2498, outside ±1%',
        likelyCause: 'missed files, wrong glob depth',
      },
    })
    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as { checks: Record<string, CheckOutcome> }

    expect(parsed.checks['find-agreement-files']?.status).toBe('fail')
    expect(parsed.checks['human-rate-band']?.status).toBe('pass')
    for (const id of Object.keys(ALL_PASS_CHECKS)) {
      expect(parsed.checks[id]).toBeDefined()
    }
  })

  it('mutation check 5: omitting a check from the JSON checks map must fail this test', () => {
    // Mutation-tested by hand: replacing `checks: report.checks,` with
    // `checks: {}` in renderJson made this assertion go RED (empty array vs
    // the ten expected ids). Reverted afterward.
    const report = allPassReport()
    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as { checks: Record<string, unknown> }
    expect(Object.keys(parsed.checks).sort()).toEqual(
      (Object.keys(ALL_PASS_CHECKS) as CheckId[]).sort(),
    )
  })
})

describe('renderVerify — Measurement variants', () => {
  it('renders "band"', () => {
    const report = allPassReport({
      'human-rate-band': {
        status: 'pass',
        measurement: { kind: 'band', value: 0.0363, lo: 0.02, hi: 0.08 },
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toContain('value 3.63% within band [2.00%, 8.00%]')
  })

  it('renders "relative"', () => {
    const report = allPassReport({
      'find-agreement-files': {
        status: 'pass',
        measurement: { kind: 'relative', observed: 2501, reference: 2498, toleranceFraction: 0.01 },
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toContain('observed 2,501 vs reference 2,498 (tolerance 1.00% = ±25)')
  })

  it('renders "exact"', () => {
    const report = allPassReport({
      'find-agreement-sessions': {
        status: 'pass',
        measurement: { kind: 'exact', observed: 597, reference: 597 },
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toContain('observed 597 vs reference 597 (must match exactly)')
  })

  it('renders "threshold"', () => {
    const report = allPassReport({
      'branch-liveness': {
        status: 'pass',
        measurement: { kind: 'threshold', value: 214, bound: 0, comparator: '>' },
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toContain('value 214 > bound 0')
  })

  it('renders a fractional threshold rate without truncating it to zero', () => {
    // The bug this pins: `fmt` is `stats.ts`'s integer-count formatter, and
    // bare `toLocaleString('en-US')` renders 0.0004 as "0". Every value
    // `stats.ts` hands it is an integer count (`billableEquivalent` is
    // Math.round-ed at its call site), so the hazard is invisible there and
    // arrives only when the helper is reused for a RATE.
    //
    // Rendered as "0", check 7's evidence line would read
    // `value 0 < bound 0.001` — a fabricated "confirmed zero" standing in for
    // a real measured rate, which is exactly the confusion `anomalyMeasured`
    // exists to prevent, reintroduced through a formatter.
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'pass',
        measurement: { kind: 'threshold', value: 0.0004, bound: 0.001, comparator: '<' },
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).toContain('value 0.0004 < bound 0.001')
    // The assertion that would catch a regression to `fmt`: the truncated
    // form must not appear. Asserted as the exact rendered phrase rather than
    // as `not.toContain('0')`, which every line with a digit would trip.
    expect(text).not.toContain('value 0 < bound')
  })

  it('states the relation in words when a value rounds into its own bound', () => {
    // 0.00099995 is genuinely BELOW 0.001 — a correct PASS — but the two
    // first differ at the eighth significant digit, so at any fixed precision
    // they render identically. Without a qualifier the evidence line reads
    // `value 0.001 < bound 0.001 ... PASS`, and a reader cannot tell whether
    // the verdict or the number is the one to trust.
    //
    // Escalating precision does not fix this: for ANY digit count there is a
    // value close enough to collide, so each escalation only relocates the
    // problem while making the common case harder to read. The verdict is
    // computed upstream from the real numbers, so stating the relation in
    // words is both always true and the only stable answer.
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'pass',
        measurement: { kind: 'threshold', value: 0.00099995, bound: 0.001, comparator: '<' },
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).toContain('value is below the bound')
    expect(text).toContain('round alike at this precision')
  })

  it('qualifies when the two render as the same number in DIFFERENT formats', () => {
    // The asymmetric-format escape the first version of the guard missed.
    // 0.999999 takes `fmtThresholdNumber`'s `|n| < 1` path and renders "1.0";
    // the integer bound 1 takes the integer path and renders "1". Different
    // STRINGS, identical number to a reader — so a string-equality guard sees
    // no collision and prints `value 1.0 < bound 1`, digits asserting
    // equality beside a comparator asserting strict inequality.
    //
    // Comparing the two rendered forms as NUMBERS is what makes the guard
    // test what it means rather than which formatting branch each took.
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'pass',
        measurement: { kind: 'threshold', value: 0.999999, bound: 1, comparator: '<' },
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).toContain('value is below the bound')
  })

  it('renders a sub-0.01% rate without fabricating 0.00%', () => {
    // `fmtPercent`'s hardcoded `.toFixed(2)` is the same fabricated-zero
    // defect as `fmt(0.0004)` -> "0", one call site away and untouched by
    // that fix. It matters here specifically: `human-rate-band` failing LOW
    // is an expected outcome (a filter matching too little), so a real rate
    // of 0.004% appearing as "0.00%" would print a confirmed zero next to a
    // FAIL whose whole content is that the rate was measured and was small.
    const report = allPassReport({
      'human-rate-band': {
        status: 'fail',
        measurement: { kind: 'band', value: 0.00004, lo: 0.02, hi: 0.08 },
        diagnosis: 'human-prompt share is far below the band',
        likelyCause: 'the filter matched almost nothing',
      },
    })
    const text = renderVerify(report, 'text')

    // 0.00004 as a percentage is 0.004% — the loop stops at the first
    // precision that renders non-zero, which is three decimals here.
    expect(text).toContain('value 0.004% within band')
    expect(text).not.toContain('value 0.00% within band')
  })

  it('renders a genuine zero rate as 0.00%, not as extra digits', () => {
    // BOTH inhabitants: the precision-growing loop must not turn a real zero
    // into "0.000000000000%" or an exponential. A measured zero is a normal,
    // readable result and should look like one.
    const report = allPassReport({
      'human-rate-band': {
        status: 'fail',
        measurement: { kind: 'band', value: 0, lo: 0.02, hi: 0.08 },
        diagnosis: 'no human prompts found at all',
        likelyCause: 'the filter matched nothing',
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).toContain('value 0.00% within band [2.00%, 8.00%]')
  })

  it('renders a fractional relative tolerance without collapsing it to ±0', () => {
    // 1% of the real corpus's ~40 projects is ±0.4. `Math.round` renders
    // "±0", stating that NO deviation is permitted while the check permits
    // some — in the same line a reader uses to check the verdict by hand.
    const report = allPassReport({
      'find-agreement-projects': {
        status: 'pass',
        measurement: { kind: 'relative', observed: 40, reference: 40, toleranceFraction: 0.01 },
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).toContain('±0.4')
    expect(text).not.toContain('±0)')
  })

  it('adds no qualifier when the numbers render distinguishably', () => {
    // The BOTH-INHABITANTS half of the test above: a qualifier that appeared
    // on every threshold row would be noise, and one that never appeared
    // would be dead code. Neither is detectable from the collision case alone.
    const report = allPassReport({
      'schema-rejection-rate': {
        status: 'pass',
        measurement: { kind: 'threshold', value: 0.0004, bound: 0.001, comparator: '<' },
      },
    })
    const text = renderVerify(report, 'text')

    expect(text).not.toContain('round alike at this precision')
  })

  it('renders "setDifference" with samples below the bound', () => {
    const report = allPassReport({
      'independent-filter': {
        status: 'fail',
        measurement: {
          kind: 'setDifference',
          countA: 1011,
          countB: 1008,
          missingFromA: ['uuid-b1', 'uuid-b2'],
          missingFromACount: 2,
          missingFromB: ['uuid-a1'],
          missingFromBCount: 1,
        },
        diagnosis: '3 records disagree between the independent filter and production',
        likelyCause: 'a Zod .default() silently rewriting a field before the filter sees it',
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toContain('countA 1,011, countB 1,008')
    expect(text).toContain('missingFromB 1: [uuid-a1]')
    expect(text).toContain('missingFromA 2: [uuid-b1, uuid-b2]')
  })
})

describe('renderVerify — setDifference elision', () => {
  it('a setDifference with more samples than the bound elides the rest and says how many', () => {
    // `SetDifferenceMeasurement`'s own doc comment (verify-types.ts) says the
    // producer caps `missingFromB`/`missingFromA` at ten entries — but
    // `renderSetDifferenceSide` treats that as a contract to VERIFY, not
    // trust blindly (same posture as stats.ts's densifyAnomalyCounts). This
    // fixture deliberately supplies FIFTEEN sample entries against a bound of
    // ten, so the render-time `.slice(0, 10)` has something real to clip —
    // with exactly ten supplied (matching the producer's contract), a
    // renderer that forgot to slice at all would produce byte-identical
    // output to one that slices correctly, and this test would not be able
    // to tell them apart.
    const missingFromB = Array.from({ length: 15 }, (_, i) => `uuid-b${String(i)}`)
    const report = allPassReport({
      'independent-filter': {
        status: 'fail',
        measurement: {
          kind: 'setDifference',
          countA: 900,
          countB: 0,
          missingFromA: [],
          missingFromACount: 0,
          missingFromB,
          missingFromBCount: 900,
        },
        diagnosis: '900 records present in production, absent from the independent filter',
        likelyCause: 'a broken filter disagreeing on the majority of records',
      },
    })
    const text = renderVerify(report, 'text')

    // Only the first ten sample ids render inline, never all fifteen supplied
    // or the true count of 900.
    const expectedShown = missingFromB.slice(0, 10)
    expect(text).toContain(`missingFromB 900: [${expectedShown.join(', ')}] (+890 more, elided)`)
    // Entries eleven through fifteen of the OVERSIZED sample must not leak
    // into the rendered text — this is what a missing/broken slice would fail.
    expect(text).not.toContain('uuid-b10')
    expect(text).not.toContain('uuid-b14')

    // missingFromA (empty, count 0) has no elision note.
    expect(text).toContain('missingFromA 0: [(none)]')
  })

  it('mutation check 6: printing the full missingFromB array (no bound) must fail this test', () => {
    // Mutation-tested by hand: replacing renderSetDifferenceSide's
    // `sample.slice(0, SET_DIFFERENCE_SAMPLE_BOUND)` with a bare `sample`
    // made this go RED — with all 900 (simulated via a 15-entry oversized
    // fixture) rendered, "elided" computes to a mismatched/absent count and
    // uuid-b10..b14 leak into the text. Reverted afterward.
    const missingFromB = Array.from({ length: 15 }, (_, i) => `uuid-b${String(i)}`)
    const report = allPassReport({
      'independent-filter': {
        status: 'fail',
        measurement: {
          kind: 'setDifference',
          countA: 900,
          countB: 0,
          missingFromA: [],
          missingFromACount: 0,
          missingFromB,
          missingFromBCount: 900,
        },
        diagnosis: 'diagnosis',
        likelyCause: 'cause',
      },
    })
    const text = renderVerify(report, 'text')
    expect(text).toMatch(/\(\+890 more, elided\)/)
    expect(text).not.toContain('uuid-b14')
  })
})

describe('renderVerify — run invalidity (requirement 2 ruling: text suppresses the check table)', () => {
  it('a non-empty invalidity renders the banner and suppresses every check row in text', () => {
    const report: VerifyReport = {
      readerVersion: READER_VERSION,
      ratesVersion: RATES_VERSION,
      invalidity: [
        {
          reason: 'reader-version-mismatch',
          detail: 'snapshot A was produced by reader 3.1.0-wave2b, this run is reader 3.2.0-wave3b',
        },
      ],
      checks: ALL_PASS_CHECKS,
    }

    const text = renderVerify(report, 'text')

    expect(text).toContain('RUN INVALID — evidence below is NOT usable for closing M0')
    expect(text).toContain(
      'INVALID RUN — reader-version-mismatch: snapshot A was produced by reader 3.1.0-wave2b, this run is reader 3.2.0-wave3b',
    )

    // The reader cannot mistake this run as valid: no PASS/FAIL/UNCOMPUTABLE
    // verdict word, no check title, and no "Summary:" line appear anywhere —
    // a reader who scrolls to the bottom does not land on ten green checks.
    expect(text).not.toMatch(/\bPASS\b/)
    expect(text).not.toMatch(/\bFAIL\b/)
    expect(text).not.toMatch(/\bUNCOMPUTABLE\b/)
    expect(text).not.toContain('Summary:')
    expect(text).not.toContain('Checks')
    expect(text).not.toContain('File count vs `find`')
  })

  it('JSON never suppresses: checks and invalidity both render in full', () => {
    const report: VerifyReport = {
      readerVersion: READER_VERSION,
      ratesVersion: RATES_VERSION,
      invalidity: [
        {
          reason: 'snapshots-not-distinct-runs',
          detail: 'both snapshots read the same unchanged run',
        },
      ],
      checks: ALL_PASS_CHECKS,
    }

    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as {
      invalidity: { reason: string; detail: string }[]
      checks: Record<string, { status: string }>
    }

    expect(parsed.invalidity).toEqual([
      {
        reason: 'snapshots-not-distinct-runs',
        detail: 'both snapshots read the same unchanged run',
      },
    ])
    expect(Object.keys(parsed.checks).sort()).toEqual(
      (Object.keys(ALL_PASS_CHECKS) as CheckId[]).sort(),
    )
    for (const id of Object.keys(ALL_PASS_CHECKS)) {
      expect(parsed.checks[id]?.status).toBe('pass')
    }
  })

  it('JSON emits summary: null on an invalid run, never a populated object (ateam-cim.33)', () => {
    // The defect this guards against: a consumer reading `summary.passed`
    // sees a perfect score with `invalidity` one canonical-sorted key away
    // (`checks` < `invalidity` < `ratesVersion` < `readerVersion` <
    // `summary`). `checks`/`checkKinds` still carry the full per-check map —
    // this test asserts BOTH the suppression and the non-suppression in the
    // same report so neither half can regress unnoticed.
    const report: VerifyReport = {
      readerVersion: READER_VERSION,
      ratesVersion: RATES_VERSION,
      invalidity: [{ reason: 'empty-corpus', detail: 'independent walk saw 0 files under root' }],
      checks: ALL_PASS_CHECKS,
    }

    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as {
      summary: unknown
      checks: Record<string, unknown>
      checkKinds: Record<string, unknown>
    }

    // null, explicitly present — not an omitted key (which JSON.parse would
    // read back as `undefined`, indistinguishable from "forgot to compute").
    expect('summary' in parsed).toBe(true)
    expect(parsed.summary).toBeNull()

    // `checks` is NOT suppressed by the same invalidity — the split this
    // task's whole point is to draw. THIS is the real assertion: it compares
    // against the report's own outcomes, so suppressing or emptying `checks`
    // fails it.
    expect(Object.keys(parsed.checks).sort()).toEqual(
      (Object.keys(ALL_PASS_CHECKS) as CheckId[]).sort(),
    )
    // `checkKinds` gets a weaker assertion ON PURPOSE, and the reason is worth
    // stating so nobody "strengthens" it into a claim it cannot support:
    // renderJson builds it from the module-level CHECK_SPECS constant, never
    // from the report, so no invalidity-dependent path can suppress it. A
    // length check here measures a compile-time constant and would stay green
    // under any suppression mutation. It is kept as a shape check on the
    // payload's key set, not as evidence about suppression.
    expect(Object.keys(parsed.checkKinds).length).toBe(CHECK_SPECS.length)
  })

  it('JSON emits a populated summary object on a valid run, without a null in sight', () => {
    // The other inhabitant: proves the null branch above is a real branch,
    // not a permanently-taken one — a renderer that always emitted `null`
    // would pass the invalid-run test above but must fail this one.
    const report = allPassReport()
    const json = renderVerify(report, 'json')
    const parsed = JSON.parse(json) as {
      summary: { passed: number; failed: number; uncomputable: number; independentPassed: number }
    }

    expect(parsed.summary).not.toBeNull()
    expect(parsed.summary).toEqual({
      passed: 10,
      failed: 0,
      uncomputable: 0,
      independentPassed: 5,
    })
  })

  it('mutation check 7: rendering the check table under a non-empty invalidity must fail the suppression assertion', () => {
    // Verified manually: removing renderText's early `return lines.join('\n')`
    // inside the `if (report.invalidity.length > 0)` branch (letting
    // execution fall through into the per-check table) makes "Checks",
    // "PASS", and "Summary:" all appear, failing the not-toContain/not-toMatch
    // assertions in the first test in this describe block. Restored afterward.
    const report: VerifyReport = {
      readerVersion: READER_VERSION,
      ratesVersion: RATES_VERSION,
      invalidity: [{ reason: 'reader-version-mismatch', detail: 'x' }],
      checks: ALL_PASS_CHECKS,
    }
    const text = renderVerify(report, 'text')
    expect(text).not.toContain('Checks')
    expect(text).not.toMatch(/\bPASS\b/)
  })
})

describe('renderVerify — summary line', () => {
  it('reports passed/failed/uncomputable and the independent-pass subcount', () => {
    const report = allPassReport({
      'cache-read-ratio': {
        status: 'fail',
        measurement: { kind: 'threshold', value: 100, bound: 30566, comparator: '>' },
        diagnosis: 'cache_read total (100) does not exceed input total (30566)',
        likelyCause: 'summing only input_tokens into the headline figure',
      },
      'schema-rejection-rate': {
        status: 'indeterminate',
        reason: 'no per-line rejection counts in this snapshot',
        missing: 'parsed-line denominator',
      },
    })
    const text = renderVerify(report, 'text')

    // 10 checks total: 8 pass, 1 fail, 1 uncomputable. Of the 8 passing, 5 are
    // independent (all 5 independent-kind checks still pass in this report).
    expect(text).toContain(
      'Summary: 8 passed, 1 failed, 1 uncomputable — 5 of 8 passing checks were independently confirmed',
    )
  })
})
