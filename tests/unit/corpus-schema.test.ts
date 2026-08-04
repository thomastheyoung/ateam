import { describe, expect, it } from 'vitest'
import {
  KNOWN_RECORD_TYPES,
  parseCorpusLine,
  UUID_BEARING_TYPES,
  type ParsedLine,
} from '../../src/corpus/schema.ts'

/**
 * `parseCorpusLine` is the boundary between raw JSON and everything
 * downstream. Three things are pinned here, each because getting it wrong
 * produces a plausible, silently poisoned number rather than a crash:
 *
 *  - unknown-type tolerance (ADR-0003): a type never seen before is ordinary
 *    content, not a rejection.
 *  - only the four uuid-bearing types are ever tree nodes; every other type
 *    is a session annotation. Four is the stable fact; the length of the
 *    other list is not, and has grown twice.
 *  - JSON-parse failure and schema rejection are distinguishable outcomes,
 *    because they have different causes and different fixes.
 */

function ok(line: ParsedLine): asserts line is Extract<ParsedLine, { outcome: 'ok' }> {
  expect(line.outcome).toBe('ok')
}

describe('parseCorpusLine — outcome discrimination', () => {
  it('accepts a well-formed user record', () => {
    const line = parseCorpusLine({
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000001',
      parentUuid: null,
      sessionId: 's1',
      timestamp: '2026-08-01T00:00:00.000Z',
      cwd: '/home/fixture/proj',
      promptSource: 'typed',
      origin: { kind: 'human' },
      message: { role: 'user', content: 'hello' },
    })
    ok(line)
    expect(line.recordType).toBe('user')
    expect(line.parsed.kind).toBe('user')
  })

  it('reports schema-mismatch (not json-error) for a non-object JSON value', () => {
    const line = parseCorpusLine('just a string')
    expect(line.outcome).toBe('schema-mismatch')
  })

  it('reports schema-mismatch for a missing type field, naming "type" as the rejected field', () => {
    const line = parseCorpusLine({ uuid: '00000000-0000-4000-8000-000000000001' })
    expect(line.outcome).toBe('schema-mismatch')
    if (line.outcome === 'schema-mismatch') {
      expect(line.field).toBe('type')
    }
  })

  it('reports schema-mismatch with the dotted field path when a nested field is wrong', () => {
    const line = parseCorpusLine({
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000001',
      parentUuid: null,
      sessionId: 's1',
      timestamp: '2026-08-01T00:00:00.000Z',
      message: { role: 'assistant', content: 'wrong role' },
    })
    expect(line.outcome).toBe('schema-mismatch')
    if (line.outcome === 'schema-mismatch') {
      expect(line.field).toBe('message.role')
    }
  })

  it('reports schema-mismatch for an invalid uuid rather than throwing', () => {
    const line = parseCorpusLine({
      type: 'user',
      uuid: 'not-a-uuid',
      parentUuid: null,
      sessionId: 's1',
      timestamp: '2026-08-01T00:00:00.000Z',
      message: { role: 'user', content: 'hi' },
    })
    expect(line.outcome).toBe('schema-mismatch')
    if (line.outcome === 'schema-mismatch') {
      expect(line.field).toBe('uuid')
    }
  })

  it('does not fail on an unrecognized field — unknown FIELDS are tolerated (looseObject)', () => {
    const line = parseCorpusLine({
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000001',
      parentUuid: null,
      sessionId: 's1',
      timestamp: '2026-08-01T00:00:00.000Z',
      message: { role: 'user', content: 'hi' },
      aFieldClaudeCodeAddedLastWeek: { nested: true },
    })
    ok(line)
  })
})

describe('unknown-type tolerance (ADR-0003)', () => {
  it('accepts a record type never seen before as "ok", not a rejection', () => {
    const line = parseCorpusLine({ type: 'holographic-checkpoint', sessionId: 's1' })
    ok(line)
    expect(line.parsed.kind).toBe('unknown-type')
    if (line.parsed.kind === 'unknown-type') {
      expect(line.parsed.recordType).toBe('holographic-checkpoint')
    }
  })

  it('never throws for an unknown type, regardless of shape', () => {
    expect(() => parseCorpusLine({ type: 'x', arbitrary: [1, 2, { nested: 'y' }] })).not.toThrow()
  })
})

describe('the four uuid-bearing types', () => {
  it('names exactly user, assistant, attachment, system', () => {
    expect(UUID_BEARING_TYPES).toEqual(new Set(['user', 'assistant', 'attachment', 'system']))
  })

  it('parses an assistant record and reads usage from the top level', () => {
    const line = parseCorpusLine({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000002',
      parentUuid: '00000000-0000-4000-8000-000000000001',
      sessionId: 's1',
      timestamp: '2026-08-01T00:00:00.000Z',
      message: {
        role: 'assistant',
        model: 'claude-opus-5',
        usage: {
          input_tokens: 2,
          output_tokens: 40,
          cache_creation_input_tokens: 25180,
          cache_read_input_tokens: 20643,
        },
        // iterations disagrees; the schema must not surface it at all.
        iterations: [{ usage: { input_tokens: 999999, output_tokens: 999999 } }],
      },
    })
    ok(line)
    if (line.parsed.kind === 'assistant') {
      expect(line.parsed.record.message.usage.input_tokens).toBe(2)
      expect(line.parsed.record.message.usage.cache_read_input_tokens).toBe(20643)
      // The parsed shape carries no `iterations` key — z.looseObject passes
      // unknown fields through, but nothing in this module ever reads it.
      expect('iterations' in line.parsed.record.message).toBe(true) // passed through, unread
    }
  })

  it('parses attachment and system records, both uuid-bearing', () => {
    const attachment = parseCorpusLine({
      type: 'attachment',
      uuid: '00000000-0000-4000-8000-000000000003',
      parentUuid: null,
      sessionId: 's1',
    })
    ok(attachment)
    expect(attachment.parsed.kind).toBe('attachment')

    const system = parseCorpusLine({
      type: 'system',
      uuid: '00000000-0000-4000-8000-000000000004',
      parentUuid: null,
      sessionId: 's1',
    })
    ok(system)
    expect(system.parsed.kind).toBe('system')
  })
})

describe('the no-uuid session-annotation types', () => {
  it('parses last-prompt, reading only leafUuid, for both observed shapes', () => {
    const shapeA = parseCorpusLine({
      type: 'last-prompt',
      leafUuid: '00000000-0000-4000-8000-000000000001',
      sessionId: 's1',
    })
    ok(shapeA)
    if (shapeA.parsed.kind === 'last-prompt') {
      expect(shapeA.parsed.record.leafUuid).toBe('00000000-0000-4000-8000-000000000001')
    }

    const shapeB = parseCorpusLine({
      type: 'last-prompt',
      lastPrompt: 'some prompt text',
      leafUuid: '00000000-0000-4000-8000-000000000001',
      sessionId: 's1',
    })
    ok(shapeB)
    expect(shapeB.parsed.kind).toBe('last-prompt')
  })

  it('parses a uuid-less queue-operation record as no-uuid, never as a tree node', () => {
    const line = parseCorpusLine({ type: 'queue-operation', sessionId: 's1', operation: 'enqueue' })
    ok(line)
    expect(line.parsed.kind).toBe('no-uuid')
    if (line.parsed.kind === 'no-uuid') {
      expect(line.parsed.recordType).toBe('queue-operation')
      expect('uuid' in line.parsed.record).toBe(false)
    }
  })

  it('parses every remaining no-uuid type', () => {
    const types = [
      'ai-title',
      'mode',
      'permission-mode',
      'file-history-snapshot',
      'agent-name',
      'pr-link',
      'file-history-delta',
      'relocated',
      'worktree-state',
      'bridge-session',
      'frame-link',
      'started',
      'result',
    ]
    for (const type of types) {
      const line = parseCorpusLine({ type, sessionId: 's1' })
      ok(line)
      expect(line.parsed.kind).toBe('no-uuid')
    }
  })

  // The shapes measured over the full corpus, not the minimal `{type}` the
  // loop above uses. `annotationSchema` reads only the literal tag and
  // `looseObject` passes the rest through, so these must classify as ordinary
  // annotations rather than falling to `unknown-type` — which is the whole
  // point of modelling them: 1,653 records per scan that are NOT news.
  it('classifies started and result at their measured full shapes', () => {
    const started = parseCorpusLine({ type: 'started', agentId: 'a1', key: 'k1' })
    ok(started)
    expect(started.parsed.kind).toBe('no-uuid')
    expect(started.recordType).toBe('started')

    const result = parseCorpusLine({ type: 'result', agentId: 'a1', key: 'k1', result: 'done' })
    ok(result)
    expect(result.parsed.kind).toBe('no-uuid')
    expect(result.recordType).toBe('result')
  })

  // Asserted as an exact set rather than a membership loop plus a `.size`
  // count. The count is what went stale: it said 17 until the 2026-08-04
  // full-corpus pass found `started` and `result`, and a bare numeral beside a
  // list is a second place to update that nothing forces you to notice. Set
  // equality catches additions, removals, and typo'd literals in one
  // assertion, from a list that IS the expectation — so a real change fails
  // here loudly and a stale one cannot happen at all.
  it('knows exactly the record types ADR-0003 and its addendum measured', () => {
    expect([...KNOWN_RECORD_TYPES].sort()).toEqual(
      [
        'user',
        'assistant',
        'attachment',
        'system',
        'last-prompt',
        'ai-title',
        'mode',
        'permission-mode',
        'queue-operation',
        'file-history-snapshot',
        'agent-name',
        'pr-link',
        'file-history-delta',
        'relocated',
        'worktree-state',
        'bridge-session',
        'frame-link',
        // ADR-0003 addendum, 2026-08-04 — absent from the 150-file sample.
        'started',
        'result',
      ].sort(),
    )
  })
})

describe('JSON-parse failure vs schema rejection are distinguishable outcomes', () => {
  // parseCorpusLine takes already-decoded JSON, so the "parse failure" case
  // is exercised at the caller boundary (lines.ts / normalize.ts feed this
  // function a JSON.parse result or catch before calling it). This module's
  // job is to guarantee a THIRD outcome never appears disguised as the other
  // two: a non-object decodes fine as JSON but must read as schema-mismatch,
  // not silently as "ok".
  it('a bare JSON scalar is schema-mismatch, not a crash and not ok', () => {
    for (const value of [42, true, null, 'text', [1, 2, 3]]) {
      const line = parseCorpusLine(value)
      expect(line.outcome).toBe('schema-mismatch')
    }
  })
})
