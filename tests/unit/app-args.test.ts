import { describe, expect, it } from 'vitest'
import { buildArgsJson } from '../../src/app/reader-version.ts'
import {
  parseCliFlags,
  parseSampleArgs,
  parseScanArgs,
  parseStatsArgs,
  parseVerifyArgs,
  SAMPLE_FLAG_SCHEMA,
  SCAN_FLAG_SCHEMA,
  VERIFY_FLAG_SCHEMA,
} from '../../src/app/args.ts'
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

/** A well-formed argv, so each test below can override exactly one flag. */
function sampleArgv(overrides: Record<string, string | undefined> = {}): string[] {
  const values: Record<string, string | undefined> = {
    n: '5',
    seed: '42',
    out: '/tmp/sample.json',
    ...overrides,
  }
  const argv: string[] = []
  for (const [flag, value] of Object.entries(values)) {
    if (value === undefined) continue
    argv.push(`--${flag}`, value)
  }
  return argv
}

describe('parseSampleArgs — --n', () => {
  it('is required', () => {
    expect(() => parseSampleArgs(sampleArgv({ n: undefined }))).toThrow(UsageError)
  })

  it('rejects zero', () => {
    expect(() => parseSampleArgs(sampleArgv({ n: '0' }))).toThrow(UsageError)
  })

  it('rejects negative numbers', () => {
    // `--n -1` never reaches this module's own validation — node:util's
    // parseArgs treats a bare `-1` following a string-valued flag as
    // ambiguous and throws first (same TypeError->UsageError translation
    // `runParseArgs` performs for every flag). `--n=-1` is the inline-value
    // form that actually exercises parsePositiveIntFlag's own `parsed <= 0`
    // check — see the identical note on the `--seed` describe block.
    expect(() => parseSampleArgs(sampleArgv({ n: undefined }).concat('--n=-1'))).toThrow(UsageError)
  })

  it('rejects non-integers', () => {
    expect(() => parseSampleArgs(sampleArgv({ n: '2.5' }))).toThrow(UsageError)
  })

  it('rejects non-numeric input', () => {
    expect(() => parseSampleArgs(sampleArgv({ n: 'abc' }))).toThrow(UsageError)
  })

  it('rejects trailing-garbage input parseInt would silently truncate', () => {
    expect(() => parseSampleArgs(sampleArgv({ n: '3abc' }))).toThrow(UsageError)
  })

  it('accepts a valid positive integer', () => {
    expect(parseSampleArgs(sampleArgv({ n: '10' })).n).toBe(10)
  })
})

describe('parseSampleArgs — --seed', () => {
  it('is required', () => {
    expect(() => parseSampleArgs(sampleArgv({ seed: undefined }))).toThrow(UsageError)
  })

  it('accepts 0 — a positive-int check would wrongly reject this', () => {
    expect(parseSampleArgs(sampleArgv({ seed: '0' })).seed).toBe(0)
  })

  it('rejects a negative seed', () => {
    // `--seed -1` never reaches this module's own validation: node:util's
    // parseArgs treats a bare `-1` after a string-valued flag as ambiguous
    // (it looks like another flag) and throws before parseSeedFlag ever
    // runs — see runParseArgs's TypeError->UsageError translation. `--seed=-1`
    // is the inline-value form parseArgs accepts as a value, so this is what
    // actually exercises parseSeedFlag's own `parsed < 0` check; the plain
    // `sampleArgv({ seed: '-1' })` form would pass this test even if that
    // check were deleted, for a reason unrelated to it.
    expect(() => parseSampleArgs(sampleArgv({ seed: undefined }).concat('--seed=-1'))).toThrow(
      UsageError,
    )
  })

  it('rejects a seed at 2^32 (out of createRng’s domain)', () => {
    expect(() => parseSampleArgs(sampleArgv({ seed: String(2 ** 32) }))).toThrow(UsageError)
  })

  it('accepts a seed at 2^32 - 1 (the top of createRng’s domain)', () => {
    expect(parseSampleArgs(sampleArgv({ seed: String(2 ** 32 - 1) })).seed).toBe(2 ** 32 - 1)
  })

  it('rejects non-integers', () => {
    expect(() => parseSampleArgs(sampleArgv({ seed: '1.5' }))).toThrow(UsageError)
  })

  it('rejects non-numeric input', () => {
    expect(() => parseSampleArgs(sampleArgv({ seed: 'abc' }))).toThrow(UsageError)
  })
})

describe('parseSampleArgs — --out', () => {
  it('is required', () => {
    expect(() => parseSampleArgs(sampleArgv({ out: undefined }))).toThrow(UsageError)
  })

  it('is used verbatim', () => {
    expect(parseSampleArgs(sampleArgv({ out: '/x/y/z.json' })).out).toBe('/x/y/z.json')
  })
})

describe('parseSampleArgs — --strategy', () => {
  it('defaults to uniform when omitted', () => {
    expect(parseSampleArgs(sampleArgv()).strategy).toBe('uniform')
  })

  it('accepts stratified', () => {
    expect(parseSampleArgs(sampleArgv({ strategy: 'stratified' })).strategy).toBe('stratified')
  })

  it('rejects an unrecognised strategy', () => {
    expect(() => parseSampleArgs(sampleArgv({ strategy: 'random' }))).toThrow(UsageError)
  })
})

describe('parseSampleArgs — --no-store', () => {
  it('defaults to false when omitted', () => {
    expect(parseSampleArgs(sampleArgv()).noStore).toBe(false)
  })

  it('is true when passed', () => {
    const options = parseSampleArgs([...sampleArgv(), '--no-store'])
    expect(options.noStore).toBe(true)
  })
})

describe('parseSampleArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseSampleArgs([...sampleArgv(), '--unknown-flag'])).toThrow(UsageError)
  })
})

describe('SAMPLE_FLAG_SCHEMA', () => {
  it('declares exactly the five flags parseSampleArgs validates', () => {
    expect(Object.keys(SAMPLE_FLAG_SCHEMA).sort()).toEqual(
      ['n', 'seed', 'out', 'strategy', 'no-store'].sort(),
    )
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

describe('parseCliFlags', () => {
  it('defaults dbPath and logLevel when neither flag is given', () => {
    const flags = parseCliFlags(['--source', '/x/y'])
    expect(flags.dbPath).toBe('data/ateam.db')
    expect(flags.logLevel).toBe('info')
    expect(flags.rest).toEqual(['--source', '/x/y'])
  })

  it('extracts --db and strips it from rest, leaving other flags and their values intact', () => {
    // The regression case: an option NOT declared in this function's own
    // schema (--source) still keeps its value attached to it in `rest`,
    // rather than the value being split off as a stray positional that a
    // downstream strict parser (allowPositionals: false) would then reject.
    const flags = parseCliFlags(['--source', '/x/y', '--db', '/tmp/custom.db', '--full'])
    expect(flags.dbPath).toBe('/tmp/custom.db')
    expect(flags.rest).toEqual(['--source', '/x/y', '--full'])
  })

  it('extracts --log-level and strips it from rest', () => {
    const flags = parseCliFlags(['--log-level', 'debug', '--since', '2026-08-01'])
    expect(flags.logLevel).toBe('debug')
    expect(flags.rest).toEqual(['--since', '2026-08-01'])
  })

  it('rejects an invalid --log-level as UsageError', () => {
    expect(() => parseCliFlags(['--log-level', 'nope'])).toThrow(UsageError)
  })

  it('accepts every declared LogLevel', () => {
    for (const level of ['debug', 'info', 'warn', 'error']) {
      expect(parseCliFlags(['--log-level', level]).logLevel).toBe(level)
    }
  })

  // The PE-reported regression: `inlineValue` has three states (a real
  // value, either inline or as the next argv slot; or no value at all), and
  // the fix that handled only the first two silently produced a WRONG
  // dbPath/logLevel rather than an error. Each case below reproduces a shape
  // the PE measured directly against the built CLI.
  describe('a bare --db or --log-level (no value at all) is rejected, not defaulted', () => {
    it('a trailing --db with nothing after it throws rather than falling back to the default db', () => {
      // Measured against the real CLI before this fix: silently fell back to
      // data/ateam.db with no error — a user who asked for a specific db got
      // the default instead.
      expect(() => parseCliFlags(['--db'])).toThrow(UsageError)
    })

    it('--db immediately followed by another flag throws rather than swallowing that flag', () => {
      // Measured against the real CLI before this fix: created a database
      // file literally named `--full` in the repo root, and `--full` never
      // reached parseScanArgs — a subagent scan silently became a
      // non-subagent scan with no error anywhere.
      expect(() => parseCliFlags(['--db', '--full'])).toThrow(UsageError)
    })

    it('a trailing --log-level with nothing after it throws', () => {
      expect(() => parseCliFlags(['--log-level'])).toThrow(UsageError)
    })

    it('--db followed by --log-level does not let db swallow the flag name as its value', () => {
      // Measured against the real CLI before this fix: dbPath became the
      // literal string "--log-level", logLevel stayed at its default "info",
      // and "debug" survived into `rest` as a stray positional that
      // parseScanArgs then rejected — naming the wrong argument as the
      // problem.
      expect(() => parseCliFlags(['--db', '--log-level', 'debug'])).toThrow(UsageError)
    })
  })

  // Answers the coupling question directly: does parseCliFlags need to know
  // about every flag parseScanArgs/parseStatsArgs validate, or can a THIRD
  // flag be added to one of those without touching parseCliFlags at all?
  // Measured (see parseCliFlags's own doc comment): it can. `rest` is built
  // by filtering the ORIGINAL argv by index — the indices `db`/`log-level`
  // actually consumed — never by re-serializing `values` or `positionals`,
  // so a flag parseCliFlags has never heard of survives intact regardless of
  // how `strict: false` privately classified its tokens. This test pins that
  // property directly, against every flag `SCAN_FLAG_SCHEMA` currently
  // declares, so a future change to `rest`'s construction (e.g. rebuilding it
  // from `positionals` instead of an index filter) that reintroduces the
  // dependency fails here, not silently in a user's terminal.
  //
  // Deliberately routes `rest` through the OWNING strict parser rather than
  // asserting on `rest`'s array shape directly: `parseArgs` still returns the
  // same argv SLICE either way (a stray positional occupies the same index a
  // correctly-paired value would), so a shape assertion on `rest` alone
  // cannot tell "parseArgs attributed this value to its flag" apart from
  // "parseArgs split it into an unrelated positional at the same spot" — only
  // feeding `rest` to `allowPositionals: false` surfaces the difference, the
  // same way a real `corpus scan`/`corpus stats` invocation would.
  describe('every scan/stats string flag survives parseCliFlags well enough for its owning parser to accept it', () => {
    // A VALID sample value per flag — not a generic placeholder — because the
    // point is to isolate the stray-positional bug from each flag's OWN
    // semantic validation (`--since` rejects non-ISO-dates on its own merits,
    // `--concurrency` rejects non-integers). A shared placeholder like
    // "some-value" would make `--since`'s case fail for the wrong reason and
    // mask the coupling bug this test exists to catch.
    const sampleValue: Record<string, string> = {
      source: '/x/y',
      since: '2026-08-01',
      concurrency: '4',
      'stats-json': '/tmp/stats-a.json',
      'snapshot-b': '/tmp/stats-b.json',
    }
    const scanStringFlags = Object.entries(SCAN_FLAG_SCHEMA)
      .filter(([, schema]) => schema.type === 'string')
      .map(([name]) => name)
    // `STATS_FLAG_SCHEMA` has no string-typed member today (`--json` is
    // boolean) — `tsc` narrows a `.filter(schema.type === 'string')` over it
    // to a compile-time-always-false comparison, so the loop below is typed
    // by hand instead.
    const statsStringFlags: readonly string[] = []
    // `corpus verify` landed with TWO string flags (`--stats-json`,
    // `--snapshot-b`) beyond the `--source` it shares with `corpus scan` —
    // exactly the addition the comment above anticipated. `--source` is
    // deliberately excluded here (it is already covered by
    // `scanStringFlags`, and `parseVerifyArgs` validates it identically) so
    // this list only adds flags scanStringFlags does not already exercise.
    const verifyStringFlags = Object.entries(VERIFY_FLAG_SCHEMA)
      .filter(([name, schema]) => schema.type === 'string' && name !== 'source')
      .map(([name]) => name)

    it('has at least one scan string flag to check (a silent empty list would pass every case below)', () => {
      expect(scanStringFlags.length).toBeGreaterThan(0)
    })

    it('covers every scan string flag with a known-valid sample value (a missing entry would silently skip a flag)', () => {
      for (const flag of scanStringFlags) {
        expect(flag in sampleValue, flag).toBe(true)
      }
    })

    for (const flag of scanStringFlags) {
      it(`--${flag}'s value reaches parseScanArgs rather than being rejected as a stray positional`, () => {
        const value = sampleValue[flag]
        if (value === undefined) throw new Error(`no sample value declared for --${flag}`)
        const { rest } = parseCliFlags([`--${flag}`, value, '--db', '/tmp/x.db'])
        expect(() => parseScanArgs(rest)).not.toThrow()
      })
    }

    for (const flag of statsStringFlags) {
      it(`--${flag}'s value reaches parseStatsArgs rather than being rejected as a stray positional`, () => {
        const value = sampleValue[flag]
        if (value === undefined) throw new Error(`no sample value declared for --${flag}`)
        const { rest } = parseCliFlags([`--${flag}`, value, '--db', '/tmp/x.db'])
        expect(() => parseStatsArgs(rest)).not.toThrow()
      })
    }

    for (const flag of verifyStringFlags) {
      it(`--${flag}'s value reaches parseVerifyArgs rather than being rejected as a stray positional`, () => {
        const value = sampleValue[flag]
        if (value === undefined) throw new Error(`no sample value declared for --${flag}`)
        const { rest } = parseCliFlags([`--${flag}`, value, '--db', '/tmp/x.db'])
        expect(() => parseVerifyArgs(rest)).not.toThrow()
      })
    }
  })
})

describe('parseVerifyArgs', () => {
  it('defaults root to a path ending in .claude/projects', () => {
    const options = parseVerifyArgs([])
    expect(options.root.endsWith('.claude/projects')).toBe(true)
  })

  it('uses an explicit --source verbatim', () => {
    const options = parseVerifyArgs(['--source', '/x/y'])
    expect(options.root).toBe('/x/y')
  })

  it('defaults json to false', () => {
    expect(parseVerifyArgs([]).json).toBe(false)
  })

  it('sets json true when --json is given', () => {
    expect(parseVerifyArgs(['--json']).json).toBe(true)
  })

  it('leaves statsJsonFile undefined when --stats-json is not given', () => {
    expect(parseVerifyArgs([]).statsJsonFile).toBeUndefined()
  })

  it('reads --stats-json verbatim', () => {
    expect(parseVerifyArgs(['--stats-json', '/tmp/a.json']).statsJsonFile).toBe('/tmp/a.json')
  })

  it('leaves snapshotBFile undefined when --snapshot-b is not given', () => {
    expect(parseVerifyArgs([]).snapshotBFile).toBeUndefined()
  })

  it('reads --snapshot-b verbatim', () => {
    expect(parseVerifyArgs(['--snapshot-b', '/tmp/b.json']).snapshotBFile).toBe('/tmp/b.json')
  })

  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseVerifyArgs(['--bogus'])).toThrow(UsageError)
  })
})
