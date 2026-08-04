import { describe, expect, it } from 'vitest'
import { corpusFixture, readFixture, readGolden } from '../helpers/fixtures.ts'
import { humanPromptText } from '../../src/corpus/text.ts'
import { parseCorpusLine, type ParsedLine } from '../../src/corpus/schema.ts'
import { walkCorpus } from '../../src/corpus/walk.ts'
import { readFileBytes } from '../../src/corpus/fs.ts'

/**
 * Exercises every hand-built fixture in fixtures/corpus/ end to end: split
 * into lines, parse each as JSON (tolerating malformed lines the way a real
 * scan must), and run every line through `parseCorpusLine`.
 *
 * This is deliberately independent of `src/corpus/lines.ts` — that module is
 * a different agent's file, and this suite must not block on it landing. The
 * splitting done here is the minimum needed to prove what the fixtures prove
 * about `schema.ts`; `lines.ts` has its own fixture-free unit tests for the
 * splitting behavior itself (CRLF stripping, chunk boundaries, and so on).
 */

/** Split on LF, tolerating a preceding CR, exactly as the real reader must. */
function splitRawLines(text: string): string[] {
  return text.split(/\r\n|\n/).filter((line) => line.length > 0)
}

/** Parses one raw line, distinguishing JSON-parse failure from the rest. */
function parseLine(raw: string): ParsedLine {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    return { outcome: 'json-error', detail: error instanceof Error ? error.message : String(error) }
  }
  return parseCorpusLine(value)
}

/** Every line in a fixture file, parsed. The first line is always the note. */
function parseFixture(...segments: readonly string[]): ParsedLine[] {
  return splitRawLines(readFixture('corpus', ...segments)).map(parseLine)
}

/** The fixture-note convention: line 1 names the case, and is itself an
 * exercise of unknown-type tolerance since `x-fixture-note` is not a type
 * any schema recognizes. */
function expectFixtureNote(lines: readonly ParsedLine[]): void {
  const [first] = lines
  expect(first).toBeDefined()
  expect(first?.outcome).toBe('ok')
  if (first?.outcome === 'ok') {
    expect(first.parsed.kind).toBe('unknown-type')
    if (first.parsed.kind === 'unknown-type') {
      expect(first.parsed.recordType).toBe('x-fixture-note')
    }
  }
}

describe('fixtures/corpus — every fixture parses as designed', () => {
  it('filter-table.jsonl: every line parses, and only the human-source rows extract text', () => {
    const lines = parseFixture('filter-table.jsonl')
    expectFixtureNote(lines)

    const userLines = lines.filter(
      (l) => l.outcome === 'ok' && l.parsed.kind === 'user',
    ) as Extract<ParsedLine, { outcome: 'ok' }>[]
    // 11 measured combinations from the table, plus the tool-result-as-user
    // record, plus the two constructed discriminators (typed/non-human-origin,
    // and human-origin/array-no-text) = 13 user lines total (see the fixture's
    // own note for the full accounting).
    expect(userLines).toHaveLength(13)

    const humanTexts = userLines
      .map((l) => (l.parsed.kind === 'user' ? l.parsed.record : null))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .map((r) =>
        humanPromptText({
          promptSource: r.promptSource,
          originKind: r.origin?.kind,
          content: r.message.content,
        }),
      )
      .filter((t): t is string => t !== null)

    // typed/human/string, suggestion_accepted/human/string, queued/human/string,
    // typed/human/array+text — the four accepted rows from the filter table.
    // The image-only human-origin row (the third constructed discriminator)
    // is deliberately NOT among these: it must be rejected, checked below.
    expect(humanTexts).toHaveLength(4)
    expect(humanTexts).toContain('refactor this module')
    expect(humanTexts).toContain('yes, do that')
    expect(humanTexts).toContain('and then run the tests')
    expect(humanTexts).toContain('can you extract the content from this image?')
  })

  it('filter-table.jsonl: human origin + array with no text block is rejected, not accepted', () => {
    const lines = parseFixture('filter-table.jsonl')
    const imageOnly = lines.find(
      (l) =>
        l.outcome === 'ok' &&
        l.parsed.kind === 'user' &&
        l.parsed.record.uuid === '00000000-0000-4000-8000-00000000000d',
    )
    expect(imageOnly).toBeDefined()
    if (imageOnly?.outcome === 'ok' && imageOnly.parsed.kind === 'user') {
      const record = imageOnly.parsed.record
      expect(record.origin?.kind).toBe('human')
      expect(record.promptSource).toBe('typed')
      // The three-way AND's first two clauses both pass here. Only the third
      // — non-empty extracted text — fails: the array carries an image block
      // and no text block, so extractText returns null and humanPromptText
      // must return null too, not fall back to treating array-content-under-
      // human-origin as automatically human.
      const text = humanPromptText({
        promptSource: record.promptSource,
        originKind: record.origin?.kind,
        content: record.message.content,
      })
      expect(text).toBeNull()
    }
  })

  it('unknown-type.jsonl: an unrecognized type parses as ok/unknown-type, never a rejection', () => {
    const lines = parseFixture('unknown-type.jsonl')
    expectFixtureNote(lines)
    const unknown = lines.find(
      (l) =>
        l.outcome === 'ok' &&
        l.parsed.kind === 'unknown-type' &&
        l.parsed.recordType !== 'x-fixture-note',
    )
    expect(unknown).toBeDefined()
  })

  it('branched-conversation.jsonl: the LAST last-prompt record by file position names the true leaf', () => {
    const lines = parseFixture('branched-conversation.jsonl')
    expectFixtureNote(lines)

    const lastPrompts = lines.filter(
      (l) => l.outcome === 'ok' && l.parsed.kind === 'last-prompt',
    ) as Extract<ParsedLine, { outcome: 'ok' }>[]
    expect(lastPrompts.length).toBeGreaterThan(1) // an append-only checkpoint stream, not one per session

    const finalLeaf = lastPrompts.at(-1)
    expect(finalLeaf?.parsed.kind === 'last-prompt' && finalLeaf.parsed.record.leafUuid).toBe(
      '00000000-0000-4000-8000-000000000204',
    )
    // The abandoned branch's own last-prompt entry points elsewhere — proving
    // file order, not "the leafUuid with the lexicographically largest uuid"
    // or any other accidental tiebreak, is what selects the true leaf.
    expect(
      lastPrompts[0]?.parsed.kind === 'last-prompt' && lastPrompts[0].parsed.record.leafUuid,
    ).toBe('00000000-0000-4000-8000-000000000203')
  })

  it('no-last-prompt.jsonl: zero last-prompt records — the crashed-session fallback case', () => {
    const lines = parseFixture('no-last-prompt.jsonl')
    expectFixtureNote(lines)
    const lastPrompts = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'last-prompt')
    expect(lastPrompts).toHaveLength(0)

    // The fallback target: the uuid-bearing record with the latest timestamp.
    const uuidBearing = lines.filter(
      (l) => l.outcome === 'ok' && (l.parsed.kind === 'user' || l.parsed.kind === 'assistant'),
    )
    expect(uuidBearing.length).toBeGreaterThan(0)
  })

  it('unresolvable-leaf.jsonl: a leafUuid that resolves to nothing is fallback rule 2, not rule 3', () => {
    const lines = parseFixture('unresolvable-leaf.jsonl')
    expectFixtureNote(lines)

    const lastPrompts = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'last-prompt')
    expect(lastPrompts).toHaveLength(1)
    const [lastPrompt] = lastPrompts
    const danglingLeaf =
      lastPrompt?.outcome === 'ok' && lastPrompt.parsed.kind === 'last-prompt'
        ? lastPrompt.parsed.record.leafUuid
        : null
    expect(danglingLeaf).toBe('00000000-0000-4000-8000-0000000000ee')

    const uuidBearing = lines.filter(
      (l) => l.outcome === 'ok' && (l.parsed.kind === 'user' || l.parsed.kind === 'assistant'),
    ) as Extract<ParsedLine, { outcome: 'ok' }>[]
    // The dangling leafUuid must not match any uuid-bearing record in the
    // file — that is what makes this rule 2 (unresolvable leafUuid) and not
    // rule 3 (no last-prompt record at all, covered by no-last-prompt.jsonl).
    const uuids = uuidBearing.map((l) =>
      l.parsed.kind === 'user' || l.parsed.kind === 'assistant' ? l.parsed.record.uuid : null,
    )
    expect(uuids).not.toContain(danglingLeaf)
    expect(uuidBearing).toHaveLength(3) // a non-trivial fallback answer, not a single-record file

    // Phase 2 (normalize.ts, ateam-ktc.2) is what actually applies fallback
    // rule 2: fall back to rule 3 (latest-timestamp uuid-bearing record) and
    // record a missing-leaf anomaly, once per file. The schema layer only
    // proves this file parses cleanly and that the fixture's dangling
    // leafUuid and non-trivial timestamp ordering are real — it has no
    // concept of "leaf" or "anomaly" at all.
    const timestamps = uuidBearing.map((l) =>
      l.parsed.kind === 'user' || l.parsed.kind === 'assistant' ? l.parsed.record.timestamp : null,
    )
    const latest = [...timestamps].sort().at(-1)
    const latestRecord = uuidBearing.find(
      (l) =>
        (l.parsed.kind === 'user' || l.parsed.kind === 'assistant') &&
        l.parsed.record.timestamp === latest,
    )
    // The latest-timestamp record must not be the last uuid-bearing record in
    // file order, so a lazy "take the last line" implementation of the
    // fallback gets the wrong leaf instead of accidentally the right one.
    expect(
      latestRecord?.parsed.kind === 'user' || latestRecord?.parsed.kind === 'assistant'
        ? latestRecord.parsed.record.uuid
        : null,
    ).toBe('00000000-0000-4000-8000-000000000702')
    expect(uuidBearing.at(-1)?.parsed.kind === 'user' ? uuidBearing.at(-1) : null).not.toBe(
      latestRecord,
    )
  })

  it('duplicate-uuid.jsonl: the same uuid appears three times; each parses independently at the schema layer', () => {
    const lines = parseFixture('duplicate-uuid.jsonl')
    expectFixtureNote(lines)

    const users = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'user') as Extract<
      ParsedLine,
      { outcome: 'ok' }
    >[]
    // Four user records total: the root plus three occurrences of the same
    // duplicated uuid. The schema validates each record independently and has
    // no notion of cross-record uniqueness, so all four parse as ok/user —
    // exactly like orphan-and-cycle.jsonl, detecting the duplicate is a
    // normalizer concern (Phase 2, ateam-ktc.2), not a schema one.
    expect(users).toHaveLength(4)

    const duplicated = users.filter(
      (l) =>
        l.parsed.kind === 'user' && l.parsed.record.uuid === '00000000-0000-4000-8000-000000000802',
    )
    expect(duplicated).toHaveLength(3)

    // KEEP-FIRST is observable here: each occurrence carries distinguishable
    // content, so a Phase 2 test can assert the FIRST occurrence's text is
    // what a deduped store ends up with.
    const texts = duplicated.map((l) =>
      l.parsed.kind === 'user' ? l.parsed.record.message.content : null,
    )
    expect(texts[0]).toBe('first occurrence — this is the one that must survive KEEP-FIRST')
    expect(texts[1]).toBe(
      'second occurrence — must be reported as a duplicate-uuid anomaly, not kept',
    )
    expect(texts[2]).toBe('third occurrence — a second duplicate-uuid anomaly')

    // Phase 2's normalizer must emit exactly TWO duplicate-uuid anomalies for
    // this file (ADR-0003 addendum: "once per occurrence after the first") and
    // keep only the first occurrence's record — never let a raw second/third
    // insert reach records.uuid, a primary key, where it would throw instead
    // of degrading to a ScanAnomaly.
  })

  it('multiple-session-ids.jsonl: a file whose records disagree on sessionId parses at the schema layer', () => {
    const lines = parseFixture('multiple-session-ids.jsonl')
    expectFixtureNote(lines)

    const users = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'user') as Extract<
      ParsedLine,
      { outcome: 'ok' }
    >[]
    expect(users).toHaveLength(2)

    const sessionIds = new Set(
      users.map((l) => (l.parsed.kind === 'user' ? l.parsed.record.sessionId : null)),
    )
    // Two distinct sessionId values in one file — the schema validates each
    // record's sessionId independently and has no cross-record session
    // concept, so this parses cleanly even though it is a corpus invariant
    // violation (ADR-0003 addendum: every file in the full corpus carries
    // exactly one sessionId; this fixture exercises a case never observed).
    expect(sessionIds.size).toBe(2)
    expect(sessionIds).toEqual(new Set(['s-alpha', 's-beta']))

    // Phase 2's normalizer must emit exactly ONE multiple-session-ids anomaly
    // for this file (ADR-0003 addendum: "once per file", a property of the
    // session, not of any one record) — not once per off-session record.
  })

  it('malformed-line.jsonl: the bad line is json-error; parsing continues after it', () => {
    const lines = parseFixture('malformed-line.jsonl')
    expectFixtureNote(lines)

    const jsonErrors = lines.filter((l) => l.outcome === 'json-error')
    expect(jsonErrors).toHaveLength(1)

    // The record AFTER the bad line must still parse — a corrupt line does
    // not poison the rest of the file.
    const okUsers = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'user')
    expect(okUsers).toHaveLength(2) // before and after the bad line
  })

  it('cache-heavy-iterations-mismatch.jsonl: top-level usage is read; iterations is a decoy', () => {
    const lines = parseFixture('cache-heavy-iterations-mismatch.jsonl')
    expectFixtureNote(lines)

    const assistant = lines.find((l) => l.outcome === 'ok' && l.parsed.kind === 'assistant')
    expect(assistant).toBeDefined()
    if (assistant?.outcome === 'ok' && assistant.parsed.kind === 'assistant') {
      const { usage } = assistant.parsed.record.message
      expect(usage.input_tokens).toBe(2)
      expect(usage.cache_read_input_tokens).toBe(20643)
      expect(usage.cache_creation_input_tokens).toBe(25180)
      // The tripwire: iterations disagrees wildly (999999 vs 2). If a caller
      // ever reads usage from iterations[0] instead of top-level, this
      // assertion is the one that catches it.
      expect(usage.input_tokens).not.toBe(999999)
    }
  })

  it('no-trailing-newline.jsonl: the final line is still yielded with no trailing LF', () => {
    const raw = readFixture('corpus', 'no-trailing-newline.jsonl')
    expect(raw.endsWith('\n')).toBe(false)
    const lines = parseFixture('no-trailing-newline.jsonl')
    expectFixtureNote(lines)
    expect(lines).toHaveLength(2)
    expect(lines[1]?.outcome).toBe('ok')
  })

  it('queue-operation-no-uuid.jsonl: parses as no-uuid, carries no uuid field', () => {
    const lines = parseFixture('queue-operation-no-uuid.jsonl')
    expectFixtureNote(lines)
    const queueOp = lines.find((l) => l.outcome === 'ok' && l.parsed.kind === 'no-uuid')
    expect(queueOp).toBeDefined()
    if (queueOp?.outcome === 'ok' && queueOp.parsed.kind === 'no-uuid') {
      expect(queueOp.parsed.recordType).toBe('queue-operation')
      expect('uuid' in queueOp.parsed.record).toBe(false)
    }
  })

  it('orphan-and-cycle.jsonl: both records parse; tree validity is a normalizer concern, not a schema one', () => {
    const lines = parseFixture('orphan-and-cycle.jsonl')
    expectFixtureNote(lines)
    const users = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'user')
    // c02 (orphan parent), c10, c11 (mutual cycle) — the schema validates
    // each record independently and has no concept of a "tree", so all three
    // parse cleanly. Detecting the orphan and the cycle is normalize.ts's job
    // (Phase 2); this fixture exists so that code has something to detect.
    expect(users).toHaveLength(3)
  })

  it('hostile-input.jsonl: unicode, ANSI escapes, and a ~1MB line all parse without throwing', () => {
    const raw = readFixture('corpus', 'hostile-input.jsonl')
    expect(raw.includes('\r\n')).toBe(true)
    expect(raw.length).toBeGreaterThan(1024 * 1024)

    const lines = parseFixture('hostile-input.jsonl')
    expectFixtureNote(lines)
    const users = lines.filter((l) => l.outcome === 'ok' && l.parsed.kind === 'user') as Extract<
      ParsedLine,
      { outcome: 'ok' }
    >[]
    expect(users).toHaveLength(4) // root, unicode, ansi, ~1MB

    const bigOne = users.find(
      (l) =>
        l.parsed.kind === 'user' &&
        typeof l.parsed.record.message.content === 'string' &&
        l.parsed.record.message.content.length > 1000,
    )
    expect(bigOne).toBeDefined()

    // ANSI escape bytes are preserved verbatim in the parsed text — this
    // module stores bytes, it does not sanitize or interpret them. A
    // renderer, not this layer, is responsible for not executing them.
    const ansiOne = users.find(
      (l) =>
        l.parsed.kind === 'user' &&
        typeof l.parsed.record.message.content === 'string' &&
        l.parsed.record.message.content.includes('\x1b['),
    )
    expect(ansiOne).toBeDefined()
  })

  it('orphan-and-cycle and hostile-input fixtures satisfy the privacy namespace', () => {
    // Every UUID in every fixture must start 00000000- and every cwd must sit
    // under /home/fixture — enforced mechanically by `pnpm guard`, checked
    // here too so a schema/fixture regression fails the unit suite, not just
    // the pre-commit hook.
    for (const name of [
      'orphan-and-cycle.jsonl',
      'hostile-input.jsonl',
      'filter-table.jsonl',
      'unresolvable-leaf.jsonl',
      'duplicate-uuid.jsonl',
      'multiple-session-ids.jsonl',
    ]) {
      const raw = readFixture('corpus', name)
      const uuids =
        raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
      for (const uuid of uuids) expect(uuid.startsWith('00000000-')).toBe(true)
      const cwds = raw.match(/"cwd"\s*:\s*"([^"]*)"/g) ?? []
      for (const cwd of cwds) expect(cwd).toContain('/home/fixture')
    }
  })
})

describe('depth-3 and depth-5 subagent transcript fixtures', () => {
  it('depth-1 session file references the subagent it owns', () => {
    const lines = parseFixture('nested-depths', '-home-fixture-proj', 's-depth.jsonl')
    expectFixtureNote(lines)
    const user = lines.find((l) => l.outcome === 'ok' && l.parsed.kind === 'user')
    expect(user).toBeDefined()
  })

  it('depth-3 fixture parses and carries the tripwire prompt verbatim in the raw record', () => {
    const lines = parseFixture(
      'nested-depths',
      '-home-fixture-proj',
      's-depth',
      'subagents',
      'agent-outer.jsonl',
    )
    expectFixtureNote(lines)
    const user = lines.find((l) => l.outcome === 'ok' && l.parsed.kind === 'user')
    expect(user).toBeDefined()
    if (user?.outcome === 'ok' && user.parsed.kind === 'user') {
      expect(user.parsed.record.message.content).toBe('TRIPWIRE-SUBAGENT-PROMPT')
      expect(user.parsed.record.isSidechain).toBe(true)
    }
  })

  it('depth-5 nested subagent transcript parses cleanly', () => {
    const lines = parseFixture(
      'nested-depths',
      '-home-fixture-proj',
      's-depth',
      'subagents',
      'agent-outer',
      'subagents',
      'agent-inner.jsonl',
    )
    expectFixtureNote(lines)
    const user = lines.find((l) => l.outcome === 'ok' && l.parsed.kind === 'user')
    expect(user).toBeDefined()
    // The depth-5 user record is tool-result traffic, not a human prompt —
    // no human is ever in the loop below depth 1.
    if (user?.outcome === 'ok' && user.parsed.kind === 'user') {
      const text = humanPromptText({
        promptSource: user.parsed.record.promptSource,
        originKind: user.parsed.record.origin?.kind,
        content: user.parsed.record.message.content,
      })
      expect(text).toBeNull()
    }
  })

  /**
   * THE TRIPWIRE (required by the task): prompt extraction never reads below
   * depth 1 (spec, "The corpus is nested"). The depth-3 fixture plants a
   * prompt that would pass the human-prompt filter on its own merits — same
   * promptSource, same origin, same content shape as a real depth-1 human
   * prompt — specifically so a depth-gating bug produces a wrong ANSWER
   * (this exact string, appearing in the wrong place) instead of a silent
   * omission that no assertion would ever catch.
   */
  it('TRIPWIRE-SUBAGENT-PROMPT never appears in human-prompt output from a depth-1-only extraction', () => {
    // The depth rule must actually RUN for this to mean anything. An earlier
    // version of this test read the depth-1 fixture by hardcoded path and
    // asserted the tripwire was absent from it — true by construction, since
    // the tripwire lives in a different file that version never opened.
    // Deleting the entire depth rule left it green.
    //
    // So the walker computes depth here, exactly as production will, and only
    // depth-1 files are fed to the filter. A regression in `pathDepth` now
    // puts the tripwire string into `humanTexts` and fails this test.
    const { files } = walkCorpus(corpusFixture('nested-depths'))
    expect(files.length).toBeGreaterThan(1) // the tree really is nested

    const depth1Files = files.filter((file) => file.depth === 1)
    expect(depth1Files).toHaveLength(1)

    const humanTexts = depth1Files
      .flatMap((file) => splitRawLines(readFileBytes(file.path).toString('utf8')))
      .map(parseLine)
      .filter(
        (l): l is Extract<ParsedLine, { outcome: 'ok' }> =>
          l.outcome === 'ok' && l.parsed.kind === 'user',
      )
      .map((l) =>
        l.parsed.kind === 'user'
          ? humanPromptText({
              promptSource: l.parsed.record.promptSource,
              originKind: l.parsed.record.origin?.kind,
              content: l.parsed.record.message.content,
            })
          : null,
      )
      .filter((t): t is string => t !== null)

    expect(humanTexts.length).toBeGreaterThan(0) // extraction really ran
    expect(humanTexts.some((t) => t.includes('TRIPWIRE-SUBAGENT-PROMPT'))).toBe(false)

    // And confirm the tripwire really would pass the filter in isolation —
    // otherwise this test would trivially pass for the wrong reason (the
    // filter itself rejecting it, rather than depth-gating excluding it).
    const depth3Lines = parseFixture(
      'nested-depths',
      '-home-fixture-proj',
      's-depth',
      'subagents',
      'agent-outer.jsonl',
    )
    const tripwireRecord = depth3Lines.find(
      (l): l is Extract<ParsedLine, { outcome: 'ok' }> =>
        l.outcome === 'ok' &&
        l.parsed.kind === 'user' &&
        l.parsed.record.message.content === 'TRIPWIRE-SUBAGENT-PROMPT',
    )
    expect(tripwireRecord).toBeDefined()
    if (tripwireRecord?.parsed.kind === 'user') {
      const text = humanPromptText({
        promptSource: tripwireRecord.parsed.record.promptSource,
        originKind: tripwireRecord.parsed.record.origin?.kind,
        content: tripwireRecord.parsed.record.message.content,
      })
      expect(text).toBe('TRIPWIRE-SUBAGENT-PROMPT')
    }
  })
})

describe('corpusFixture path resolution', () => {
  it('resolves nested fixture paths the same way readFixture does', () => {
    const path = corpusFixture('filter-table.jsonl')
    expect(path.endsWith('fixtures/corpus/filter-table.jsonl')).toBe(true)
  })
})

/**
 * Golden tests for what `schema.ts` produces: the per-line outcome/kind shape
 * `parseCorpusLine` returns for five representative fixtures, committed as
 * JSON rather than inline snapshots. A schema.ts change that alters an outcome
 * or kind must alter one of these files in the same commit, which is what
 * makes the change reviewable in the diff instead of silently drifting.
 *
 * These cover the schema layer only. Goldens for NORMALIZER output are a
 * Phase 2 deliverable, required by the spec: "fixtures/golden/ holds expected
 * normalizer output as committed JSON." An earlier version of this comment
 * claimed the opposite and attributed it to the spec in quotation marks; that
 * sentence appears nowhere in docs/. See spec correction 12.
 */
interface ParsedLineSummary {
  readonly outcome: string
  readonly recordType?: string
  readonly kind?: string
  readonly field?: string | null
}

function summarize(line: ParsedLine): ParsedLineSummary {
  if (line.outcome === 'json-error') return { outcome: 'json-error' }
  if (line.outcome === 'schema-mismatch') return { outcome: 'schema-mismatch', field: line.field }
  return { outcome: 'ok', recordType: line.recordType, kind: line.parsed.kind }
}

describe('golden: parseCorpusLine output', () => {
  const cases: readonly [fixture: string, golden: string][] = [
    ['filter-table.jsonl', 'filter-table.parsed.json'],
    ['unknown-type.jsonl', 'unknown-type.parsed.json'],
    ['malformed-line.jsonl', 'malformed-line.parsed.json'],
    ['queue-operation-no-uuid.jsonl', 'queue-operation-no-uuid.parsed.json'],
    ['cache-heavy-iterations-mismatch.jsonl', 'cache-heavy-iterations-mismatch.parsed.json'],
  ]

  for (const [fixture, golden] of cases) {
    it(`${fixture} matches its committed golden`, () => {
      const lines = parseFixture(fixture).map(summarize)
      const expected = readGolden(golden) as { lines: readonly ParsedLineSummary[] }
      expect(lines).toEqual(expected.lines)
    })
  }

  it('cache-heavy golden pins the top-level usage the report must sum, not iterations', () => {
    const expected = readGolden('cache-heavy-iterations-mismatch.parsed.json') as {
      usage: {
        input_tokens: number
        cache_read_input_tokens: number
        cache_creation_input_tokens: number
      }
    }
    expect(expected.usage.input_tokens).toBe(2)
    expect(expected.usage.cache_read_input_tokens).toBe(20643)
    expect(expected.usage.cache_creation_input_tokens).toBe(25180)
  })
})
