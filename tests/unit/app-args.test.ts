import { describe, expect, it } from 'vitest'
import { buildArgsJson } from '../../src/app/reader-version.ts'
import {
  DEFAULT_MACHINE_RUN_OUT,
  FINGERPRINT_EXTRACT_FLAG_SCHEMA,
  FIRST_RUN_FLAG_SCHEMA,
  MACHINE_PASS_FLAG_SCHEMA,
  parseCliFlags,
  parseFingerprintExtractArgs,
  parseFirstRunArgs,
  parseMachinePassArgs,
  parseReviewArgs,
  parseSampleArgs,
  parseScanArgs,
  parseStatsArgs,
  parseVerifyArgs,
  REVIEW_FLAG_SCHEMA,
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
    const options = parseScanArgs(['--since', '2026-08-01']).options
    expect(options.since).toBe('2026-08-01')
  })

  it('omits the `since` key entirely when not given', () => {
    // toBeUndefined() would also pass for `{ since: undefined }`, which is
    // exactly the construction exactOptionalPropertyTypes exists to forbid.
    const options = parseScanArgs([]).options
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
    const options = parseScanArgs([]).options
    expect(options.root.endsWith('.claude/projects')).toBe(true)
  })

  it('uses an explicit --source verbatim', () => {
    const options = parseScanArgs(['--source', '/x/y']).options
    expect(options.root).toBe('/x/y')
  })
})

describe('parseScanArgs — --full', () => {
  it('sets parseSubagents true when given', () => {
    const options = parseScanArgs(['--full']).options
    expect(options.parseSubagents).toBe(true)
  })

  it('defaults parseSubagents to false', () => {
    const options = parseScanArgs([]).options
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
    const options = parseScanArgs(['--concurrency', '4']).options
    expect(options.concurrency).toBe(4)
  })

  it('defaults to DEFAULT_CONCURRENCY when omitted', () => {
    const options = parseScanArgs([]).options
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
      // Well-formed as a FLAG, which is all `parseScanArgs` checks — the
      // manifest's contents are read by `src/cli/corpus.ts`, so a nonexistent
      // path here is exit 1 territory, not exit 2, and correctly does not throw.
      manifest: '/tmp/pinned.txt',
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

describe('parseReviewArgs — --label-set', () => {
  it('is required', () => {
    expect(() => parseReviewArgs([])).toThrow(UsageError)
  })

  it('rejects zero', () => {
    expect(() => parseReviewArgs(['--label-set', '0'])).toThrow(UsageError)
  })

  it('rejects a negative number', () => {
    // A bare '-1' following a string-typed flag never reaches this module's
    // own validation: node:util's parseArgs treats it as ambiguous and
    // throws first (runParseArgs's TypeError->UsageError translation) — the
    // exact shape ateam-cim.37 catalogues as a test that cannot fail. The
    // inline `--label-set=-1` form is what actually exercises
    // parsePositiveIntFlag's own `parsed <= 0` check.
    expect(() => parseReviewArgs(['--label-set=-1'])).toThrow(UsageError)
  })

  it('rejects a non-integer', () => {
    expect(() => parseReviewArgs(['--label-set', '2.5'])).toThrow(UsageError)
  })

  it('rejects trailing-garbage input parseInt would silently truncate', () => {
    expect(() => parseReviewArgs(['--label-set', '3abc'])).toThrow(UsageError)
  })

  it('rejects non-numeric input', () => {
    expect(() => parseReviewArgs(['--label-set', 'abc'])).toThrow(UsageError)
  })

  it('accepts a valid positive integer and brands it', () => {
    const options = parseReviewArgs(['--label-set', '1'])
    // LabelSetId is a branded number; at runtime it is still a plain number.
    expect(options.labelSetId).toBe(1)
  })
})

describe('parseReviewArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseReviewArgs(['--label-set', '1', '--unknown-flag'])).toThrow(UsageError)
  })

  it('rejects --labeler — there is no such flag', () => {
    // Regression guard for the anti-anchoring guarantee: ReviewOptions.labeler
    // is typed 'human' literally in src/label/review.ts, and a --labeler flag
    // would hole that from outside without touching that file.
    expect(() => parseReviewArgs(['--label-set', '1', '--labeler', 'human'])).toThrow(UsageError)
  })
})

describe('REVIEW_FLAG_SCHEMA', () => {
  it('declares exactly the one flag parseReviewArgs validates', () => {
    expect(Object.keys(REVIEW_FLAG_SCHEMA).sort()).toEqual(['label-set'])
  })
})

/** A well-formed argv, so each test below can override exactly one flag. */
function machinePassArgv(overrides: Record<string, string | undefined> = {}): string[] {
  const values: Record<string, string | undefined> = {
    in: '/tmp/sample.json',
    'label-set': '1',
    model: 'claude-haiku-4-5',
    ...overrides,
  }
  const argv: string[] = []
  for (const [flag, value] of Object.entries(values)) {
    if (value === undefined) continue
    argv.push(`--${flag}`, value)
  }
  return argv
}

describe('parseMachinePassArgs — --in', () => {
  it('is required', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ in: undefined }))).toThrow(UsageError)
  })

  it('is used verbatim', () => {
    expect(parseMachinePassArgs(machinePassArgv({ in: '/x/y/sample.json' })).in).toBe(
      '/x/y/sample.json',
    )
  })
})

describe('parseMachinePassArgs — --label-set', () => {
  it('is required', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ 'label-set': undefined }))).toThrow(
      UsageError,
    )
  })

  it('rejects zero', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ 'label-set': '0' }))).toThrow(UsageError)
  })

  it('rejects a negative number', () => {
    // Same ateam-cim.37 shape as parseReviewArgs's negative-number test: use
    // the inline form so the assertion actually reaches parsePositiveIntFlag.
    expect(() =>
      parseMachinePassArgs(machinePassArgv({ 'label-set': undefined }).concat('--label-set=-1')),
    ).toThrow(UsageError)
  })

  it('rejects a non-integer', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ 'label-set': '2.5' }))).toThrow(UsageError)
  })

  it('rejects trailing-garbage input parseInt would silently truncate', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ 'label-set': '3abc' }))).toThrow(UsageError)
  })

  it('rejects non-numeric input', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ 'label-set': 'abc' }))).toThrow(UsageError)
  })

  it('accepts a valid positive integer and brands it', () => {
    const options = parseMachinePassArgs(machinePassArgv({ 'label-set': '7' }))
    expect(options.labelSetId).toBe(7)
  })
})

describe('parseMachinePassArgs — --model', () => {
  it('is required', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ model: undefined }))).toThrow(UsageError)
  })

  it('is used verbatim as runner.model', () => {
    const options = parseMachinePassArgs(machinePassArgv({ model: 'claude-opus-4' }))
    expect(options.runner.model).toBe('claude-opus-4')
  })

  it('trims a leading/trailing-whitespace value', () => {
    // The regression case ateam-cim.42 exists for: a trailing space from a
    // copy-paste lands in the stored labeler as `machine:claude-haiku-4-5 `,
    // and `LabelApi.labels(id, 'machine:claude-haiku-4-5')` (no trailing
    // space) then silently returns [] — comparedCount:0, kappa:0, a vacuous
    // pass with no error anywhere.
    const options = parseMachinePassArgs(machinePassArgv({ model: ' claude-haiku-4-5 ' }))
    expect(options.runner.model).toBe('claude-haiku-4-5')
  })

  it('rejects an empty value (after trimming) as UsageError', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ model: '' }))).toThrow(UsageError)
  })

  it('rejects a value that is only whitespace as UsageError', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ model: '   ' }))).toThrow(UsageError)
  })

  it('rejects internal whitespace as UsageError rather than silently normalizing it', () => {
    // Internal whitespace ("a b") is a malformed invocation, not a value with
    // one sane trimmed reading — unlike a lone trailing/leading space.
    expect(() => parseMachinePassArgs(machinePassArgv({ model: 'a b' }))).toThrow(UsageError)
  })
})

describe('parseMachinePassArgs — --transport', () => {
  it('defaults to claude-cli when omitted', () => {
    const options = parseMachinePassArgs(machinePassArgv())
    expect(options.runner.transport).toBe('claude-cli')
  })

  it('accepts codex-cli', () => {
    const options = parseMachinePassArgs(machinePassArgv({ transport: 'codex-cli' }))
    expect(options.runner.transport).toBe('codex-cli')
  })

  it('accepts anthropic-api', () => {
    const options = parseMachinePassArgs(machinePassArgv({ transport: 'anthropic-api' }))
    expect(options.runner.transport).toBe('anthropic-api')
  })

  it('rejects an unknown transport', () => {
    expect(() => parseMachinePassArgs(machinePassArgv({ transport: 'ollama' }))).toThrow(UsageError)
  })
})

describe('parseMachinePassArgs — --out', () => {
  it('defaults to data/labels/machine-run.json when omitted', () => {
    // Asserts the literal path, not just equality with DEFAULT_MACHINE_RUN_OUT
    // — comparing the parser's output to the same constant it was built from
    // would still pass if that constant's value silently changed.
    const options = parseMachinePassArgs(machinePassArgv())
    expect(options.out).toBe('data/labels/machine-run.json')
    expect(options.out).toBe(DEFAULT_MACHINE_RUN_OUT)
  })

  it('uses an explicit --out verbatim', () => {
    const options = parseMachinePassArgs(machinePassArgv({ out: '/tmp/run.json' }))
    expect(options.out).toBe('/tmp/run.json')
  })
})

describe('parseMachinePassArgs — --dry-run', () => {
  it('defaults to false when omitted', () => {
    expect(parseMachinePassArgs(machinePassArgv()).dryRun).toBe(false)
  })

  it('is true when passed', () => {
    const options = parseMachinePassArgs([...machinePassArgv(), '--dry-run'])
    expect(options.dryRun).toBe(true)
  })
})

describe('parseMachinePassArgs — runner shape', () => {
  it('sets runner.id to classifier-bulk', () => {
    expect(parseMachinePassArgs(machinePassArgv()).runner.id).toBe('classifier-bulk')
  })

  it('does not set maxConcurrency or timeoutMs — no flag supplies them yet', () => {
    const { runner } = parseMachinePassArgs(machinePassArgv())
    expect('maxConcurrency' in runner).toBe(false)
    expect('timeoutMs' in runner).toBe(false)
  })
})

describe('parseMachinePassArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseMachinePassArgs([...machinePassArgv(), '--unknown-flag'])).toThrow(UsageError)
  })

  it('rejects --inspect-payload — there is no such flag', () => {
    // Regression guard: shipping a flag that routes to dryRunClassify would
    // invoke a known-broken path (ateam-cim.44) — console.logs full prompt
    // text and makes real countTokens calls despite being a "dry" run.
    expect(() => parseMachinePassArgs([...machinePassArgv(), '--inspect-payload'])).toThrow(
      UsageError,
    )
  })
})

describe('MACHINE_PASS_FLAG_SCHEMA', () => {
  it('declares exactly the six flags parseMachinePassArgs validates', () => {
    expect(Object.keys(MACHINE_PASS_FLAG_SCHEMA).sort()).toEqual(
      ['in', 'label-set', 'transport', 'model', 'out', 'dry-run'].sort(),
    )
  })
})

describe('parseFirstRunArgs — defaults', () => {
  it('every flag defaults to false/undefined when none are passed', () => {
    const options = parseFirstRunArgs([])
    expect(options).toEqual({ blind: false, verifyRefs: false, out: undefined, json: false })
  })
})

describe('parseFirstRunArgs — --blind', () => {
  it('is true when passed', () => {
    expect(parseFirstRunArgs(['--blind']).blind).toBe(true)
  })
})

describe('parseFirstRunArgs — --verify-refs', () => {
  it('is true when passed', () => {
    expect(parseFirstRunArgs(['--verify-refs']).verifyRefs).toBe(true)
  })
})

describe('parseFirstRunArgs — --json with --out', () => {
  it('throws UsageError — the checkbox sheet --out writes must never be JSON', () => {
    expect(() => parseFirstRunArgs(['--json', '--out', '/tmp/x.txt'])).toThrow(UsageError)
  })

  it('--json alone (no --out) is fine', () => {
    expect(parseFirstRunArgs(['--json']).json).toBe(true)
  })

  it('--out alone (no --json) is fine', () => {
    expect(parseFirstRunArgs(['--out', '/tmp/x.txt']).out).toBe('/tmp/x.txt')
  })
})

describe('parseFirstRunArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseFirstRunArgs(['--unknown-flag'])).toThrow(UsageError)
  })
})

/**
 * N4 (planning review): the sibling pattern every other `*_FLAG_SCHEMA` in
 * this file follows. RULING 5's "flags that must not exist" (`--revision`,
 * `--categories`, `--in`, `--decoy-seed`) is otherwise only documentary — a
 * future `--revision <id>` added to the schema would compile, lint, and ship
 * silently. This assertion makes the constraint mechanical: any flag added
 * or removed from `FIRST_RUN_FLAG_SCHEMA` fails this test until the sorted
 * list is updated deliberately.
 */
describe('FIRST_RUN_FLAG_SCHEMA', () => {
  it('declares exactly the four flags parseFirstRunArgs validates — no --revision, --categories, --in, or --decoy-seed', () => {
    expect(Object.keys(FIRST_RUN_FLAG_SCHEMA).sort()).toEqual(
      ['blind', 'json', 'out', 'verify-refs'].sort(),
    )
  })
})

/**
 * `parseFingerprintExtractArgs` — the fixed shape `ateam-cim.13` describes
 * for `--since`, not a copy of it. Every accepted-input case also gets
 * checked against the "always 24 chars, always Z-suffixed" property, since
 * that shape is what makes the downstream lexicographic string compare
 * against stored (always 24-char, always Z-suffixed) timestamps sound.
 */
describe('parseFingerprintExtractArgs — --as-of', () => {
  it('defaults to a 24-char, Z-suffixed instant that round-trips through toISOString when absent', () => {
    // A clock read, so the exact value cannot be pinned — only its shape,
    // and that it is itself already in canonical form.
    const { asOf } = parseFingerprintExtractArgs([])
    expect(asOf).toHaveLength(24)
    expect(asOf.endsWith('Z')).toBe(true)
    expect(new Date(asOf).toISOString()).toBe(asOf)
  })

  it('normalizes a date-only value to end-of-day UTC, pinned to a literal', () => {
    // The decisive detail: "through the 6th", not "at the start of the 6th"
    // — start-of-day would silently drop a whole day of prompts.
    expect(parseFingerprintExtractArgs(['--as-of', '2026-08-06']).asOf).toBe(
      '2026-08-06T23:59:59.999Z',
    )
  })

  it('normalizes a Z-suffixed instant to canonical millisecond form', () => {
    expect(parseFingerprintExtractArgs(['--as-of', '2026-08-06T12:00:00Z']).asOf).toBe(
      '2026-08-06T12:00:00.000Z',
    )
  })

  it('normalizes an offset instant to canonical UTC — proves normalization actually happens', () => {
    // Without this, a stored-vs-input lexicographic compare would be wrong:
    // "+02:00" is two hours ahead of the UTC instant the stored strings use.
    expect(parseFingerprintExtractArgs(['--as-of', '2026-08-06T12:00:00+02:00']).asOf).toBe(
      '2026-08-06T10:00:00.000Z',
    )
  })

  it('rejects free-text dates as UsageError — this is exactly the ateam-cim.13 shape', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', 'March 5 2026'])).toThrow(UsageError)
  })

  it('rejects a bare year as UsageError', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', '2026'])).toThrow(UsageError)
  })

  it('rejects an unpadded date as UsageError', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', '2026-8-6'])).toThrow(UsageError)
  })

  it('rejects month 13 as UsageError', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', '2026-13-01'])).toThrow(UsageError)
  })

  it('rejects Feb 31 as UsageError — structurally valid, real-world invalid', () => {
    // Date.parse('2026-02-31') does NOT return NaN in this runtime; it
    // silently rolls over to 2026-03-03. The regex alone cannot catch this
    // either (both fields are within \d{2}), so this is the case that
    // proves the Y/M/D round-trip check is doing real work, not the regex
    // or Number.isNaN(Date.parse(...)) alone.
    expect(() => parseFingerprintExtractArgs(['--as-of', '2026-02-31'])).toThrow(UsageError)
  })

  it('rejects an empty string as UsageError, not a silent default', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', ''])).toThrow(UsageError)
  })

  it('rejects a whitespace-only string as UsageError, not a silent default', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', '   '])).toThrow(UsageError)
  })

  it('rejects an arbitrary non-date string as UsageError', () => {
    expect(() => parseFingerprintExtractArgs(['--as-of', 'not-a-date'])).toThrow(UsageError)
  })

  it('rejects a bare --as-of with no value as UsageError', () => {
    // node:util's parseArgs under strict:true throws when a string-typed
    // flag is given with nothing after it (or the next token looks like
    // another flag) — runParseArgs's TypeError->UsageError translation.
    expect(() => parseFingerprintExtractArgs(['--as-of'])).toThrow(UsageError)
  })

  it('every rejected case throws specifically UsageError, not just any error', () => {
    const rejected = [
      'March 5 2026',
      '2026',
      '2026-8-6',
      '2026-13-01',
      '2026-02-31',
      '',
      '   ',
      'not-a-date',
    ]
    for (const value of rejected) {
      try {
        parseFingerprintExtractArgs(['--as-of', value])
        throw new Error(`expected --as-of ${JSON.stringify(value)} to throw`)
      } catch (error) {
        expect(error, value).toBeInstanceOf(UsageError)
      }
    }
  })

  it('output is always exactly 24 characters and Z-suffixed, across every accepted input', () => {
    const accepted = ['2026-08-06', '2026-08-06T12:00:00Z', '2026-08-06T12:00:00+02:00']
    for (const value of accepted) {
      const { asOf } = parseFingerprintExtractArgs(['--as-of', value])
      expect(asOf, value).toHaveLength(24)
      expect(asOf.endsWith('Z'), value).toBe(true)
    }
  })
})

describe('parseFingerprintExtractArgs — unknown flags', () => {
  it('rejects an unknown flag as UsageError', () => {
    expect(() => parseFingerprintExtractArgs(['--unknown-flag'])).toThrow(UsageError)
  })
})

describe('FINGERPRINT_EXTRACT_FLAG_SCHEMA', () => {
  it('declares exactly the one flag parseFingerprintExtractArgs validates', () => {
    expect(Object.keys(FINGERPRINT_EXTRACT_FLAG_SCHEMA).sort()).toEqual(['as-of'])
  })
})
