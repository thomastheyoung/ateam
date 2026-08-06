import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { asLabelSetId, isFatalError } from '../../src/domain/index.ts'
import { openStore } from '../../src/store/db.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * `labels.labeler TEXT NOT NULL` (0001_init.sql:222) carries NO CHECK
 * constraint — unlike `tier`/`dimension`/`polarity` immediately below it,
 * which each do (0001_init.sql:224-227). `db.ts`'s `rowToLabel` used to cast
 * the raw column straight to `Label['labeler']` with no evidence backing it.
 *
 * This corruption is UNREPRESENTABLE through the typed `LabelApi` — nothing
 * `upsertLabel` accepts can produce 'MACHINE:x', 'machine' (no colon), or ''
 * in the `labeler` column, because `Label['labeler']` (`Labeler`,
 * `domain/labels.ts:30`) rejects all three at the type level before a value
 * ever reaches a prepared statement. That is exactly why
 * `tests/helpers/store-contract.ts` — which drives every `LabelApi`
 * implementation through the interface — cannot express this test: the only
 * way to get a bad value into the `labels` table is to bypass the interface
 * entirely and write raw SQL, which is what this file does.
 */

function freshDbAt(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  return db
}

/** Seeds a label_set + label_items row so the FK on `labels` is satisfiable. */
function seedLabelItem(db: Database.Database): void {
  db.exec(`
    INSERT INTO label_sets (id, created_at, seed, n, strategy) VALUES (1, 't', 42, 1, 'uniform');
    INSERT INTO label_items (label_set_id, prompt_uuid, position, text, prompt_sha256)
      VALUES (1, 'u1', 0, 'hi', 'sha-of-hi');
  `)
}

function insertLabelWithLabeler(db: Database.Database, labeler: string): void {
  db.prepare(
    `INSERT INTO labels
      (label_set_id, prompt_uuid, labeler, is_feedback, prompt_sha256, labeled_at)
     VALUES (1, 'u1', ?, 1, 'sha-of-hi', 't')`,
  ).run(labeler)
}

describe('LabelApi.labels: a corrupt labeler column throws invariant-violation', () => {
  // The migration path applies via openStore's own `applyMigrations`, so this
  // reaches the schema the same way production code does — the labels table
  // is not hand-built here the way schema.test.ts builds it, because this
  // suite opens the SAME db path a second time through `openStore` and a
  // second `applyMigrations` pass over an already-migrated db must be a
  // no-op (it is: `current` reads back from `meta` and every migration <=
  // current is skipped).
  const BAD_VALUES = ['MACHINE:x', 'machine', ''] as const

  for (const bad of BAD_VALUES) {
    it(`rejects labeler = ${JSON.stringify(bad)} on read, not silently as ${JSON.stringify(bad)}`, () => {
      const dbPath = makeTempDbPath()

      // Open once through openStore so migrations actually run, then insert
      // the corrupt row with a raw handle to bypass the typed LabelApi
      // entirely — upsertLabel cannot produce this value, by construction.
      const setup = openStore({ path: dbPath })
      setup.close()

      const raw = freshDbAt(dbPath)
      seedLabelItem(raw)
      insertLabelWithLabeler(raw, bad)
      raw.close()

      const store = openStore({ path: dbPath })
      try {
        expect(() => store.labels.labels(asLabelSetId(1))).toThrow()
        try {
          store.labels.labels(asLabelSetId(1))
          expect.unreachable('expected labels() to throw')
        } catch (error) {
          expect(isFatalError(error)).toBe(true)
          if (isFatalError(error)) {
            expect(error.code).toBe('invariant-violation')
            // The bad value must be visible in the message (JSON.stringify'd
            // so '' and any whitespace are legible), not swallowed.
            expect(error.message).toContain(JSON.stringify(bad))
          }
        }
      } finally {
        store.close()
      }
    })
  }

  it('a valid "human" row still reads back fine (a guard rejecting everything would fail this)', () => {
    const dbPath = makeTempDbPath()
    const setup = openStore({ path: dbPath })
    setup.close()

    const raw = freshDbAt(dbPath)
    seedLabelItem(raw)
    insertLabelWithLabeler(raw, 'human')
    raw.close()

    const store = openStore({ path: dbPath })
    try {
      const rows = store.labels.labels(asLabelSetId(1))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.labeler).toBe('human')
    } finally {
      store.close()
    }
  })

  it('a valid "machine:foo" row still reads back fine (a guard rejecting everything would fail this)', () => {
    const dbPath = makeTempDbPath()
    const setup = openStore({ path: dbPath })
    setup.close()

    const raw = freshDbAt(dbPath)
    seedLabelItem(raw)
    insertLabelWithLabeler(raw, 'machine:foo')
    raw.close()

    const store = openStore({ path: dbPath })
    try {
      const rows = store.labels.labels(asLabelSetId(1))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.labeler).toBe('machine:foo')
    } finally {
      store.close()
    }
  })
})
