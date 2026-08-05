import { describe, expect, it } from 'vitest'
import { verifyExitCode } from '../../src/app/verify-exit.ts'
import { EXIT_CHECK_FAILED, EXIT_OK } from '../../src/domain/errors.ts'
import type { CheckId, CheckOutcome, VerifyReport } from '../../src/app/verify-types.ts'

/**
 * `verifyExitCode`: the pure decision `src/cli/corpus.ts`'s verify branch
 * delegates to, so it can be tested directly against hand-built `VerifyReport`
 * literals instead of only reachable through an in-process CLI run.
 *
 * Per `bd memories`: assert ABSOLUTELY before RELATIVELY (every report below
 * pins the exact exit code, never merely "not EXIT_OK"), and every scenario
 * that guards a real line in `verify-exit.ts` was mutation-tested by hand —
 * see this task's final report for each mutation's result.
 */

const ALL_IDS: readonly CheckId[] = [
  'find-agreement-files',
  'find-agreement-sessions',
  'find-agreement-projects',
  'human-rate-band',
  'independent-filter',
  'token-sums',
  'branch-liveness',
  'cache-read-ratio',
  'schema-rejection-rate',
  'double-scan-identity',
]

const PASS: CheckOutcome = {
  status: 'pass',
  measurement: { kind: 'exact', observed: 1, reference: 1 },
}
const FAIL: CheckOutcome = {
  status: 'fail',
  measurement: { kind: 'exact', observed: 1, reference: 2 },
  diagnosis: 'mismatch',
  likelyCause: 'test fixture',
}
const INDETERMINATE: CheckOutcome = {
  status: 'indeterminate',
  reason: 'no data',
  missing: 'a second snapshot',
}

/** Every check `pass`, no invalidity — the report a closed M0 would show. */
function allPassingReport(): VerifyReport {
  const checks = {} as Record<CheckId, CheckOutcome>
  for (const id of ALL_IDS) checks[id] = PASS
  return { readerVersion: '1', ratesVersion: '2026-08-03', invalidity: [], checks }
}

describe('verifyExitCode: every check passing', () => {
  it('returns EXIT_OK when all ten checks pass and invalidity is empty', () => {
    expect(verifyExitCode(allPassingReport())).toBe(EXIT_OK)
  })
})

describe('verifyExitCode: a failing check', () => {
  it('returns EXIT_CHECK_FAILED when exactly one check has status "fail"', () => {
    const report = allPassingReport()
    const checks = { ...report.checks, 'token-sums': FAIL }
    expect(verifyExitCode({ ...report, checks })).toBe(EXIT_CHECK_FAILED)
  })
})

describe('verifyExitCode: an indeterminate check', () => {
  it('returns EXIT_CHECK_FAILED when exactly one check is indeterminate, tested separately from a fail', () => {
    // Deliberately distinct from the 'fail' case above per the task
    // instructions ("Test this separately from (2)") — an UNCOMPUTABLE check
    // is not a passing check, and this pins that `indeterminate` alone, with
    // no `fail` anywhere in the report, still trips EXIT_CHECK_FAILED.
    const report = allPassingReport()
    const checks = { ...report.checks, 'double-scan-identity': INDETERMINATE }
    const result = { ...report, checks }
    // Absolute anchor: no check in this report is 'fail'. If this drifted to
    // true, the test above (not this one) would be the one actually proving
    // the assertion below.
    expect(Object.values(result.checks).some((o) => o.status === 'fail')).toBe(false)
    expect(verifyExitCode(result)).toBe(EXIT_CHECK_FAILED)
  })
})

describe('verifyExitCode: non-empty invalidity', () => {
  it('returns EXIT_CHECK_FAILED when invalidity is non-empty even though every check passes', () => {
    const report = allPassingReport()
    // Absolute anchor: every check in this report is 'pass'. Without this,
    // a bug that made the FUNCTION only check invalidity and never look at
    // checks at all could still pass this test for the wrong reason.
    expect(Object.values(report.checks).every((o) => o.status === 'pass')).toBe(true)
    const invalid: VerifyReport = {
      ...report,
      invalidity: [
        {
          reason: 'reader-version-mismatch',
          detail: 'expected reader 2, got reader 1',
        },
      ],
    }
    expect(verifyExitCode(invalid)).toBe(EXIT_CHECK_FAILED)
  })

  it('checks invalidity even with an otherwise-empty checks map', () => {
    // The invalidity branch must not accidentally depend on `checks` having
    // any entries at all — `runVerify`'s own admission-failure early return
    // populates `invalidity` alongside an all-indeterminate `checks`, which
    // this shape approximates from the other direction.
    const report: VerifyReport = {
      readerVersion: '1',
      ratesVersion: '2026-08-03',
      invalidity: [{ reason: 'snapshots-not-distinct-runs', detail: 'B did not exceed A' }],
      checks: {} as Record<CheckId, CheckOutcome>,
    }
    expect(verifyExitCode(report)).toBe(EXIT_CHECK_FAILED)
  })
})

describe('verifyExitCode: an empty checks map with empty invalidity', () => {
  it('returns EXIT_OK — the vacuous-pass edge the loop-based implementation must not choke on', () => {
    // Not a realistic `runVerify` output (all ten ids are always populated),
    // but pins that the FOR loop over `Object.values(report.checks)` degrades
    // safely to "nothing failed" rather than throwing on an empty object.
    const report: VerifyReport = {
      readerVersion: '1',
      ratesVersion: '2026-08-03',
      invalidity: [],
      checks: {} as Record<CheckId, CheckOutcome>,
    }
    expect(verifyExitCode(report)).toBe(EXIT_OK)
  })
})
