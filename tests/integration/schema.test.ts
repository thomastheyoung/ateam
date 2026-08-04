import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import { readSourceFile } from '../helpers/fixtures.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * Schema invariants, each pinned because it was found broken by review rather
 * than reasoned about in advance. These are regression tests for defects that
 * were real, reproduced, and fixed — not hypotheticals.
 */

const SCHEMA = readSourceFile('store', 'migrations', '0001_init.sql')

function freshDb(): Database.Database {
  const db = new Database(makeTempDbPath('schema'))
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)
  return db
}

/** A minimal scanned session with one human prompt. */
function seedSession(db: Database.Database): void {
  db.exec(`
    INSERT INTO projects (id, dir_name, decoded_path) VALUES (1, '-p', '/p');
    INSERT INTO scan_runs (id, started_at, reader_version, args_json) VALUES (1, 't', 'v1', '{}');
    INSERT INTO files (id, project_id, path, depth, kind, size_bytes, mtime_ms)
      VALUES (1, 1, '/p/s1.jsonl', 1, 'session', 10, 1);
    INSERT INTO sessions (id, project_id, file_id, record_count) VALUES ('s1', 1, 1, 1);
    INSERT INTO records (uuid, session_id, type) VALUES ('u1', 's1', 'user');
    INSERT INTO prompts (uuid, session_id, project_id, text, prompt_source, is_human, on_final_path, timestamp, is_depth1)
      VALUES ('u1', 's1', 1, 'hi', 'typed', 1, 1, 't', 1);
  `)
}

/** A drawn sample plus one hand-applied label — the expensive artifact. */
function seedLabels(db: Database.Database): void {
  db.exec(`
    INSERT INTO label_sets (id, created_at, seed, n, strategy) VALUES (1, 't', 42, 1, 'uniform');
    INSERT INTO label_items (label_set_id, prompt_uuid, position, text, prompt_sha256)
      VALUES (1, 'u1', 0, 'hi', 'sha-of-hi');
    INSERT INTO labels (label_set_id, prompt_uuid, labeler, is_feedback, prompt_sha256, labeled_at)
      VALUES (1, 'u1', 'human', 1, 'sha-of-hi', 't');
  `)
}

describe('schema', () => {
  let db: Database.Database

  beforeEach(() => {
    db = freshDb()
  })

  it('applies cleanly', () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
      name: string
    }[]
    expect(tables.map((t) => t.name)).toContain('fingerprint_revisions')
  })

  describe('rescan after labeling', () => {
    // The defect this pins would have surfaced only AFTER the author spent
    // days hand-labeling: the delete-then-reinsert in loadSession hit a
    // label_items FK and aborted every subsequent scan of that session.
    it('does not block the delete-then-reinsert a rescan performs', () => {
      seedSession(db)
      seedLabels(db)
      expect(() => {
        db.exec("DELETE FROM sessions WHERE id = 's1'")
      }).not.toThrow()
    })

    it('preserves the labeled sample when the session is re-scanned', () => {
      seedSession(db)
      seedLabels(db)
      db.exec("DELETE FROM sessions WHERE id = 's1'")

      const labels = db.prepare('SELECT count(*) AS c FROM labels').get() as { c: number }
      const items = db.prepare('SELECT count(*) AS c FROM label_items').get() as { c: number }
      expect(labels.c).toBe(1)
      expect(items.c).toBe(1)
    })

    it('keeps the sample text frozen, so the hash check is not tautological', () => {
      seedSession(db)
      seedLabels(db)
      // The corpus changes; the sample must not follow it.
      db.exec("UPDATE prompts SET text = 'edited' WHERE uuid = 'u1'")

      const item = db.prepare('SELECT text FROM label_items WHERE prompt_uuid = ?').get('u1') as {
        text: string
      }
      expect(item.text).toBe('hi')
    })
  })

  it('allows a vanished file to be pruned, cascading its session and records', () => {
    seedSession(db)
    db.exec('DELETE FROM files WHERE id = 1')

    const sessions = db.prepare('SELECT count(*) AS c FROM sessions').get() as { c: number }
    const records = db.prepare('SELECT count(*) AS c FROM records').get() as { c: number }
    expect(sessions.c).toBe(0)
    expect(records.c).toBe(0)
  })

  describe('append-only revisions', () => {
    const insert = `INSERT INTO fingerprint_revisions
      (created_at, as_of, supersedes, extractor_version, payload, payload_sha256)
      VALUES (?, ?, ?, ?, ?, ?)`

    it('refuses UPDATE and DELETE at the database level', () => {
      db.prepare(insert).run('t', 't', null, 'v1', Buffer.from('{}'), 'h')
      expect(() => {
        db.exec("UPDATE fingerprint_revisions SET as_of = 'x' WHERE id = 1")
      }).toThrow(/append-only/)
      expect(() => {
        db.exec('DELETE FROM fingerprint_revisions WHERE id = 1')
      }).toThrow(/append-only/)
    })

    it('permits exactly one root', () => {
      // UNIQUE alone does not give this: SQL allows unlimited NULLs in a
      // unique column, so two concurrent first-appends would both succeed and
      // head() would become ambiguous with no error anywhere.
      db.prepare(insert).run('t', 't', null, 'v1', Buffer.from('{"a":1}'), 'h1')
      expect(() =>
        db.prepare(insert).run('t', 't', null, 'v1', Buffer.from('{"b":2}'), 'h2'),
      ).toThrow(/UNIQUE|constraint/)
    })

    it('permits a chained append but not a fork on the same ancestor', () => {
      const root = db.prepare(insert).run('t', 't', null, 'v1', Buffer.from('{"a":1}'), 'h1')
      const rootId = Number(root.lastInsertRowid)

      expect(() =>
        db.prepare(insert).run('t', 't', rootId, 'v1', Buffer.from('{"b":2}'), 'h2'),
      ).not.toThrow()
      expect(() =>
        db.prepare(insert).run('t', 't', rootId, 'v1', Buffer.from('{"c":3}'), 'h3'),
      ).toThrow(/UNIQUE|constraint/)
    })

    it('returns payload bytes verbatim', () => {
      // Byte identity is a storage property, not a serializer property: reads
      // never re-serialize, so a future serializer change cannot break it.
      const payload = Buffer.from('{"asOf":"2026-08-03","schemaVersion":1}')
      db.prepare(insert).run('t', 't', null, 'v1', payload, 'h')

      const row = db.prepare('SELECT payload FROM fingerprint_revisions WHERE id = 1').get() as {
        payload: Buffer
      }
      expect(row.payload.equals(payload)).toBe(true)
    })
  })

  it('accepts an unexpected depth rather than failing the insert', () => {
    // Corpus surprises are values. A CHECK (depth IN (1,3,5)) would turn a
    // deeper nesting into a fatal error on corpus data.
    db.exec("INSERT INTO projects (id, dir_name, decoded_path) VALUES (1, '-p', '/p')")
    expect(() => {
      db.exec(`INSERT INTO files (id, project_id, path, depth, kind, size_bytes, mtime_ms)
               VALUES (9, 1, '/p/deep.jsonl', 7, 'subagent', 1, 1)`)
    }).not.toThrow()
  })
})
