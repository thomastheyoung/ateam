import { describe, expect, it, vi } from 'vitest'
import {
  asLabelSetId,
  asProjectDir,
  asRecordUuid,
  asRevisionId,
  asScanRunId,
  asSessionId,
  canonicalBytes,
  canonicalJson,
  createLogger,
  FatalError,
  isFatalError,
  silentLogger,
} from '../../src/domain/index.ts'
import { CACHE_MINIMUM_TOKENS, DEFAULT_FAILURE_BUDGET } from '../../src/llm/types.ts'

/**
 * The contract surface's untested edges, covered before five agents build on
 * it rather than after.
 *
 * These are not coverage padding. Each function here is one a Phase 1 agent
 * depends on and would otherwise meet with no executable description of its
 * intent: `canonicalBytes` is what the copy-on-write byte-identity guarantee
 * rests on, `silentLogger` is every module's default, and the branded
 * constructors are the named boundaries that keep `as` casts out of five
 * codebases.
 */

describe('branded id constructors', () => {
  it('pass their value through unchanged', () => {
    // They are assertions, not validations, and deliberately so — the point is
    // that every cast happens at a named, greppable boundary rather than being
    // scattered as inline `as`. A constructor that validated would invite
    // callers to treat it as a parse and skip the real schema.
    expect(asSessionId('session-1')).toBe('session-1')
    expect(asRecordUuid('00000000-0000-4000-8000-000000000001')).toBe(
      '00000000-0000-4000-8000-000000000001',
    )
    expect(asProjectDir('-home-fixture-project')).toBe('-home-fixture-project')
    expect(asScanRunId(7)).toBe(7)
    expect(asRevisionId(42)).toBe(42)
    expect(asLabelSetId(3)).toBe(3)
  })

  it('accept the empty string and zero without complaint', () => {
    // Pinned so nobody "hardens" these into validators later. Rejecting here
    // would move a corpus-data decision out of the schema layer, where the
    // rule is that surprises are values rather than exceptions.
    expect(asSessionId('')).toBe('')
    expect(asScanRunId(0)).toBe(0)
  })
})

describe('FatalError', () => {
  it('carries its code and keeps a distinguishable name', () => {
    const error = new FatalError('store-corruption', 'payload hash mismatch')
    expect(error.code).toBe('store-corruption')
    expect(error.name).toBe('FatalError')
    expect(error.message).toBe('payload hash mismatch')
    expect(error).toBeInstanceOf(Error)
  })

  it('preserves a cause', () => {
    const cause = new Error('SQLITE_CORRUPT')
    const error = new FatalError('migration-failure', 'migration 0002 failed', { cause })
    expect(error.cause).toBe(cause)
  })

  it('is narrowed by isFatalError, and ordinary errors are not', () => {
    expect(isFatalError(new FatalError('io-failure', 'boom'))).toBe(true)
    expect(isFatalError(new Error('boom'))).toBe(false)
    expect(isFatalError('boom')).toBe(false)
    expect(isFatalError(null)).toBe(false)
    expect(isFatalError(undefined)).toBe(false)
  })
})

describe('canonicalJson / canonicalBytes', () => {
  it('sorts object keys recursively', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
  })

  it('preserves array order', () => {
    // Sorting arrays would silently reorder evidence refs, whose order is
    // meaningful — the first ref is the one a report quotes.
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]')
    expect(canonicalJson({ items: [{ b: 1, a: 2 }] })).toBe('{"items":[{"a":2,"b":1}]}')
  })

  it('produces identical text for objects differing only in key insertion order', () => {
    // The property the CoW store depends on. Without it, two extractions
    // producing the same fingerprint could write different bytes, and the
    // 50-revision byte-identity test would fail for a reason unrelated to any
    // real change.
    expect(canonicalJson({ z: 1, a: 2 })).toBe(canonicalJson({ a: 2, z: 1 }))
  })

  it('drops undefined values rather than emitting null', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })

  it('handles null, primitives and nesting', () => {
    expect(canonicalJson(null)).toBe('null')
    expect(canonicalJson(42)).toBe('42')
    expect(canonicalJson('text')).toBe('"text"')
    expect(canonicalJson(true)).toBe('true')
    expect(canonicalJson({ a: { b: { c: null } } })).toBe('{"a":{"b":{"c":null}}}')
  })

  it('returns utf-8 bytes matching the canonical text', () => {
    const value = { greeting: 'héllo 🎉', n: 1 }
    const bytes = canonicalBytes(value)
    expect(Buffer.isBuffer(bytes)).toBe(true)
    expect(bytes.toString('utf8')).toBe(canonicalJson(value))
  })

  it('round-trips through a Buffer without changing the parsed value', () => {
    // This is the read path of a fingerprint revision in miniature: bytes go
    // into a BLOB and come back verbatim, and a view is parsed from them. If
    // the bytes did not round-trip, every revision read would be a hash
    // mismatch reported as store corruption.
    const value = { categories: [{ category: 'working-style', claims: [] }], schemaVersion: 1 }
    const parsed: unknown = JSON.parse(canonicalBytes(value).toString('utf8'))
    expect(parsed).toEqual(value)
  })
})

/** A JSON log line, narrowed to the fields these tests assert on. */
interface LogLine {
  readonly level?: string
  readonly message?: string
  readonly file?: string
  readonly run?: number
}

function parseLine(line: string | undefined): LogLine {
  return JSON.parse(line ?? '{}') as LogLine
}

describe('createLogger', () => {
  it('writes text lines to the injected sink at or above the level', () => {
    const lines: string[] = []
    const logger = createLogger({ level: 'info', json: false, write: (line) => lines.push(line) })

    logger.debug('suppressed')
    logger.info('kept')
    logger.warn('also kept')
    logger.error('kept too')

    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('kept')
    expect(lines[0]).toContain('info')
  })

  it('renders fields as key=value rather than interpolating them', () => {
    // corpus stats ranks anomaly kinds and rejection reasons, so those have to
    // be queryable values rather than text someone greps out of a sentence.
    const lines: string[] = []
    const logger = createLogger({ level: 'debug', json: false, write: (line) => lines.push(line) })
    logger.debug('scanned', { file: 'a.jsonl', lines: 12, ok: true, note: null })

    expect(lines[0]).toContain('file=a.jsonl')
    expect(lines[0]).toContain('lines=12')
    expect(lines[0]).toContain('ok=true')
    expect(lines[0]).toContain('note=null')
  })

  it('emits one JSON object per line when json is set', () => {
    const lines: string[] = []
    const logger = createLogger({ level: 'info', json: true, write: (line) => lines.push(line) })
    logger.info('scanned', { file: 'a.jsonl' })

    const parsed = parseLine(lines[0])
    expect(parsed.level).toBe('info')
    expect(parsed.message).toBe('scanned')
    expect(parsed.file).toBe('a.jsonl')
  })

  it('merges base fields into every record', () => {
    const lines: string[] = []
    const logger = createLogger({
      level: 'info',
      json: true,
      base: { run: 3 },
      write: (line) => lines.push(line),
    })
    logger.info('one')

    expect(parseLine(lines[0]).run).toBe(3)
  })

  it('child() merges context without mutating the parent, and the parent stays clean', () => {
    // How per-file scanning attaches its path without threading it through
    // every call. A child that mutated the parent would leak one file's path
    // into the next file's records.
    const lines: string[] = []
    const parent = createLogger({
      level: 'info',
      json: true,
      base: { run: 1 },
      write: (line) => lines.push(line),
    })
    const child = parent.child({ file: 'a.jsonl' })

    child.info('from child')
    parent.info('from parent')

    expect(parseLine(lines[0]).file).toBe('a.jsonl')
    expect(parseLine(lines[0]).run).toBe(1)
    expect(parseLine(lines[1]).file).toBeUndefined()
  })

  it('defaults to stderr, never stdout', () => {
    // stdout is reserved for pipeable command output; a log line there
    // corrupts whatever a caller is piping into.
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    try {
      createLogger({ level: 'info', json: false }).info('to stderr')
      expect(stderr).toHaveBeenCalled()
      expect(stdout).not.toHaveBeenCalled()
    } finally {
      stderr.mockRestore()
      stdout.mockRestore()
    }
  })

  it('suppresses everything below the configured level', () => {
    const lines: string[] = []
    const logger = createLogger({ level: 'error', json: false, write: (line) => lines.push(line) })
    logger.debug('no')
    logger.info('no')
    logger.warn('no')
    logger.error('yes')
    expect(lines).toHaveLength(1)
  })
})

describe('silentLogger', () => {
  it('accepts every call and writes nothing', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      silentLogger.debug('a', { k: 1 })
      silentLogger.info('b')
      silentLogger.warn('c')
      silentLogger.error('d')
      expect(stderr).not.toHaveBeenCalled()
    } finally {
      stderr.mockRestore()
    }
  })

  it('returns itself from child(), so context never accumulates', () => {
    expect(silentLogger.child({ file: 'a' })).toBe(silentLogger)
  })
})

describe('llm contract constants', () => {
  it('sets the failure budget at 5%', () => {
    // Above this, ClassifyResult.failures stops being a value and becomes
    // FatalError('llm-exhausted') — silently returning 40% fewer labels would
    // corrupt the evaluation set, which is our data, not corpus data.
    expect(DEFAULT_FAILURE_BUDGET).toBe(0.05)
  })

  it('records cache minimums that are not monotonic across generations', () => {
    // The trap this table exists for: a system prompt below its model's
    // minimum silently does not cache. No error, cache_creation_input_tokens
    // comes back 0, and the cost multiplies across every call in the run.
    // Haiku needs FOUR TIMES what Sonnet does, so "newer needs less" is wrong.
    expect(CACHE_MINIMUM_TOKENS['claude-haiku-4-5']).toBe(4096)
    expect(CACHE_MINIMUM_TOKENS['claude-sonnet-5']).toBe(1024)
    expect(CACHE_MINIMUM_TOKENS['claude-opus-5']).toBe(512)
    expect(CACHE_MINIMUM_TOKENS['claude-haiku-4-5']).toBeGreaterThan(
      CACHE_MINIMUM_TOKENS['claude-sonnet-5'] ?? 0,
    )
  })

  it('returns undefined for an unlisted model rather than a default', () => {
    // The client must decide explicitly what to do about an unknown model.
    // A silent fallback here would reintroduce exactly the no-caching failure.
    expect(CACHE_MINIMUM_TOKENS['claude-not-a-model']).toBeUndefined()
  })
})
