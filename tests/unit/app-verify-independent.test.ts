import { describe, expect, it } from 'vitest'
import {
  runVerifyIndependent,
  type VerifyIndependentDeps,
} from '../../src/app/verify-independent.ts'
import { listDir, readFileBytes, statFile, type FileStats } from '../../src/corpus/fs.ts'
import { corpusFixture, fixturePath, readFixture } from '../helpers/fixtures.ts'
import { makeTempDir, writeTempFileIn } from '../helpers/tmp.ts'

/**
 * Unit coverage for the independent pass — the second computation
 * `docs/specs/m0-corpus-seed-fingerprint.md:333-354` requires so a bug shared
 * between production and verify cannot silently agree with itself.
 *
 * Per `bd memories test-blind-spot-pattern-seen-4x-in-phase`: assert
 * ABSOLUTELY before RELATIVELY (pin exact sets/counts, not just "truthy" or
 * "changed"), and a green suite proves nothing about whether a test CAN
 * fail — every scenario below that guards a real production line was
 * mutation-tested by hand (revert the line, confirm red, restore), reported
 * in this session's summary rather than encoded as a second copy of each
 * test.
 *
 * `deps` wraps the REAL `corpus/fs.ts` functions for fixture-backed tests
 * (this module's only allowed corpus import), never `node:fs` directly.
 */

function realDeps(overrides: Partial<VerifyIndependentDeps> = {}): VerifyIndependentDeps {
  return {
    listDir,
    statFile,
    readFileBytes,
    ...overrides,
  }
}

describe('runVerifyIndependent: the three-way AND filter', () => {
  it('classifies every row of the filter test table fixture correctly', () => {
    const root = makeTempDir('verify-filter-table')
    writeTempFileIn(root, 'proj/filter-table.jsonl', readFixture('corpus', 'filter-table.jsonl'))

    const result = runVerifyIndependent(realDeps(), root)

    // The fixture's human rows, by uuid, per its own header note: 002 typed,
    // 006 suggestion_accepted, 009 queued, 00a typed+array-with-text. Every
    // other uuid in the file is a constructed non-human discriminator:
    // 001 tool-result, 003 system/task-notification, 004 sdk/no-origin,
    // 005 array-no-text-block, 007 bare-string-no-metadata, 008 system/no-origin,
    // 00b sdk+human-origin (the discriminating cell), 00c typed+non-human-origin,
    // 00d human-origin+array-image-only-no-text-block.
    const expectedHuman = new Set([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000006',
      '00000000-0000-4000-8000-000000000009',
      '00000000-0000-4000-8000-00000000000a',
    ])

    // Assert the SET's contents and size absolutely — per bd memories, a
    // count-only comparison passes on offsetting errors.
    expect(result.depth1HumanPromptUuids).toEqual(expectedHuman)
    expect(result.depth1HumanPromptUuids.size).toBe(4)

    // The discriminating cell: promptSource:'sdk' + origin.kind:'human' is
    // NOT human. Mutation-tested: switching the AND in
    // `humanPromptTextIndependent` to an OR (so origin:'human' alone
    // qualifies) makes this assertion fail, because uuid 00b then joins the
    // set. Reverted after confirming red.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-00000000000b')).toBe(false)

    // promptSource:'typed' with a non-human origin is NOT human.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-00000000000c')).toBe(false)

    // origin:'human' + promptSource:'typed' but an array with NO text block
    // (image only) extracts no text, so the record is not human despite
    // passing both other clauses. Mutation-tested: skipping the
    // `extractTextIndependent` null-check (treating any array as having
    // text) makes this assertion fail because 00d joins the set. Reverted
    // after confirming red.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-00000000000d')).toBe(false)

    // Every user record in the fixture carries a uuid, so depth1UserRecords
    // is an absolute count of the 13 `type:"user"` lines (001 through 00d).
    expect(result.depth1UserRecords).toBe(13)
  })

  it('excludes a uuid-less user record from depth1UserRecords, as production does', () => {
    // The denominator of check 2's [2%, 8%] band has to count the same
    // population production's `totalUserRecords` does, and production's is
    // `SELECT count(*) FROM prompts` — a table a record only reaches after
    // passing Zod's `UserRecord`, where `uuid` is REQUIRED. A uuid-less user
    // record is a `schema-mismatch` anomaly upstream and never becomes a row.
    //
    // No committed fixture contains such a record, which is why the uuid
    // guard's position was previously unpinned: moving the increment above
    // the guard passed 10/10. It is written inline here rather than added to
    // `filter-table.jsonl` so the other tests' absolute counts (13 user
    // records) stay stable and this one case cannot drift into them.
    const root = makeTempDir('verify-uuidless-user')
    const withoutUuid = JSON.stringify({
      type: 'user',
      sessionId: '00000000-0000-4000-8000-0000000000f0',
      timestamp: '2026-08-04T12:00:00.000Z',
      parentUuid: null,
      promptSource: 'typed',
      origin: { kind: 'human' },
      message: { role: 'user', content: 'a record Zod would reject for its missing uuid' },
    })
    writeTempFileIn(root, 'proj/uuidless.jsonl', `${withoutUuid}\n`)

    const result = runVerifyIndependent(realDeps(), root)

    // Non-degenerate first: the line WAS read and DID parse. Without this,
    // a walker that silently skipped the file entirely would satisfy the
    // real assertion below for completely the wrong reason.
    expect(result.jsonParsedLines).toBe(1)
    expect(result.corruptLines).toBe(0)

    // ...and it counted toward neither side. It passes every clause of the
    // three-way AND, so a filter that ignored the uuid guard would put it in
    // the human set; the guard is what keeps both numbers at zero.
    expect(result.depth1UserRecords).toBe(0)
    expect(result.depth1HumanPromptUuids.size).toBe(0)
  })

  it('treats array content with a text block as a human prompt (the [text, image] case)', () => {
    const root = makeTempDir('verify-array-text')
    writeTempFileIn(root, 'proj/filter-table.jsonl', readFixture('corpus', 'filter-table.jsonl'))

    const result = runVerifyIndependent(realDeps(), root)

    // uuid 00a: typed + human + [{type:'text', ...}, {type:'image', ...}].
    // Mutation-tested: making extractTextIndependent return null whenever
    // content is an array (instead of filtering to text blocks) drops this
    // uuid from the set. Reverted after confirming red.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-00000000000a')).toBe(true)
  })
})

describe('runVerifyIndependent: depth derivation', () => {
  it('classifies depth 1, 3, and 5 files correctly from the nested fixture root', () => {
    const deps = realDeps()
    const root = fixturePath('corpus', 'nested-depths')
    const result = runVerifyIndependent(deps, root)

    // The nested fixture root has exactly 3 files at depths 1, 3, 5.
    expect(result.filesSeen).toBe(3)

    // Exactly one project directory: -home-fixture-proj.
    expect(result.projects).toBe(1)

    // Only the depth-1 file's one user record (uuid ...701, a real human
    // prompt) counts toward depth1UserRecords / depth1HumanPromptUuids.
    // Mutation-tested: removing the `file.depth !== 1` guard (so depth-3 and
    // depth-5 user records are also counted) makes both of the following
    // assertions fail — depth1UserRecords becomes 3 and the depth-3
    // tripwire uuid (...801) joins the human-prompt set. Reverted after
    // confirming red.
    expect(result.depth1UserRecords).toBe(1)
    expect(result.depth1HumanPromptUuids).toEqual(new Set(['00000000-0000-4000-8000-000000000701']))

    // The depth-3 fixture's tripwire record has text exactly
    // TRIPWIRE-SUBAGENT-PROMPT and passes the filter by every field it reads
    // (typed/human/string) — it must never surface in depth-1 output.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-000000000801')).toBe(false)

    // Token sums still accumulate across ALL depths (assistant records exist
    // at depth 1 -- none in this fixture -- and depth 3 and 5, each
    // contributing tokens): depth-3 (3 in, 7 out) + depth-5 (1 in, 1 out).
    expect(result.tokenSums.input).toBe(4)
    expect(result.tokenSums.output).toBe(8)
  })

  it('scopes depth1JsonParsedLines to depth-1 files while jsonParsedLines stays all-depth (ateam-cim.32)', () => {
    // The fixture the brief calls for: depth 1, 3, and 5 files whose line
    // counts genuinely DIFFER, so a fixture where the two counters happen to
    // be equal cannot catch a scoping regression. Each of the three files
    // has exactly 4 JSON lines (a note, a user record, one more record, and
    // a last-prompt) — see each fixture file directly.
    const deps = realDeps()
    const root = fixturePath('corpus', 'nested-depths')
    const result = runVerifyIndependent(deps, root)

    // All-depth: 3 files x 4 lines each = 12. Asserted absolutely, not just
    // relative to depth1JsonParsedLines, per bd memories on assert-absolute.
    expect(result.jsonParsedLines).toBe(12)

    // Depth-1 only: the s-depth.jsonl file alone = 4. Mutation-tested below
    // (see task report): removing the `file.depth === 1` guard makes this
    // equal jsonParsedLines (12), which must turn this assertion red.
    expect(result.depth1JsonParsedLines).toBe(4)

    // The two counters must actually differ on this fixture — the whole
    // point of using nested-depths instead of a flat, depth-1-only corpus.
    expect(result.depth1JsonParsedLines).not.toBe(result.jsonParsedLines)
  })
})

describe('runVerifyIndependent: corrupt lines', () => {
  it('increments corruptLines, not jsonParsedLines, and does not throw', () => {
    const root = makeTempDir('verify-malformed')
    writeTempFileIn(
      root,
      'proj/malformed-line.jsonl',
      readFixture('corpus', 'malformed-line.jsonl'),
    )

    // The fixture has one non-JSON line among four JSON lines (a note, a
    // before-record, the malformed line, an after-record, a last-prompt).
    expect(() => runVerifyIndependent(realDeps(), root)).not.toThrow()

    const result = runVerifyIndependent(realDeps(), root)
    expect(result.corruptLines).toBe(1)
    // 4 valid JSON lines: x-fixture-note, user x2, last-prompt.
    expect(result.jsonParsedLines).toBe(4)

    // Parsing continues past the bad line: the record after it is still
    // counted. Mutation-tested: an implementation that `break`s out of the
    // line loop on the first JSON.parse failure (instead of `continue`)
    // makes this assertion fail, since uuid 402 would never be reached.
    // Reverted after confirming red.
    expect(result.depth1HumanPromptUuids.has('00000000-0000-4000-8000-000000000402')).toBe(true)
  })
})

describe('runVerifyIndependent: assistant records with absent or partial usage', () => {
  // These three cover `readTokenUsage`'s two early returns and `getNumber`'s
  // default — the branches PE review measured as uncovered in this module,
  // and the reason its branch coverage sat at 83%. They are not padding: a
  // mutation returning zero-filled sums instead of `null` passed 10/10,
  // meaning nothing pinned what happens when the corpus hands verify a shape
  // it did not expect.

  it('skips an assistant record whose message carries no usage object', () => {
    const root = makeTempDir('verify-no-usage')
    const noUsage = JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000000000c1',
      parentUuid: null,
      sessionId: '00000000-0000-4000-8000-0000000000c0',
      timestamp: '2026-08-04T12:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    })
    writeTempFileIn(root, 'proj/no-usage.jsonl', `${noUsage}\n`)

    const result = runVerifyIndependent(realDeps(), root)

    // Non-degenerate first: the record WAS read and parsed. Otherwise the
    // zero sums below would be satisfied by a walk that skipped the file.
    expect(result.jsonParsedLines).toBe(1)
    expect(result.corruptLines).toBe(0)

    // Contributes nothing rather than throwing or fabricating a zero turn.
    expect(result.tokenSums).toEqual({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0 })
  })

  it('skips an assistant record with no message object at all', () => {
    const root = makeTempDir('verify-no-message')
    const noMessage = JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000000000d1',
      parentUuid: null,
      sessionId: '00000000-0000-4000-8000-0000000000d0',
      timestamp: '2026-08-04T12:00:00.000Z',
    })
    writeTempFileIn(root, 'proj/no-message.jsonl', `${noMessage}\n`)

    const result = runVerifyIndependent(realDeps(), root)

    expect(result.jsonParsedLines).toBe(1)
    expect(result.tokenSums).toEqual({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0 })
  })

  it('treats a missing usage field as 0, never NaN', () => {
    // The reason `getNumber` defaults to 0 rather than reading the field
    // straight through. A single `NaN` propagates through every subsequent
    // addition, so ONE partial record would make all four totals `NaN` — and
    // check 4 compares them integer-exact, so it would fail with a diagnosis
    // pointing at the store rather than at the one malformed record.
    const root = makeTempDir('verify-partial-usage')
    const partial = JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000000000e1',
      parentUuid: null,
      sessionId: '00000000-0000-4000-8000-0000000000e0',
      timestamp: '2026-08-04T12:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'reply' }],
        // `output_tokens` present, the other three absent entirely.
        usage: { output_tokens: 50 },
      },
    })
    writeTempFileIn(root, 'proj/partial-usage.jsonl', `${partial}\n`)

    const result = runVerifyIndependent(realDeps(), root)

    // The present field survives...
    expect(result.tokenSums.output).toBe(50)
    // ...and the absent three are 0, not NaN. Asserted with Number.isNaN
    // explicitly because `expect(NaN).toBe(0)` and `toEqual` both report a
    // confusing diff for this case, and because NaN is the specific value
    // this test exists to exclude.
    expect(Number.isNaN(result.tokenSums.input)).toBe(false)
    expect(result.tokenSums.input).toBe(0)
    expect(result.tokenSums.cacheCreation).toBe(0)
    expect(result.tokenSums.cacheRead).toBe(0)
  })
})

describe('runVerifyIndependent: token sums', () => {
  it('sums four separate totals and ignores usage.iterations entirely', () => {
    const root = makeTempDir('verify-cache-heavy')
    writeTempFileIn(
      root,
      'proj/cache-heavy-iterations-mismatch.jsonl',
      readFixture('corpus', 'cache-heavy-iterations-mismatch.jsonl'),
    )

    const result = runVerifyIndependent(realDeps(), root)

    // Top-level usage: input 2, output 40, cache_creation 25180, cache_read
    // 20643. The iterations array carries 999999/888888-scale decoys that
    // would make these sums obviously, unmissably wrong if summed in.
    // Mutation-tested: adding the iterations entries' usage into each sum
    // makes every one of the four assertions below fail by orders of
    // magnitude. Reverted after confirming red.
    expect(result.tokenSums.input).toBe(2)
    expect(result.tokenSums.output).toBe(40)
    expect(result.tokenSums.cacheCreation).toBe(25180)
    expect(result.tokenSums.cacheRead).toBe(20643)
  })
})

describe('runVerifyIndependent: corpus-mutation detection', () => {
  it('flags a file whose size changes between the two stats', () => {
    const root = makeTempDir('verify-mutation')
    const path = writeTempFileIn(
      root,
      'proj/filter-table.jsonl',
      readFixture('corpus', 'filter-table.jsonl'),
    )

    let statCallCount = 0
    const fakeStatFile = (p: string): FileStats => {
      statCallCount += 1
      const real = statFile(p)
      // Second stat call (the re-stat after the read) reports a different
      // size for the target file, simulating a concurrent shrink.
      if (p === path && statCallCount === 2) {
        return { sizeBytes: real.sizeBytes - 10, mtimeMs: real.mtimeMs }
      }
      return real
    }

    const result = runVerifyIndependent(realDeps({ statFile: fakeStatFile }), root)

    // Assert the mutated file's contents absolutely, not just non-empty.
    expect(result.mutatedFiles).toHaveLength(1)
    expect(result.mutatedFiles[0]?.path).toBe(path)
    expect(result.mutatedFiles[0]?.before.sizeBytes).not.toBe(
      result.mutatedFiles[0]?.after.sizeBytes,
    )
  })

  it('detects an mtime-only change, where size alone would see nothing', () => {
    // The higher-value half of the re-stat, and previously the untested one:
    // measured, dropping the `mtimeMs` disjunct passed 10/10, because the
    // fake above only ever perturbs `sizeBytes` and its assertion only ever
    // reads `sizeBytes`.
    //
    // A same-size rewrite is exactly the case size cannot see: a JSONL line
    // edited in place, or a file rewritten to equal length. That is the
    // correlated-error path this whole re-stat exists for — production and
    // verify both read the same mutated bytes, agree with each other, and
    // the harness reports a clean run over a corpus that moved underneath it.
    const root = makeTempDir('verify-mtime-mutation')
    const path = writeTempFileIn(
      root,
      'proj/filter-table.jsonl',
      readFixture('corpus', 'filter-table.jsonl'),
    )

    let statCallCount = 0
    const fakeStatFile = (p: string): FileStats => {
      statCallCount += 1
      const real = statFile(p)
      // Re-stat reports the SAME size and a later mtime.
      if (p === path && statCallCount === 2) {
        return { sizeBytes: real.sizeBytes, mtimeMs: real.mtimeMs + 1000 }
      }
      return real
    }

    const result = runVerifyIndependent(realDeps({ statFile: fakeStatFile }), root)

    expect(result.mutatedFiles).toHaveLength(1)
    expect(result.mutatedFiles[0]?.path).toBe(path)
    // The point of this test, stated as an assertion: size is UNCHANGED, so
    // only the mtime comparison can have flagged it.
    expect(result.mutatedFiles[0]?.before.sizeBytes).toBe(result.mutatedFiles[0]?.after.sizeBytes)
    expect(result.mutatedFiles[0]?.before.mtimeMs).not.toBe(result.mutatedFiles[0]?.after.mtimeMs)
  })

  it('reports an empty mutatedFiles list when stats agree', () => {
    const root = makeTempDir('verify-no-mutation')
    writeTempFileIn(root, 'proj/filter-table.jsonl', readFixture('corpus', 'filter-table.jsonl'))

    const result = runVerifyIndependent(realDeps(), root)

    // Mutation-tested: hardcoding mutatedFiles to always include a bogus
    // entry (instead of comparing before/after) makes this fail. Reverted
    // after confirming red. This also guards the inverse mistake — always
    // returning [] regardless of input — which the size-change test above
    // already catches.
    expect(result.mutatedFiles).toEqual([])
  })
})

describe('runVerifyIndependent: line splitting edge cases', () => {
  // These two guard `splitIntoLines`, whose branches were the largest
  // uncovered cluster in this module. Both fixtures already existed and were
  // simply never pointed at — measured, stripping CRLF handling and disabling
  // the final-line flush BOTH passed 10/10.

  it('counts the final line of a file that has no trailing newline', () => {
    // The dangerous one. Dropping the flush silently loses the last line of
    // EVERY file, which undercounts `jsonParsedLines` — check 7's denominator
    // — and so makes the schema-rejection rate read HIGH, with a diagnosis
    // pointing at the schema rather than at the splitter.
    const root = makeTempDir('verify-no-trailing-newline')
    writeTempFileIn(
      root,
      'proj/no-trailing-newline.jsonl',
      readFixture('corpus', 'no-trailing-newline.jsonl'),
    )

    const result = runVerifyIndependent(realDeps(), root)

    // The fixture is two lines with ONE newline between them: an x-fixture-note
    // and a user record. Both must parse. Asserted as an absolute count, so
    // losing the unterminated final line drops this to 1 and fails.
    expect(result.jsonParsedLines).toBe(2)
    expect(result.corruptLines).toBe(0)
  })

  it('handles CRLF-terminated files, though the CR strip is not observable here', () => {
    // READ THE NAME. This test does NOT prove CRLF stripping works, and the
    // honest thing is to say so rather than let a green test imply coverage
    // it does not have. Measured, twice: removing CRLF handling entirely
    // (`const end = nl`) leaves this file at 14/14.
    //
    // The reason is not a weak assertion — it is that the behaviour is
    // genuinely unobservable through this module's outputs:
    //
    //  - A CR left at the END of a line sits after the closing brace, where
    //    `JSON.parse` treats it as legal trailing whitespace. Verified:
    //    `JSON.parse('{"x":1}\r')` succeeds.
    //  - A CR can never appear as a raw byte INSIDE a string value, because
    //    JSON requires it escaped as `\r`; a literal 0x0D there is "Bad
    //    control character in string literal" and the producer would have to
    //    emit invalid JSON to create one.
    //
    // So for every input this module can actually receive, stripping and not
    // stripping give identical `jsonParsedLines`, `corruptLines`, record
    // counts, and extracted text. The strip is defensive hygiene, not
    // behaviour, and the only way to "test" it would be to export
    // `splitIntoLines` purely so a test could reach it — trading a real
    // module boundary for a test that pins an unobservable.
    //
    // What this test DOES pin, and what it is worth: a CRLF file is read
    // without manufacturing spurious empty lines or dropping records. That
    // is a real regression a naive rewrite of the splitter could cause.
    const root = makeTempDir('verify-crlf')
    const record = (uuid: string): string =>
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid: null,
        sessionId: '00000000-0000-4000-8000-0000000000e0',
        timestamp: '2026-08-04T12:00:00.000Z',
        promptSource: 'typed',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'a prompt on a CRLF-terminated line' },
      })
    writeTempFileIn(
      root,
      'proj/crlf.jsonl',
      `${record('00000000-0000-4000-8000-0000000000e1')}\r\n` +
        `${record('00000000-0000-4000-8000-0000000000e2')}\r\n`,
    )

    const result = runVerifyIndependent(realDeps(), root)

    expect(result.jsonParsedLines).toBe(2)
    expect(result.corruptLines).toBe(0)
    expect(result.depth1UserRecords).toBe(2)
    expect(result.depth1HumanPromptUuids).toEqual(
      new Set(['00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e2']),
    )
  })
})

describe('runVerifyIndependent: file and project counts', () => {
  it('counts every *.jsonl at every depth as filesSeen, with no depth filtering', () => {
    const root = makeTempDir('verify-files-seen')
    writeTempFileIn(root, 'proj-a/one.jsonl', readFixture('corpus', 'filter-table.jsonl'))
    writeTempFileIn(
      root,
      'proj-a/nested/sub/two.jsonl',
      readFixture('corpus', 'malformed-line.jsonl'),
    )
    writeTempFileIn(root, 'proj-b/three.jsonl', readFixture('corpus', 'unknown-type.jsonl'))
    // A non-.jsonl file must not be counted.
    writeTempFileIn(root, 'proj-b/readme.txt', 'not a corpus file')

    const result = runVerifyIndependent(realDeps(), root)

    expect(result.filesSeen).toBe(3)
    expect(result.projects).toBe(2)
  })

  it('does not count a project directory with zero .jsonl files', () => {
    const root = makeTempDir('verify-empty-project')
    writeTempFileIn(root, 'proj-a/one.jsonl', readFixture('corpus', 'filter-table.jsonl'))
    // proj-b has a file, but not a .jsonl one — it must not register as a project.
    writeTempFileIn(root, 'proj-b/notes.txt', 'no jsonl here')

    const result = runVerifyIndependent(realDeps(), root)

    expect(result.filesSeen).toBe(1)
    expect(result.projects).toBe(1)
  })
})

describe('runVerifyIndependent: fixture-root sanity', () => {
  it('runs over corpusFixture() paths without throwing', () => {
    // Smoke test tying this suite to the shared fixture helper idiom
    // (`corpusFixture`), so a future rename of fixtures/corpus/ breaks this
    // test rather than silently drifting from the rest of the suite.
    expect(() => runVerifyIndependent(realDeps(), corpusFixture('nested-depths'))).not.toThrow()
  })
})
