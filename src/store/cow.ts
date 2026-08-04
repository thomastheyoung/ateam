import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  asRevisionId,
  canonicalBytes,
  FatalError,
  type FingerprintPayload,
  type RevisionId,
} from '../domain/index.ts'
import type { RevisionStore, RevisionSummary, StoredRevision } from './types.ts'

/**
 * Copy-on-write fingerprint revisions.
 *
 * The whole module rests on one decision: `payload` is serialized ONCE, at
 * `append()`, via `canonicalBytes`, and stored as a BLOB. Every read returns
 * those bytes verbatim and never re-serializes. That is what keeps "50
 * revisions, every prior one byte-identical" true forever rather than true
 * until the next serializer change — see ADR-0004, "Byte identity is a
 * storage decision, not a serialization discipline."
 *
 * `supersedes` is never a parameter. It is read from the database and written
 * back inside the SAME immediate transaction as the insert, which is what
 * makes a concurrent double-append fail on the partial unique index
 * (`idx_fp_single_root`) instead of silently forking the chain — reading the
 * head outside the transaction is exactly how a fork would appear.
 */

interface RevisionRow {
  readonly id: number
  readonly created_at: string
  readonly as_of: string
  readonly supersedes: number | null
  readonly extractor_version: string
  readonly payload: Buffer
  readonly payload_sha256: string
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Turns a raw row into a `StoredRevision`, verifying the hash on the way.
 *
 * Verification happens on EVERY read, not just at append — a bit flip on
 * disk, a truncated BLOB, or a hand-edited row must surface immediately
 * rather than quietly feeding a corrupted payload into `fingerprint diff`.
 */
function toStoredRevision(row: RevisionRow): StoredRevision {
  const actual = sha256Hex(row.payload)
  if (actual !== row.payload_sha256) {
    throw new FatalError(
      'revision-integrity',
      `fingerprint revision ${String(row.id)} failed hash verification on read: ` +
        `expected ${row.payload_sha256}, got ${actual}`,
    )
  }

  // The payload is parsed fresh from the verified bytes for the `.payload`
  // convenience field, but `.payloadBytes` is what round-trips — this parse
  // is a view, not the source of truth.
  const payload = JSON.parse(row.payload.toString('utf8')) as FingerprintPayload

  return {
    id: asRevisionId(row.id),
    createdAt: row.created_at,
    asOf: row.as_of,
    supersedes: row.supersedes === null ? null : asRevisionId(row.supersedes),
    extractorVersion: row.extractor_version,
    payloadBytes: row.payload,
    payload,
  }
}

function toSummary(row: RevisionRow): RevisionSummary {
  return {
    id: asRevisionId(row.id),
    createdAt: row.created_at,
    asOf: row.as_of,
    extractorVersion: row.extractor_version,
  }
}

export function createRevisionStore(db: Database.Database): RevisionStore {
  const selectHead = db.prepare<[], RevisionRow>(`
    SELECT id, created_at, as_of, supersedes, extractor_version, payload, payload_sha256
    FROM fingerprint_revisions
    WHERE id NOT IN (
      SELECT supersedes FROM fingerprint_revisions WHERE supersedes IS NOT NULL
    )
  `)

  const selectById = db.prepare<[id: number], RevisionRow>(`
    SELECT id, created_at, as_of, supersedes, extractor_version, payload, payload_sha256
    FROM fingerprint_revisions
    WHERE id = ?
  `)

  const selectAll = db.prepare<[], RevisionRow>(`
    SELECT id, created_at, as_of, supersedes, extractor_version, payload, payload_sha256
    FROM fingerprint_revisions
    ORDER BY id ASC
  `)

  const selectCount = db.prepare<[], { readonly c: number }>(
    'SELECT count(*) AS c FROM fingerprint_revisions',
  )

  const insert = db.prepare<
    [
      createdAt: string,
      asOf: string,
      supersedes: number | null,
      extractorVersion: string,
      payload: Buffer,
      payloadSha256: string,
    ]
  >(`
    INSERT INTO fingerprint_revisions
      (created_at, as_of, supersedes, extractor_version, payload, payload_sha256)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  /**
   * IMMEDIATE: the head read and the insert must not interleave with another
   * writer's head read and insert. `deferred` (better-sqlite3's default)
   * acquires the write lock lazily, which would let two concurrent appends
   * both read the same head before either inserts — two rows superseding the
   * same ancestor, caught only by the UNIQUE constraint on `supersedes` after
   * the fact. IMMEDIATE takes the lock up front, so the second transaction
   * blocks until the first commits and sees the new head.
   */
  const appendTxn = db.transaction((payload: FingerprintPayload): number => {
    const head = selectHead.get()
    const bytes = canonicalBytes(payload)
    const hash = sha256Hex(bytes)
    const now = new Date().toISOString()

    const result = insert.run(
      now,
      payload.asOf,
      head?.id ?? null,
      payload.extractorVersion,
      bytes,
      hash,
    )
    return Number(result.lastInsertRowid)
  })

  return {
    append(payload: FingerprintPayload): RevisionId {
      // .immediate(), not the default deferred mode: the write lock must be
      // acquired before the head read below runs, not lazily on first write.
      // Deferred would let two concurrent appends both read the same head
      // before either inserts — exactly how a fork would appear, and the
      // reason `supersedes` is computed in here rather than accepted as a
      // parameter (see the doc comment on RevisionStore.append).
      const id = appendTxn.immediate(payload)
      return asRevisionId(id)
    },

    get(id: RevisionId): StoredRevision {
      const row = selectById.get(id)
      if (row === undefined) {
        throw new FatalError(
          'store-corruption',
          `fingerprint revision ${String(id)} does not exist`,
        )
      }
      return toStoredRevision(row)
    },

    head(): StoredRevision | null {
      const row = selectHead.get()
      return row === undefined ? null : toStoredRevision(row)
    },

    list(): readonly RevisionSummary[] {
      return selectAll.all().map(toSummary)
    },

    count(): number {
      const row = selectCount.get()
      // `count(*)` always returns exactly one row; narrowed rather than
      // asserted, since noUncheckedIndexedAccess treats `.get()` as possibly
      // undefined regardless of the query shape.
      if (row === undefined) {
        throw new FatalError('store-corruption', 'COUNT(*) query returned no row')
      }
      return row.c
    },
  }
}
