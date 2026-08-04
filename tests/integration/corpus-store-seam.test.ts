import { describe, expect, it } from 'vitest'
import { asProjectDir, type CorpusFile } from '../../src/domain/index.ts'
import { normalizeFile } from '../../src/corpus/normalize.ts'
import { readFileBytes } from '../../src/corpus/fs.ts'
import { openStore } from '../../src/store/db.ts'
import { corpusFixture, fixturePath } from '../helpers/fixtures.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'
import { listDir } from '../../src/corpus/fs.ts'

/**
 * Every fixture, normalized and then actually loaded into a real SQLite file.
 *
 * This exists because the store invariants are not properties of a
 * `SessionBundle` — they are properties of the RELATIONSHIP between a bundle
 * and a schema that lives in another module, and no assertion about a bundle's
 * own contents can see them. `prompts.uuid` and `turns.uuid` are foreign keys
 * onto `records(uuid)`; `prompts.session_id` and `turns.session_id` are foreign
 * keys onto the single `sessions` row `loadSession` writes; `records.uuid` is a
 * PRIMARY KEY. A bundle can be perfectly self-consistent and still violate all
 * three.
 *
 * It was written after exactly that happened. `normalize.ts` stamped each
 * prompt with the session id of the RECORD it came from rather than the
 * bundle's keep-first winner, so `multiple-session-ids.jsonl` produced a prompt
 * pointing at a `sessions` row that was never inserted. Every unit test passed;
 * `loadSession` threw a raw `SqliteError: FOREIGN KEY constraint failed`,
 * naming neither the file nor the record, which over a 2,580-file scan is an
 * abort with no diagnosis. The module even emitted a `multiple-session-ids`
 * anomaly and documented keeping the first, while the rows said otherwise.
 *
 * The point is the THROW, not the row counts: better-sqlite3 raises a plain
 * `SqliteError`, not a `FatalError`, so this class of bug bypasses the
 * two-zone error strategy entirely. Asserting "does not throw" is the whole
 * assertion.
 *
 * Iterates the fixture directory rather than a hardcoded list, deliberately. A
 * list is a gate that quietly stops covering new fixtures the moment someone
 * adds one — which is the same "passes by construction" failure this file
 * exists to backstop.
 */

/** Every `*.jsonl` directly under `fixtures/corpus/`, in directory order. */
function corpusFixtureNames(): string[] {
  return listDir(fixturePath('corpus'))
    .filter((entry) => entry.isFile && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort()
}

function fileFor(path: string): CorpusFile {
  return {
    path,
    projectDir: asProjectDir('-home-fixture-proj'),
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: 1,
    mtimeMs: 1,
  }
}

describe('corpus -> store seam: every fixture survives loadSession', () => {
  const names = corpusFixtureNames()

  it('finds fixtures to test (a silent empty list would pass every case below)', () => {
    expect(names.length).toBeGreaterThan(10)
  })

  for (const name of names) {
    it(`${name} loads without a raw SQLite error`, () => {
      const path = corpusFixture(name)
      const file = fileFor(path)
      const bundle = normalizeFile(file, readFileBytes(path))

      const store = openStore({ path: makeTempDbPath() })
      const runId = store.ingest.beginRun({ readerVersion: 'test', argsJson: '{}' })
      store.ingest.recordInventory(runId, file)

      expect(() => {
        store.ingest.loadSession(runId, bundle)
      }).not.toThrow()

      // Re-loading the same bundle must also hold: `loadSession` is
      // delete-then-reinsert, so a second call exercises the CASCADE path
      // rather than the empty-table path, and criterion 3 requires a rescan to
      // produce identical rows rather than a UNIQUE collision.
      expect(() => {
        store.ingest.loadSession(runId, bundle)
      }).not.toThrow()

      store.close()
    })
  }

  it('a prompt never carries a session id the bundle did not declare', () => {
    // The specific shape of the FK bug, asserted directly rather than only
    // through "did not throw" — so a future schema change that drops the
    // foreign key does not silently retire this check.
    const path = corpusFixture('multiple-session-ids.jsonl')
    const bundle = normalizeFile(fileFor(path), readFileBytes(path))

    expect(bundle.prompts.length).toBeGreaterThan(1)
    for (const prompt of bundle.prompts) {
      expect(prompt.sessionId).toBe(bundle.sessionId)
    }
    for (const turn of bundle.turns) {
      expect(turn.sessionId).toBe(bundle.sessionId)
    }

    // And it is the FIRST id seen, not the last (ADR-0004's keep-first rule).
    expect(bundle.sessionId).toBe('s-alpha')
    expect(bundle.anomalies.filter((a) => a.kind === 'multiple-session-ids')).toHaveLength(1)
  })

  it('every prompt and turn uuid appears in records (the FK the schema enforces)', () => {
    // Store invariant 1, checked across every fixture at once. `loadSession`
    // would throw on a violation, but only for the fixture that has one —
    // this states the rule itself.
    for (const name of names) {
      const path = corpusFixture(name)
      const bundle = normalizeFile(fileFor(path), readFileBytes(path))
      const recordUuids = new Set(bundle.records.map((r) => r.uuid))

      for (const prompt of bundle.prompts) {
        expect(recordUuids.has(prompt.uuid), `${name}: prompt ${prompt.uuid}`).toBe(true)
      }
      for (const turn of bundle.turns) {
        expect(recordUuids.has(turn.uuid), `${name}: turn ${turn.uuid}`).toBe(true)
      }

      // `records.uuid` is a PRIMARY KEY, so duplicates within one bundle are a
      // raw UNIQUE throw rather than a FatalError.
      expect(recordUuids.size, `${name}: duplicate uuid in records`).toBe(bundle.records.length)
    }
  })
})
