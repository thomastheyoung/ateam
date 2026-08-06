import { describe, expect, it } from 'vitest'
import { EXIT_CHECK_FAILED, EXIT_FATAL, EXIT_OK } from '../../src/domain/errors.ts'
import { firstRunExitCode } from '../../src/app/first-run-exit.ts'
import type { FirstRunOutcome, ReportModel } from '../../src/app/first-run.ts'

const MODEL: ReportModel = {
  header: {
    revisionId: 1,
    asOf: '2026-08-01',
    extractorVersion: 'v1',
    payloadSha256: 'x',
    ratesVersion: 'r1',
    decoysPresent: false,
  },
  blind: [],
  open: [],
}

describe('firstRunExitCode', () => {
  it('no-revision -> EXIT_FATAL (1)', () => {
    expect(firstRunExitCode({ kind: 'no-revision' })).toBe(EXIT_FATAL)
  })

  it('invalid-claims -> EXIT_FATAL (1), zone 2 (our own store)', () => {
    const outcome: FirstRunOutcome = { kind: 'invalid-claims', problems: [] }
    expect(firstRunExitCode(outcome)).toBe(EXIT_FATAL)
  })

  it('run-invalid -> EXIT_CHECK_FAILED (3), reconciliation, not a bug', () => {
    const outcome: FirstRunOutcome = {
      kind: 'run-invalid',
      invalidity: { reason: 'partial-store', detail: 'x' },
    }
    expect(firstRunExitCode(outcome)).toBe(EXIT_CHECK_FAILED)
  })

  it('refs-failed -> EXIT_CHECK_FAILED (3)', () => {
    const outcome: FirstRunOutcome = { kind: 'refs-failed', model: MODEL, checks: [] }
    expect(firstRunExitCode(outcome)).toBe(EXIT_CHECK_FAILED)
  })

  it('rendered -> EXIT_OK (0), regardless of whether --verify-refs ran', () => {
    const noVerify: FirstRunOutcome = { kind: 'rendered', model: MODEL, refChecks: undefined }
    const verified: FirstRunOutcome = { kind: 'rendered', model: MODEL, refChecks: [] }
    expect(firstRunExitCode(noVerify)).toBe(EXIT_OK)
    expect(firstRunExitCode(verified)).toBe(EXIT_OK)
  })

  it('1 and 3 are distinct codes — a CI script must be able to branch on them', () => {
    expect(EXIT_FATAL).not.toBe(EXIT_CHECK_FAILED)
  })
})
