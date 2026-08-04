import Database from 'better-sqlite3'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { canonicalBytes, FatalError, type FingerprintPayload } from '../../src/domain/index.ts'
import { openStore } from '../../src/store/db.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * Copy-on-write revision storage: success criterion 5.
 *
 * "After 50 extraction runs, 50 revisions exist, every prior revision reads
 * back byte-identical, and the chain is linear" is the exact property test
 * the spec mandates, run through the public `Store` surface rather than raw
 * SQL — `tests/integration/schema.test.ts` already proves the triggers and
 * partial index at the SQL level; this proves `RevisionStore` builds on them
 * correctly, end to end.
 */

function payload(asOf: string, extractorVersion: string): FingerprintPayload {
  return {
    schemaVersion: 1,
    asOf,
    extractorVersion,
    categories: [{ category: 'standing-preferences', claims: [] }],
  }
}

describe('RevisionStore', () => {
  it('append returns distinct ids and head() reflects the latest append', () => {
    const store = openStore({ path: makeTempDbPath() })

    expect(store.revisions.head()).toBeNull()

    const first = store.revisions.append(payload('2026-08-01', 'v1'))
    expect(store.revisions.head()?.id).toBe(first)

    const second = store.revisions.append(payload('2026-08-02', 'v2'))
    expect(second).not.toBe(first)
    expect(store.revisions.head()?.id).toBe(second)
    expect(store.revisions.head()?.supersedes).toBe(first)

    store.close()
  })

  it('get() on an unknown id raises store-corruption rather than returning undefined', () => {
    const store = openStore({ path: makeTempDbPath() })
    try {
      store.revisions.get(999 as never)
      expect.unreachable('get() on an unknown id must throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).code).toBe('store-corruption')
    }
    store.close()
  })

  it('a hash mismatch on read raises FatalError(revision-integrity)', () => {
    // The public API has no way to corrupt a stored payload — by design, CoW
    // is meant to be tamper-evident, and the append-only triggers refuse even
    // this test's UPDATE. So the corruption is inserted directly as a new
    // row with a payload/hash that disagree, simulating a hand-edited or
    // bit-rotted BLOB rather than going through `append()`. The hash is
    // verified on EVERY read, so this proves that claim rather than just
    // exercising the happy path.
    const path = makeTempDbPath()
    const store = openStore({ path })
    store.close()

    const raw = new Database(path)
    const result = raw
      .prepare(
        `INSERT INTO fingerprint_revisions (created_at, as_of, supersedes, extractor_version, payload, payload_sha256)
         VALUES (?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        '2026-08-01T00:00:00.000Z',
        '2026-08-01',
        'v1',
        Buffer.from('{"tampered":true}'),
        'not-the-real-hash',
      )
    const id = Number(result.lastInsertRowid)
    raw.close()

    const reopened = openStore({ path })
    try {
      reopened.revisions.get(id as never)
      expect.unreachable('a hash mismatch on read must throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).code).toBe('revision-integrity')
    }
    reopened.close()
  })

  it('CRITERION 5: after 50 appends, 50 revisions exist, every prior one reads back byte-identical, and the chain is linear', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 0, maxLength: 40 }), { minLength: 50, maxLength: 50 }),
        (extractorVersions) => {
          const store = openStore({ path: makeTempDbPath() })

          const appendedIds: number[] = []
          const expectedBytes: Buffer[] = []
          for (const [index, version] of extractorVersions.entries()) {
            const p = payload(`2026-08-${String((index % 28) + 1).padStart(2, '0')}`, version)
            const id = store.revisions.append(p)
            appendedIds.push(id)
            // The exact bytes the store is contractually obliged to hand
            // back — canonicalBytes, computed the same way append() does.
            expectedBytes.push(canonicalBytes(p))
          }

          expect(store.revisions.count()).toBe(50)
          expect(store.revisions.list()).toHaveLength(50)

          // Every prior revision reads back BYTE-IDENTICAL to what canonical
          // serialization would produce at append time — proving reads never
          // re-serialize, they return the stored BLOB verbatim.
          for (const [index, id] of appendedIds.entries()) {
            const stored = store.revisions.get(id as never)
            const expected = expectedBytes[index]
            expect(expected).toBeDefined()
            expect(stored.payloadBytes.equals(expected!)).toBe(true)

            // Reading twice must be stable — re-reading is not re-deriving.
            const rereadBytes = store.revisions.get(id as never).payloadBytes
            expect(stored.payloadBytes.equals(rereadBytes)).toBe(true)
          }

          // The chain is linear: walking from head back to root via
          // `supersedes` visits every appended id exactly once, with no
          // branching (a fork would mean an id whose ancestor is visited by
          // two different descendants, which the partial unique index on
          // roots and the UNIQUE(supersedes) column both forbid).
          let cursor = store.revisions.head()
          const visited = new Set<number>()
          while (cursor !== null) {
            expect(visited.has(cursor.id)).toBe(false)
            visited.add(cursor.id)
            cursor = cursor.supersedes === null ? null : store.revisions.get(cursor.supersedes)
          }
          expect(visited).toEqual(new Set(appendedIds))

          store.close()
        },
      ),
      { numRuns: 3 }, // 3 * 50 sequential appends against a fresh SQLite file is already the expensive part of this suite
    )
  })
})
