import { describe, expect, it } from 'vitest'
import { asProjectDir } from '../../src/domain/ids.ts'
import type { CorpusFile } from '../../src/domain/corpus.ts'
import { normalizeFile } from '../../src/corpus/normalize.ts'
import { corpusFixture, readFixture } from '../helpers/fixtures.ts'

/**
 * `normalizeFile` is pure given `(file, bytes)`, so every test here follows
 * the same shape: build a minimal `CorpusFile` pointing at a real fixture
 * under `fixtures/corpus/`, read its bytes with `readFixture` (never
 * `src/corpus/fs.ts` — that module is the sole filesystem choke point for
 * PRODUCTION code, and `tests/setup.ts`'s guard would reject a real corpus
 * path anyway), and assert on the returned `SessionBundle`.
 *
 * Fixture bytes are read as UTF-8 text and re-encoded with `Buffer.from`
 * rather than read as raw bytes, matching every other unit test's convention
 * (`corpus-lines.test.ts`) and `normalizeFile`'s own contract: it takes
 * `Buffer`, and `readFixture` already proved (fixtures.test.ts) that these
 * files round-trip through UTF-8 without loss — none of them exercise the
 * partial-multi-byte-sequence case `lines.ts` is the one to test.
 */

function fileFor(path: string, overrides: Partial<CorpusFile> = {}): CorpusFile {
  return {
    path,
    projectDir: asProjectDir('-home-fixture-proj'),
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: 0,
    mtimeMs: 0,
    ...overrides,
  }
}

function bytesFor(...segments: readonly string[]): Buffer {
  return Buffer.from(readFixture('corpus', ...segments), 'utf8')
}

/** Normalizes one fixture by name, with a `CorpusFile` pointing at it. */
function normalizeFixture(name: string, overrides: Partial<CorpusFile> = {}) {
  const path = corpusFixture(name)
  return normalizeFile(fileFor(path, overrides), bytesFor(name))
}

describe('normalizeFile — throws nothing for data problems (Zone 1)', () => {
  it('never throws across every hand-built fixture', () => {
    const fixtures = [
      'branched-conversation.jsonl',
      'cache-heavy-iterations-mismatch.jsonl',
      'duplicate-uuid.jsonl',
      'filter-table.jsonl',
      'hostile-input.jsonl',
      'malformed-line.jsonl',
      'multiple-session-ids.jsonl',
      'no-last-prompt.jsonl',
      'no-trailing-newline.jsonl',
      'orphan-and-cycle.jsonl',
      'queue-operation-no-uuid.jsonl',
      'unknown-type.jsonl',
      'unresolvable-leaf.jsonl',
    ]
    for (const name of fixtures) {
      expect(() => normalizeFixture(name)).not.toThrow()
    }
  })

  it('emits a bundle even for a file with zero uuid-bearing records (store invariant 5)', () => {
    // A file consisting only of the fixture-note (x-fixture-note, itself an
    // unknown-type record) and nothing else has no user/assistant/attachment/
    // system records at all. Reuse queue-operation-no-uuid.jsonl's shape by
    // constructing bytes directly, since every checked-in fixture happens to
    // carry at least one uuid-bearing record for its own purposes.
    const file = fileFor('/home/fixture/proj/s-empty.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"no uuid-bearing records"}',
        '{"type":"queue-operation","sessionId":"s-empty","operation":"enqueue"}',
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.records).toEqual([])
    expect(bundle.prompts).toEqual([])
    expect(bundle.turns).toEqual([])
    // sessionId falls back to the filename stem, since no record carried one.
    expect(bundle.sessionId).toBe('s-empty')
  })
})

describe('normalizeFile — store invariant 1: every Prompt/Turn uuid appears in records', () => {
  it('holds across every fixture with at least one uuid-bearing record', () => {
    const fixtures = [
      'branched-conversation.jsonl',
      'cache-heavy-iterations-mismatch.jsonl',
      'duplicate-uuid.jsonl',
      'filter-table.jsonl',
      'multiple-session-ids.jsonl',
      'no-last-prompt.jsonl',
      'orphan-and-cycle.jsonl',
      'queue-operation-no-uuid.jsonl',
      'unknown-type.jsonl',
      'unresolvable-leaf.jsonl',
    ]
    for (const name of fixtures) {
      const bundle = normalizeFixture(name)
      const recordUuids = new Set(bundle.records.map((r) => r.uuid))
      for (const prompt of bundle.prompts) expect(recordUuids.has(prompt.uuid)).toBe(true)
      for (const turn of bundle.turns) expect(recordUuids.has(turn.uuid)).toBe(true)
    }
  })

  it('duplicate-uuid.jsonl: a record tree.ts drops does not appear in records, prompts, or turns', () => {
    const bundle = normalizeFixture('duplicate-uuid.jsonl')
    // Root + first occurrence of the duplicated uuid = 2 surviving records,
    // not 4 (root + three occurrences).
    expect(bundle.records).toHaveLength(2)
    expect(bundle.prompts).toHaveLength(2)

    const uuids = bundle.records.map((r) => r.uuid)
    expect(uuids).toEqual([
      '00000000-0000-4000-8000-000000000801',
      '00000000-0000-4000-8000-000000000802',
    ])

    // KEEP-FIRST: the surviving prompt's text is the FIRST occurrence's text.
    const survivor = bundle.prompts.find((p) => p.uuid === '00000000-0000-4000-8000-000000000802')
    expect(survivor?.text).toBe('first occurrence — this is the one that must survive KEEP-FIRST')

    // Exactly two duplicate-uuid anomalies (ADR-0003 addendum: once per
    // occurrence AFTER the first — three occurrences yields two).
    const dupeAnomalies = bundle.anomalies.filter((a) => a.kind === 'duplicate-uuid')
    expect(dupeAnomalies).toHaveLength(2)
  })
})

describe('normalizeFile — store invariant 2: a Prompt is emitted for EVERY user record', () => {
  it('filter-table.jsonl: 13 user records in, 13 prompts out, exactly 4 marked isHuman', () => {
    const bundle = normalizeFixture('filter-table.jsonl')
    expect(bundle.prompts).toHaveLength(13)

    const humanPrompts = bundle.prompts.filter((p) => p.isHuman)
    expect(humanPrompts).toHaveLength(4)
    const humanTexts = humanPrompts.map((p) => p.text).sort()
    expect(humanTexts).toEqual(
      [
        'refactor this module',
        'yes, do that',
        'and then run the tests',
        'can you extract the content from this image?',
      ].sort(),
    )

    // The sdk+human+array-with-no-text-block row (0x00d) must still be a
    // Prompt — just not a human one, and with empty text since extractText
    // found nothing (store invariant 3, checked below in its own test).
    const imageOnly = bundle.prompts.find((p) => p.uuid === '00000000-0000-4000-8000-00000000000d')
    expect(imageOnly).toBeDefined()
    expect(imageOnly?.isHuman).toBe(false)
  })

  it('never omits a machine-authored user record from prompts, even when its text is empty', () => {
    const bundle = normalizeFixture('filter-table.jsonl')
    // The tool-result-as-user record (0x001) has no promptSource/origin at
    // all and array content with no text block: extractText finds nothing.
    const toolResult = bundle.prompts.find((p) => p.uuid === '00000000-0000-4000-8000-000000000001')
    expect(toolResult).toBeDefined()
    expect(toolResult?.isHuman).toBe(false)
    expect(toolResult?.text).toBe('')
  })
})

describe("normalizeFile — store invariant 3: text = extractText(content) ?? ''", () => {
  it('a rejected prompt carries empty string, never null or undefined, and is not human', () => {
    const bundle = normalizeFixture('filter-table.jsonl')
    const imageOnly = bundle.prompts.find((p) => p.uuid === '00000000-0000-4000-8000-00000000000d')
    expect(imageOnly?.text).toBe('')
    expect(imageOnly?.isHuman).toBe(false)
  })
})

describe('normalizeFile — store invariant 4: Prompt/Turn timestamp is non-null', () => {
  it('every prompt and turn timestamp is a string across all fixtures', () => {
    const fixtures = [
      'branched-conversation.jsonl',
      'filter-table.jsonl',
      'cache-heavy-iterations-mismatch.jsonl',
      'duplicate-uuid.jsonl',
    ]
    for (const name of fixtures) {
      const bundle = normalizeFixture(name)
      for (const prompt of bundle.prompts) {
        expect(typeof prompt.timestamp).toBe('string')
      }
      for (const turn of bundle.turns) {
        expect(typeof turn.timestamp).toBe('string')
      }
    }
  })

  it('attachment/system records (never producing a Prompt or Turn) may carry a null timestamp on the skeleton', () => {
    // No fixture carries a bare attachment/system record with an absent
    // timestamp, so this constructs one directly to exercise the gap store
    // invariant 4 depends on: AttachmentRecord/SystemRecord's `timestamp` is
    // `.optional()` in schema.ts, unlike UserRecord/AssistantRecord's
    // required Timestamp.
    const file = fileFor('/home/fixture/proj/s-attach.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"bare attachment, no timestamp"}',
        JSON.stringify({
          type: 'attachment',
          uuid: '00000000-0000-4000-8000-00000000f001',
          parentUuid: null,
          sessionId: 's-attach',
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.records).toHaveLength(1)
    expect(bundle.records[0]?.timestamp).toBeNull()
    expect(bundle.prompts).toEqual([])
    expect(bundle.turns).toEqual([])
  })
})

describe('normalizeFile — store invariant 5: zero-uuid-record files still emit a bundle', () => {
  it('queue-operation-no-uuid.jsonl: tallies queue-operation without inserting it, and without an anomaly FOR IT', () => {
    const bundle = normalizeFixture('queue-operation-no-uuid.jsonl')
    expect(bundle.unknownTypeCounts['queue-operation']).toBe(1)
    // 'no-uuid' kind: NO anomaly at all for queue-operation itself, per
    // ADR-0003 addendum and SessionBundle's cardinality doc — even though
    // this file's only OTHER anomaly is the fixture-note line's own
    // unknown-record-type (every fixture's line 1 is x-fixture-note, an
    // unrecognised type by construction; see the dedicated test below).
    expect(bundle.anomalies.filter((a) => a.kind !== 'unknown-record-type')).toEqual([])
    expect(
      bundle.anomalies.some(
        (a) => a.kind === 'unknown-record-type' && a.detail.includes('queue-operation'),
      ),
    ).toBe(false)
    // queue-operation carries no uuid, so it must not appear in records.
    expect(bundle.records).toHaveLength(1) // just the one user record
    expect(bundle.records[0]?.type).toBe('user')
  })
})

describe('normalizeFile — anomaly emission switches on parsed.kind, not recordType', () => {
  it('unknown-type.jsonl: an unrecognised type tallies AND emits unknown-record-type once for IT specifically', () => {
    const bundle = normalizeFixture('unknown-type.jsonl')
    expect(bundle.unknownTypeCounts['holographic-checkpoint']).toBe(1)
    const anomalies = bundle.anomalies.filter(
      (a) => a.kind === 'unknown-record-type' && a.detail.includes('holographic-checkpoint'),
    )
    expect(anomalies).toHaveLength(1)
  })

  it('queue-operation (a NO_UUID_TYPES member) tallies but never triggers unknown-record-type for itself', () => {
    const bundle = normalizeFixture('queue-operation-no-uuid.jsonl')
    expect(
      bundle.anomalies.some(
        (a) => a.kind === 'unknown-record-type' && a.detail.includes('queue-operation'),
      ),
    ).toBe(false)
  })

  it('unknown-record-type fires at most once per (file, type) even with repeats', () => {
    const file = fileFor('/home/fixture/proj/s-repeat.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"repeated unknown type"}',
        '{"type":"widget-event","sessionId":"s-repeat","n":1}',
        '{"type":"widget-event","sessionId":"s-repeat","n":2}',
        '{"type":"widget-event","sessionId":"s-repeat","n":3}',
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.unknownTypeCounts['widget-event']).toBe(3)
    // Two DISTINCT (file, type) pairs in this fixture — x-fixture-note and
    // widget-event — so two unknown-record-type anomalies overall, one per
    // pair; the assertion below isolates widget-event's own.
    const anomalies = bundle.anomalies.filter(
      (a) => a.kind === 'unknown-record-type' && a.detail.includes('widget-event'),
    )
    expect(anomalies).toHaveLength(1)
    // First-sighting line: 1 is the fixture-note (itself unknown-type, its
    // own tally), so the first widget-event is line 2.
    expect(anomalies[0]?.line).toBe(2)
  })

  it('x-fixture-note itself tallies and anomalizes once, exactly like any other unknown type', () => {
    // Every fixture's line 1 is x-fixture-note, an unknown-type record by
    // construction (fixtures.test.ts's expectFixtureNote relies on this).
    // normalizeFile has no special-case for it, so it is tallied and
    // anomalized like any other unrecognised type.
    const bundle = normalizeFixture('queue-operation-no-uuid.jsonl')
    expect(bundle.unknownTypeCounts['x-fixture-note']).toBe(1)
    expect(bundle.anomalies.some((a) => a.kind === 'unknown-record-type')).toBe(true)
  })
})

describe('normalizeFile — corrupt-line and schema-mismatch anomalies', () => {
  it('malformed-line.jsonl: corrupt-line fires once, and the record after it still parses', () => {
    const bundle = normalizeFixture('malformed-line.jsonl')
    const corrupt = bundle.anomalies.filter((a) => a.kind === 'corrupt-line')
    expect(corrupt).toHaveLength(1)
    // Both surrounding user records made it into prompts — the corrupt line
    // does not poison the rest of the file.
    expect(bundle.prompts).toHaveLength(2)
    expect(bundle.prompts.map((p) => p.text)).toEqual([
      'before the bad line',
      'after the bad line — must still parse',
    ])
  })

  it('a schema-mismatch line names its rejected field and does not appear in records', () => {
    const file = fileFor('/home/fixture/proj/s-mismatch.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"bad user record"}',
        JSON.stringify({
          type: 'user',
          // uuid deliberately omitted: fails UserRecord's schema.
          parentUuid: null,
          sessionId: 's-mismatch',
          timestamp: '2026-08-01T00:00:00.000Z',
          message: { role: 'user', content: 'hi' },
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    const mismatches = bundle.anomalies.filter((a) => a.kind === 'schema-mismatch')
    expect(mismatches).toHaveLength(1)
    expect(mismatches[0]?.field).toBe('uuid')
    expect(bundle.records).toEqual([])
    expect(bundle.prompts).toEqual([])
  })
})

describe('normalizeFile — multiple-session-ids: once per file, keep-first', () => {
  it('multiple-session-ids.jsonl: exactly one anomaly, and sessionId is the FIRST seen', () => {
    const bundle = normalizeFixture('multiple-session-ids.jsonl')
    const anomalies = bundle.anomalies.filter((a) => a.kind === 'multiple-session-ids')
    expect(anomalies).toHaveLength(1)
    expect(bundle.sessionId).toBe('s-alpha')
    // A property of the session, not any one record.
    expect(anomalies[0]?.line).toBeNull()
  })
})

describe('normalizeFile — tree anomalies are merged in', () => {
  it('orphan-and-cycle.jsonl: orphan-record and cycle both appear, file-ordered', () => {
    const bundle = normalizeFixture('orphan-and-cycle.jsonl')
    const kinds = bundle.anomalies.map((a) => a.kind)
    expect(kinds).toContain('orphan-record')
    expect(kinds).toContain('cycle')

    // Merged stream stays line-ordered: this fixture's orphan is at an
    // earlier line than its cycle, and no corrupt-line/schema-mismatch/
    // unknown-record-type anomaly in this file has a line between them, so
    // orphan-record must still precede cycle in the merged, file-ordered
    // output — the same guarantee tree.ts documents for its own anomalies,
    // extended across the merge.
    const orphanIdx = kinds.indexOf('orphan-record')
    const cycleIdx = kinds.indexOf('cycle')
    expect(orphanIdx).toBeLessThan(cycleIdx)
  })

  it('branched-conversation.jsonl: onFinalPath excludes the abandoned branch on both records and prompts', () => {
    const bundle = normalizeFixture('branched-conversation.jsonl')
    const abandoned = bundle.prompts.find((p) => p.uuid === '00000000-0000-4000-8000-000000000203')
    expect(abandoned).toBeDefined()
    // 0203 is a real, human prompt — just not on the path to the true leaf.
    expect(abandoned?.isHuman).toBe(true)
    expect(abandoned?.onFinalPath).toBe(false)

    const finalPrompt = bundle.prompts.find(
      (p) => p.uuid === '00000000-0000-4000-8000-000000000204',
    )
    expect(finalPrompt?.onFinalPath).toBe(true)

    const abandonedRecord = bundle.records.find(
      (r) => r.uuid === '00000000-0000-4000-8000-000000000203',
    )
    expect(abandonedRecord?.onFinalPath).toBe(false)

    expect(bundle.leafUuid).toBe('00000000-0000-4000-8000-000000000204')
  })
})

describe('normalizeFile — token accounting: top-level usage only, iterations never read', () => {
  it('cache-heavy-iterations-mismatch.jsonl: input:2 / cacheRead:20643 / cacheCreation:25180, 999999 nowhere', () => {
    const bundle = normalizeFixture('cache-heavy-iterations-mismatch.jsonl')
    expect(bundle.turns).toHaveLength(1)
    const [turn] = bundle.turns
    expect(turn?.usage).toEqual({
      input: 2,
      output: 40,
      cacheCreation: 25180,
      cacheRead: 20643,
    })

    // The tripwire: iterations' decoy value (999999) must appear nowhere in
    // the bundle at all, not just absent from usage.
    const serialized = JSON.stringify(bundle)
    expect(serialized).not.toContain('999999')
    expect(serialized).not.toContain('888888')
  })

  it('defaults both optional cache fields to 0 when the record omits them', () => {
    const file = fileFor('/home/fixture/proj/s-nocache.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"no cache fields at all"}',
        JSON.stringify({
          type: 'assistant',
          uuid: '00000000-0000-4000-8000-00000000f100',
          parentUuid: null,
          sessionId: 's-nocache',
          timestamp: '2026-08-01T00:00:00.000Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5',
            usage: { input_tokens: 7, output_tokens: 3 },
          },
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.turns[0]?.usage).toEqual({
      input: 7,
      output: 3,
      cacheCreation: 0,
      cacheRead: 0,
    })
  })
})

describe('normalizeFile — leafUuid: last last-prompt by file position', () => {
  it('branched-conversation.jsonl: the SECOND (later) last-prompt wins, not the numerically larger uuid', () => {
    const bundle = normalizeFixture('branched-conversation.jsonl')
    expect(bundle.leafUuid).toBe('00000000-0000-4000-8000-000000000204')
  })

  it('no-last-prompt.jsonl: falls back to the latest reachable timestamp and reports missing-leaf', () => {
    const bundle = normalizeFixture('no-last-prompt.jsonl')
    expect(bundle.leafUuid).toBe('00000000-0000-4000-8000-000000000303')
    const missing = bundle.anomalies.filter((a) => a.kind === 'missing-leaf')
    expect(missing).toHaveLength(1)
  })

  it('unresolvable-leaf.jsonl: a dangling leafUuid falls back to rule 3, not rule 2 (crash) or a thrown error', () => {
    const bundle = normalizeFixture('unresolvable-leaf.jsonl')
    expect(bundle.leafUuid).toBe('00000000-0000-4000-8000-000000000702')
    expect(bundle.anomalies.some((a) => a.kind === 'missing-leaf')).toBe(true)
  })
})

describe('normalizeFile — claudeCodeVersion', () => {
  // This block once asserted "is always null: no schema carries a version
  // field", which was true of `schema.ts` and false of the corpus — `version`
  // is present on 100% of all four uuid-bearing types across 400 measured
  // files. The test passed because the schema did not model what nobody had
  // looked for, which is a test encoding a gap rather than a property.
  it('captures the version the records carry', () => {
    const bundle = normalizeFixture('branched-conversation.jsonl')
    expect(bundle.claudeCodeVersion).toBe('2.1.215')
  })

  it('keeps the FIRST version seen, since the corpus measures it constant per file', () => {
    const bytes = Buffer.from(
      [
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000ff01',
          parentUuid: null,
          sessionId: 's-ver',
          timestamp: '2026-08-01T00:00:00.000Z',
          version: '2.1.100',
          message: { role: 'user', content: 'first' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000ff02',
          parentUuid: '00000000-0000-4000-8000-00000000ff01',
          sessionId: 's-ver',
          timestamp: '2026-08-01T00:00:01.000Z',
          version: '9.9.999',
          message: { role: 'user', content: 'second' },
        }),
      ].join('\n'),
    )
    expect(normalizeFile(fileFor('/p/versions.jsonl'), bytes).claudeCodeVersion).toBe('2.1.100')
  })

  it('is null when no uuid-bearing record carries one', () => {
    // Annotation-only and pre-version files: no uuid-less type carries
    // `version`, so there is nothing to capture and null is the honest answer.
    const bundle = normalizeFixture('queue-operation-no-uuid.jsonl')
    expect(bundle.claudeCodeVersion).toBeNull()
  })
})

describe('normalizeFile — determinism: every array is file order, ascending, never sorted', () => {
  it('records/prompts/turns follow file position, not timestamp or uuid', () => {
    // hostile-input.jsonl's records are strictly ascending in both uuid and
    // timestamp already, so use branched-conversation.jsonl (whose last-prompt
    // rewind means later text does not correspond to a later uuid) plus an
    // explicit out-of-timestamp-order synthetic file to actually distinguish
    // "file order" from "sorted order".
    const file = fileFor('/home/fixture/proj/s-order.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"out-of-timestamp-order records"}',
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000a002',
          parentUuid: null,
          sessionId: 's-order',
          timestamp: '2026-08-01T00:00:05.000Z', // LATER timestamp, FIRST in file
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'second in time, first in file' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000a001',
          parentUuid: '00000000-0000-4000-8000-00000000a002',
          sessionId: 's-order',
          timestamp: '2026-08-01T00:00:01.000Z', // EARLIER timestamp, SECOND in file
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'first in time, second in file' },
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    // File order preserved: uuid ...a002 (later timestamp) comes first,
    // exactly as it appeared in the byte stream — a timestamp sort would
    // reverse this.
    expect(bundle.records.map((r) => r.uuid)).toEqual([
      '00000000-0000-4000-8000-00000000a002',
      '00000000-0000-4000-8000-00000000a001',
    ])
    expect(bundle.prompts.map((p) => p.uuid)).toEqual([
      '00000000-0000-4000-8000-00000000a002',
      '00000000-0000-4000-8000-00000000a001',
    ])
  })

  it('calling normalizeFile twice on identical bytes produces identical bundles (scan-twice-identical)', () => {
    const first = normalizeFixture('branched-conversation.jsonl')
    const second = normalizeFixture('branched-conversation.jsonl')
    expect(first).toEqual(second)
  })
})

describe('normalizeFile — sessionId fallback when no record carries one', () => {
  it('falls back to the filename stem when the file has no sessionId-bearing record at all', () => {
    const file = fileFor('/home/fixture/proj/s-stem-fallback.jsonl')
    const bytes = Buffer.from('{"type":"x-fixture-note","note":"nothing else"}', 'utf8')
    const bundle = normalizeFile(file, bytes)
    expect(bundle.sessionId).toBe('s-stem-fallback')
  })
})

describe('normalizeFile — hostile input never throws and round-trips unicode/ANSI bytes verbatim', () => {
  it('parses the ~1MB line and preserves unicode/ANSI content in prompt text', () => {
    const bundle = normalizeFixture('hostile-input.jsonl')
    expect(bundle.prompts.length).toBeGreaterThan(0)
    const bigOne = bundle.prompts.find((p) => p.text.length > 1000)
    expect(bigOne).toBeDefined()
    const ansiOne = bundle.prompts.find((p) => p.text.includes('\x1b['))
    expect(ansiOne).toBeDefined()
  })
})

describe('normalizeFile — a `user` record with cwd absent', () => {
  it('falls back to null, not undefined or a crash, exactly like gitBranch', () => {
    const file = fileFor('/home/fixture/proj/s-nocwd.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"no cwd field"}',
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000f200',
          parentUuid: null,
          sessionId: 's-nocwd',
          timestamp: '2026-08-01T00:00:00.000Z',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'no cwd on this record' },
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.prompts[0]?.cwd).toBeNull()
  })
})

describe('normalizeFile — attachment/system records with a non-null parentUuid', () => {
  it('a system record parented under another record in the file is a normal skeleton, not an orphan', () => {
    const file = fileFor('/home/fixture/proj/s-system.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"system record parented under a user record"}',
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000f301',
          parentUuid: null,
          sessionId: 's-system',
          timestamp: '2026-08-01T00:00:00.000Z',
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'root' },
        }),
        JSON.stringify({
          type: 'system',
          uuid: '00000000-0000-4000-8000-00000000f302',
          parentUuid: '00000000-0000-4000-8000-00000000f301',
          sessionId: 's-system',
          timestamp: '2026-08-01T00:00:01.000Z',
        }),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    // Both uuid-bearing records land in `records`. The root `user` record
    // does produce a `Prompt` (store invariant 2); the `system` record
    // produces neither a `Prompt` nor a `Turn` — it carries no prompt text
    // and no token usage — but it IS a normal, non-orphaned skeleton, parented
    // under the user record rather than promoted to root.
    expect(bundle.records).toHaveLength(2)
    const systemRecord = bundle.records.find(
      (r) => r.uuid === '00000000-0000-4000-8000-00000000f302',
    )
    expect(systemRecord?.type).toBe('system')
    expect(systemRecord?.parentUuid).toBe('00000000-0000-4000-8000-00000000f301')
    expect(bundle.anomalies.some((a) => a.kind === 'orphan-record')).toBe(false)
    expect(bundle.prompts).toHaveLength(1)
    expect(bundle.prompts[0]?.uuid).toBe('00000000-0000-4000-8000-00000000f301')
    expect(bundle.turns).toEqual([])
  })
})

describe('normalizeFile — duplicate assistant (turn) uuids are dropped exactly like duplicate user uuids', () => {
  it('keeps only the first Turn for a duplicated assistant uuid', () => {
    const file = fileFor('/home/fixture/proj/s-dup-turn.jsonl')
    const assistantRecord = (n: number, model: string) =>
      JSON.stringify({
        type: 'assistant',
        uuid: '00000000-0000-4000-8000-00000000f400',
        parentUuid: null,
        sessionId: 's-dup-turn',
        timestamp: `2026-08-01T00:00:0${String(n)}.000Z`,
        message: {
          role: 'assistant',
          model,
          usage: {
            input_tokens: n,
            output_tokens: n,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      })
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"duplicate assistant uuid"}',
        assistantRecord(1, 'claude-opus-5'),
        assistantRecord(2, 'claude-opus-4-8'),
      ].join('\n'),
      'utf8',
    )
    const bundle = normalizeFile(file, bytes)
    expect(bundle.turns).toHaveLength(1)
    expect(bundle.turns[0]?.model).toBe('claude-opus-5') // KEEP-FIRST
    expect(bundle.records).toHaveLength(1)
    const dupeAnomalies = bundle.anomalies.filter((a) => a.kind === 'duplicate-uuid')
    expect(dupeAnomalies).toHaveLength(1)
  })
})

describe('normalizeFile — merged anomaly sort: both-null and mixed-null line comparisons', () => {
  it('two file-scoped (null-line) anomalies in one file sort stably relative to each other', () => {
    // multiple-session-ids (null line) plus a file with no last-prompt at all
    // (missing-leaf, also null line) — both file-scoped, exercising the
    // `a.line === null && b.line === null` tie branch in the merge sort.
    const file = fileFor('/home/fixture/proj/s-double-null.jsonl')
    const bytes = Buffer.from(
      [
        '{"type":"x-fixture-note","note":"two null-line anomalies: multiple-session-ids and missing-leaf"}',
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000f501',
          parentUuid: null,
          sessionId: 's-alpha-double',
          timestamp: '2026-08-01T00:00:00.000Z',
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'root, session alpha' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: '00000000-0000-4000-8000-00000000f502',
          parentUuid: '00000000-0000-4000-8000-00000000f501',
          sessionId: 's-beta-double',
          timestamp: '2026-08-01T00:00:01.000Z',
          cwd: '/home/fixture/proj',
          promptSource: 'typed',
          origin: { kind: 'human' },
          message: { role: 'user', content: 'second record, session beta' },
        }),
      ].join('\n'),
      'utf8',
    )
    // No last-prompt record at all -> missing-leaf (null line) from tree.ts,
    // PLUS multiple-session-ids (null line) from this module: both file-scoped.
    const bundle = normalizeFile(file, bytes)
    const nullLineAnomalies = bundle.anomalies.filter((a) => a.line === null)
    expect(nullLineAnomalies.map((a) => a.kind).sort()).toEqual(
      ['missing-leaf', 'multiple-session-ids'].sort(),
    )
    // Every null-line anomaly sorts after every non-null-line one.
    const lastNonNullIndex = bundle.anomalies.reduce((acc, a, i) => (a.line !== null ? i : acc), -1)
    const firstNullIndex = bundle.anomalies.findIndex((a) => a.line === null)
    expect(firstNullIndex).toBeGreaterThan(lastNonNullIndex)
  })
})

describe('normalizeFile — sessionIdFromPath edge cases (via the no-session-record fallback)', () => {
  it('a path with no slash falls back to the whole path when no record carries a sessionId', () => {
    const bytes = Buffer.from('{"type":"x-fixture-note","note":"nothing else"}', 'utf8')
    const bundle = normalizeFile(fileFor('bare-filename.jsonl'), bytes)
    expect(bundle.sessionId).toBe('bare-filename')
  })

  it('a path not ending in .jsonl is used as-is, not truncated', () => {
    const bytes = Buffer.from('{"type":"x-fixture-note","note":"nothing else"}', 'utf8')
    const bundle = normalizeFile(fileFor('/home/fixture/proj/s-weird.txt'), bytes)
    expect(bundle.sessionId).toBe('s-weird.txt')
  })
})
