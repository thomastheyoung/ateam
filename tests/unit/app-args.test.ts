import { describe, expect, it } from 'vitest'
import { buildArgsJson } from '../../src/app/reader-version.ts'
import { parseScanArgs, parseStatsArgs } from '../../src/app/args.ts'
import { UsageError } from '../../src/app/usage.ts'
import { DEFAULT_CONCURRENCY, type ScanOptions } from '../../src/domain/corpus.ts'

describe('parseScanArgs — --since', () => {
  it('rejects a malformed date as UsageError, not FatalError', () => {
    // The regression test for the whole exit-code design: a typo must land
    // in the class that maps to exit 2, never the one that maps to exit 1.
    expect(() => parseScanArgs(['--since', '2026-13-45'])).toThrow(UsageError)
  })

  it('rejects other garbage dates as UsageError', () => {
    expect(() => parseScanArgs(['--since', 'not-a-date'])).toThrow(UsageError)
  })

  it('accepts a valid ISO date', () => {
    const options = parseScanArgs(['--since', '2026-08-01'])
    expect(options.since).toBe('2026-08-01')
  })

  it('omits the `since` key entirely when not given', () => {
    // toBeUndefined() would also pass for `{ since: undefined }`, which is
    // exactly the construction exactOptionalPropertyTypes exists to forbid.
    const options = parseScanArgs([])
    expect('since' in options).toBe(false)
  })
})

describe('parseScanArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    // Proves strict:true is active and the TypeError->UsageError translation
    // actually fires.
    expect(() => parseScanArgs(['--unknown-flag'])).toThrow(UsageError)
  })
})

describe('parseScanArgs — --source', () => {
  it('defaults to a path ending in .claude/projects', () => {
    // tests/setup.ts redirects HOME to a sandbox, so assert on shape, never
    // a literal path.
    const options = parseScanArgs([])
    expect(options.root.endsWith('.claude/projects')).toBe(true)
  })

  it('uses an explicit --source verbatim', () => {
    const options = parseScanArgs(['--source', '/x/y'])
    expect(options.root).toBe('/x/y')
  })
})

describe('parseScanArgs — --full', () => {
  it('sets parseSubagents true when given', () => {
    const options = parseScanArgs(['--full'])
    expect(options.parseSubagents).toBe(true)
  })

  it('defaults parseSubagents to false', () => {
    const options = parseScanArgs([])
    expect(options.parseSubagents).toBe(false)
  })
})

describe('parseScanArgs — --concurrency', () => {
  it('rejects zero', () => {
    expect(() => parseScanArgs(['--concurrency', '0'])).toThrow(UsageError)
  })

  it('rejects non-numeric input', () => {
    expect(() => parseScanArgs(['--concurrency', 'abc'])).toThrow(UsageError)
  })

  it('rejects negative numbers', () => {
    expect(() => parseScanArgs(['--concurrency', '-1'])).toThrow(UsageError)
  })

  it('rejects non-integers', () => {
    expect(() => parseScanArgs(['--concurrency', '2.5'])).toThrow(UsageError)
  })

  it('accepts a valid positive integer', () => {
    const options = parseScanArgs(['--concurrency', '4'])
    expect(options.concurrency).toBe(4)
  })

  it('defaults to DEFAULT_CONCURRENCY when omitted', () => {
    const options = parseScanArgs([])
    expect(options.concurrency).toBe(DEFAULT_CONCURRENCY)
  })
})

describe('buildArgsJson', () => {
  it('produces identical strings for options built in different key orders', () => {
    const a: ScanOptions = {
      root: '/x',
      since: '2026-08-01',
      parseSubagents: true,
      concurrency: 8,
    }
    const b: ScanOptions = {
      concurrency: 8,
      parseSubagents: true,
      since: '2026-08-01',
      root: '/x',
    }
    expect(buildArgsJson(a)).toBe(buildArgsJson(b))
  })

  it('emits no `since` key when the options object has none', () => {
    const options: ScanOptions = { root: '/x', parseSubagents: false, concurrency: 8 }
    expect(buildArgsJson(options)).not.toContain('since')
  })
})

describe('parseStatsArgs', () => {
  it('sets json true when --json is given', () => {
    expect(parseStatsArgs(['--json'])).toEqual({ json: true })
  })

  it('defaults json to false', () => {
    expect(parseStatsArgs([])).toEqual({ json: false })
  })

  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseStatsArgs(['--bogus'])).toThrow(UsageError)
  })
})
