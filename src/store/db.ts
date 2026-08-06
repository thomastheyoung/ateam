import { createHash } from 'node:crypto'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { listDir, readFileBytes } from '../corpus/fs.ts'
import {
  type AnomalyKind,
  asLabelSetId,
  asProjectDir,
  asRecordUuid,
  asScanRunId,
  asSessionId,
  type BaselineMetric,
  billableEquivalent,
  type CorpusFile,
  FatalError,
  type Label,
  type Labeler,
  type LabelSetId,
  type Logger,
  type Prompt,
  RATES_VERSION,
  type SampleItem,
  type SampleSpec,
  type ScanAnomaly,
  type ScanRunId,
  type ScanSummary,
  type SessionBundle,
  silentLogger,
} from '../domain/index.ts'
import { createRevisionStore } from './cow.ts'
import type {
  BranchStats,
  CorpusStats,
  IngestApi,
  LabelApi,
  ModelUsage,
  OpenStore,
  PromptFilter,
  QueryApi,
  Store,
  StoreOptions,
} from './types.ts'

/**
 * `openStore`: pragmas, migrations, and the four sub-APIs.
 *
 * This file is the only place in the codebase that contains a SQL string
 * outside `migrations/` — see the rule stated at the top of `types.ts`. No
 * `better-sqlite3` handle ever appears in a `types.ts` signature, so a caller
 * cannot reach around `Store` to issue its own SQL.
 */

const MIGRATIONS_DIR = join(import.meta.dirname, 'migrations')

/** Reads and applies every migration numerically above the current version. */
function applyMigrations(db: Database.Database, logger: Logger): void {
  // `meta` is created BY 0001_init.sql, not here — the migration file is the
  // sole owner of the schema, including its own bookkeeping table. Checking
  // sqlite_master rather than pre-creating `meta` is what lets migration
  // 0001 run on a genuinely empty database without colliding with itself.
  const metaExists = db
    .prepare<[], { readonly name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    )
    .get()

  const currentRow =
    metaExists === undefined
      ? undefined
      : db
          .prepare<[], { readonly value: string }>(
            "SELECT value FROM meta WHERE key = 'schema_version'",
          )
          .get()
  const current = currentRow === undefined ? 0 : Number(currentRow.value)

  const files = listDir(MIGRATIONS_DIR)
    .filter((entry) => entry.isFile && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort() // numeric prefixes (0001_, 0002_...) sort lexicographically and numerically alike

  for (const file of files) {
    const match = /^(\d+)_/.exec(file)
    if (match === null) continue
    const version = Number(match[1])
    if (version <= current) continue

    const sql = readFileBytes(join(MIGRATIONS_DIR, file)).toString('utf8')
    // Our data, our schema: a migration failure is fatal, never a value to
    // report and continue past — proceeding on a half-applied schema would
    // corrupt every table it touches.
    //
    // `setVersion` is prepared INSIDE the transaction, after `db.exec(sql)`
    // runs, rather than once before the loop: on migration 0001, `meta` does
    // not exist until that `exec` creates it, and better-sqlite3 prepares
    // statements eagerly — preparing this outside the loop throws "no such
    // table: meta" on a brand-new database, before a single migration runs.
    try {
      db.transaction(() => {
        db.exec(sql)
        db.prepare(
          "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run(String(version))
      })()
    } catch (error) {
      throw new FatalError('migration-failure', `migration ${file} failed to apply`, {
        cause: error,
      })
    }
    logger.info('applied migration', { file, version })
  }
}

function openDatabase(options: StoreOptions, logger: Logger): Database.Database {
  let db: Database.Database
  try {
    db = new Database(options.path, { readonly: options.readonly === true })
  } catch (error) {
    throw new FatalError('io-failure', `failed to open database at ${options.path}`, {
      cause: error,
    })
  }

  // WAL + synchronous=NORMAL: the durability/throughput tradeoff a batched
  // loader needs — fsync on checkpoint rather than every commit. foreign_keys
  // is OFF by default per SQLite connection and must be set on every open, not
  // just at schema-creation time, or the CASCADE deletes the schema declares
  // silently do nothing.
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')

  if (options.readonly !== true) {
    applyMigrations(db, logger)
  }

  return db
}

/**
 * Kinds produced by `walkCorpus` itself, which belong to no `SessionBundle` —
 * see `normalize.ts`'s "WALK ANOMALIES belong to no session" comment.
 * `loadSession`'s delete-then-reinsert must not touch these: walk anomalies
 * land on the SAME real corpus path a bundle for that file also carries
 * (`walk.ts` sets `file` to the actual `.jsonl`), and a `--full` scan parses
 * subagents at any depth, so a depth-7 file gets BOTH an `unexpected-depth`
 * anomaly from the walk AND a bundle from `normalizeFile` the moment deeper
 * nesting exists — 0001_init.sql already anticipates it as "plausible."
 * `satisfies readonly AnomalyKind[]` is what makes this exhaustive by
 * construction: adding a tenth `AnomalyKind` forces whoever adds it to
 * decide whether it belongs here, rather than silently leaving `loadSession`
 * free to delete a kind it did not write.
 */
const WALK_ANOMALY_KINDS = ['unexpected-depth'] as const satisfies readonly AnomalyKind[]

// --- IngestApi ---------------------------------------------------------

function createIngestApi(db: Database.Database): IngestApi {
  const insertScanRun = db.prepare<[startedAt: string, readerVersion: string, argsJson: string]>(
    'INSERT INTO scan_runs (started_at, reader_version, args_json) VALUES (?, ?, ?)',
  )
  const finishRunStmt = db.prepare<[finishedAt: string, id: number]>(
    'UPDATE scan_runs SET finished_at = ? WHERE id = ?',
  )

  const selectFileMeta = db.prepare<
    [path: string],
    { readonly size_bytes: number; readonly mtime_ms: number }
  >('SELECT size_bytes, mtime_ms FROM files WHERE path = ?')

  const upsertFile = db.prepare<
    [
      projectId: number,
      path: string,
      depth: number,
      kind: string,
      parentSessionId: string | null,
      sizeBytes: number,
      mtimeMs: number,
      scanRunId: number,
    ]
  >(`
    INSERT INTO files (project_id, path, depth, kind, parent_session_id, size_bytes, mtime_ms, last_scan_run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      depth = excluded.depth,
      kind = excluded.kind,
      parent_session_id = excluded.parent_session_id,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      last_scan_run_id = excluded.last_scan_run_id
  `)

  const selectProjectByDir = db.prepare<[dirName: string], { readonly id: number }>(
    'SELECT id FROM projects WHERE dir_name = ?',
  )
  const insertProject = db.prepare<[dirName: string, decodedPath: string]>(
    'INSERT INTO projects (dir_name, decoded_path) VALUES (?, ?)',
  )

  const selectFileIdByPath = db.prepare<[path: string], { readonly id: number }>(
    'SELECT id FROM files WHERE path = ?',
  )

  /**
   * Marks a file as PARSED, as opposed to merely inventoried.
   *
   * Deliberately not folded into `upsertFile`, which runs for every file at
   * every depth — that is "files seen". This runs only inside `loadSession`,
   * which runs only for files actually parsed, roughly a quarter of them under
   * default depth gating. Success criterion 1 requires the two to be reported
   * as separate numbers and warns that collapsing them "invites someone to fix
   * a false mismatch by loosening the check", so setting the flag at inventory
   * time would make the columns agree by construction and quietly retire the
   * check.
   *
   * Never reset to 0: a file parsed by an earlier run stays parsed, and a
   * re-scan that skips it on `shouldParse` has not un-parsed it.
   */
  const markFileParsed = db.prepare<[id: number]>('UPDATE files SET parsed = 1 WHERE id = ?')

  const deleteSession = db.prepare<[sessionId: string]>('DELETE FROM sessions WHERE id = ?')

  const insertSession = db.prepare<
    [
      id: string,
      projectId: number,
      fileId: number,
      parentSessionId: string | null,
      startedAt: string | null,
      endedAt: string | null,
      leafUuid: string | null,
      ccVersion: string | null,
      recordCount: number,
      unknownTypeJson: string,
    ]
  >(`
    INSERT INTO sessions
      (id, project_id, file_id, parent_session_id, started_at, ended_at, leaf_uuid, cc_version, record_count, unknown_type_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const insertRecord = db.prepare<
    [
      uuid: string,
      sessionId: string,
      parentUuid: string | null,
      type: string,
      timestamp: string | null,
      isSidechain: number,
      onFinalPath: number,
    ]
  >(`
    INSERT INTO records (uuid, session_id, parent_uuid, type, timestamp, is_sidechain, on_final_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  const insertPrompt = db.prepare<
    [
      uuid: string,
      sessionId: string,
      projectId: number,
      text: string,
      promptSource: string,
      originKind: string | null,
      isHuman: number,
      onFinalPath: number,
      isSidechain: number,
      timestamp: string,
      gitBranch: string | null,
      cwd: string | null,
      isDepth1: number,
    ]
  >(`
    INSERT INTO prompts
      (uuid, session_id, project_id, text, prompt_source, origin_kind, is_human, on_final_path, is_sidechain, timestamp, git_branch, cwd, is_depth1)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const insertTurn = db.prepare<
    [
      uuid: string,
      sessionId: string,
      model: string,
      input: number,
      output: number,
      cacheCreation: number,
      cacheRead: number,
      timestamp: string,
    ]
  >(`
    INSERT INTO turns
      (uuid, session_id, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const insertAnomaly = db.prepare<
    [
      scanRunId: number,
      filePath: string,
      line: number | null,
      kind: string,
      field: string | null,
      detail: string,
    ]
  >(`
    INSERT INTO anomalies (scan_run_id, file_path, line_no, kind, field, detail)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  // `anomalies.file_path` has no FOREIGN KEY (see 0001_init.sql) — it is a
  // bare TEXT column, so nothing cascades into it. Without this, delete-then-
  // reinsert on `sessions` and `files` leaves anomalies from earlier runs
  // piling up forever: `computeCorpusStats` has no run scoping, so a second
  // scan of the same file reports double counts.
  //
  // NARROWED to exclude WALK_ANOMALY_KINDS, deliberately — this statement
  // backs `loadSession`, which can only ever have WRITTEN bundle-level
  // anomalies for this path (normalizeFile's eight kinds), never a walk-level
  // one (unexpected-depth, written by walkCorpus before any bundle exists).
  // An unscoped `WHERE file_path = ?` here would delete a walk anomaly that
  // `recordAnomalies` wrote for the same path out from under it — measured:
  // recordAnomalies(unexpected-depth) then loadSession(bundle) for the same
  // path silently dropped the walk anomaly to 0. The rule is "delete only
  // what you yourself write." `pruneMissingFiles` below intentionally does
  // NOT use this statement — it deletes the file, so every kind of anomaly
  // about it should go, walk-level included; see its own delete for why that
  // one stays broad.
  const deleteBundleAnomaliesForFile = db.prepare<[filePath: string, ...string[]]>(
    `DELETE FROM anomalies WHERE file_path = ? AND kind NOT IN (${WALK_ANOMALY_KINDS.map(() => '?').join(', ')})`,
  )

  /**
   * Which session, if any, already owns a uuid — and which file that session
   * was read from.
   *
   * This is the ONE cross-file question in the whole ingest path, and it lives
   * here because here is the only place it can be asked. `scanCorpus` parses
   * one file per task with no shared uuid index (ADR-0003's closing paragraph
   * licenses that: "no `parentUuid` in the current corpus crosses a file
   * boundary... what they license today is the normalizer treating one file as
   * one closed tree, which is what makes per-file concurrency safe with no
   * cross-file join"). The store is where both copies first coexist.
   *
   * The join to `files` is what makes the tie-break data-determined rather
   * than order-determined — see `resolveUuidConflict`. `records.uuid` is the
   * PRIMARY KEY, so the lookup is an index seek, and it runs only for uuids
   * this bundle actually carries.
   */
  const selectUuidOwner = db.prepare<
    [uuid: string],
    { readonly session_id: string; readonly path: string }
  >(`
    SELECT r.session_id, f.path
    FROM records r
    JOIN sessions s ON s.id = r.session_id
    JOIN files f ON f.id = s.file_id
    WHERE r.uuid = ?
  `)

  const deleteRecordByUuid = db.prepare<[uuid: string]>('DELETE FROM records WHERE uuid = ?')

  /**
   * Clears a stale `cross-file-uuid` anomaly filed against a file OTHER than
   * the one being loaded.
   *
   * Needed because `cross-file-uuid` is the only kind `loadSession` writes
   * against someone else's `file_path`, which breaks the "delete only what you
   * yourself write" rule `deleteBundleAnomaliesForFile` is built on — that
   * statement is scoped to `bundle.file.path`, so it can never reach a row
   * this bundle filed against the loser.
   *
   * HONEST STATUS: this is DEFENSIVE — nothing today depends on it — and it
   * is kept deliberately rather than deleted. Measured 2026-08-06 by exhausting
   * all 28 load orderings of a colliding pair up to length 4: the row count
   * never exceeds 1 with or without this delete. The reason is
   * `deleteRecordByUuid` a few lines below — once the loser's record is gone
   * from `records`, `selectUuidOwner` returns nothing on any later load, so
   * the branch that files this anomaly runs AT MOST ONCE per collision per
   * store. Removing this statement is therefore a surviving mutant today.
   *
   * It stays because the safety is coming from the wrong place. Nothing
   * declares "the else-branch fires at most once"; it is an emergent
   * consequence of a delete three lines away, and any change that keeps the
   * loser's row (say, resolving collisions by flagging rather than deleting)
   * reinstates the duplicate immediately — with `computeCorpusStats` having no
   * run scoping to hide it. That is the hazard
   * `deleteBundleAnomaliesForFile`'s own comment describes, arriving through
   * the one path it does not cover, because it is scoped to
   * `bundle.file.path` and this row is filed against someone else's.
   *
   * Scoped to `(file_path, kind, detail)` rather than `(file_path, kind)` so
   * that a file losing several DIFFERENT uuids keeps one row per uuid: `detail`
   * embeds the uuid, so this replaces this collision's row and no other.
   */
  const deleteForeignCrossFileAnomaly = db.prepare<[filePath: string, detail: string]>(
    "DELETE FROM anomalies WHERE file_path = ? AND kind = 'cross-file-uuid' AND detail = ?",
  )

  /**
   * THE TIE-BREAK, and the reason this is a function rather than three lines
   * inline: it must be a TOTAL ORDER OVER DATA, never over arrival time.
   *
   * Two files in the corpus carry the same uuids under different sessionIds
   * (measured 2026-08-06: `a332e031…` and `21f1a33d…` in
   * `-Users-tlj-local-vineo`, 132 shared uuids). `scanCorpus` runs with
   * concurrency 8, so WHICH of the two reaches `loadSession` first is a race.
   * Keeping "whoever got here first" would make the surviving row — and every
   * downstream count, sample draw and label item keyed on it — differ between
   * two scans of an unchanged corpus. Success criterion 3 requires those two
   * scans to agree. ADR-0003:106 rejects order-dependence for `cycle` on
   * exactly this ground; the same rule applies with more at stake, because
   * this decides which ROWS EXIST rather than how one is labelled.
   *
   * The order is lexicographic on `file_path`, which is unique per row in
   * `files` and stable across runs. The LOWER path wins. There is no claim
   * that the winner is the "real" or "original" record — the corpus does not
   * say. Both files' records disagree on `sessionKind` (132/132) and
   * `gitBranch` (127/132), and NEITHER file carries a `parentSessionId`, so
   * nothing in the data declares one a fork of the other. This picks a
   * winner reproducibly; it does not pretend to pick the right one. That is
   * why the loser is recorded as an anomaly rather than silently dropped.
   */
  function incumbentWins(incumbentPath: string, challengerPath: string): boolean {
    return incumbentPath < challengerPath
  }

  /**
   * Resolves a project's row id, creating it on first sight. `projects` is
   * small (tens of rows across the whole corpus) so this is a point lookup
   * per file, not a hot path worth batching separately from `loadSession`.
   */
  function resolveProjectId(projectDir: string): number {
    const existing = selectProjectByDir.get(projectDir)
    if (existing !== undefined) return existing.id
    const result = insertProject.run(projectDir, projectDir)
    return Number(result.lastInsertRowid)
  }

  return {
    beginRun(meta): ScanRunId {
      const result = insertScanRun.run(new Date().toISOString(), meta.readerVersion, meta.argsJson)
      return asScanRunId(Number(result.lastInsertRowid))
    },

    shouldParse(file: CorpusFile): boolean {
      const existing = selectFileMeta.get(file.path)
      if (existing === undefined) return true
      return existing.size_bytes !== file.sizeBytes || existing.mtime_ms !== file.mtimeMs
    },

    recordInventory(runId: ScanRunId, file: CorpusFile): void {
      const projectId = resolveProjectId(file.projectDir)
      upsertFile.run(
        projectId,
        file.path,
        file.depth,
        file.kind,
        file.parentSessionId,
        file.sizeBytes,
        file.mtimeMs,
        runId,
      )
    },

    // One transaction per file: delete-then-reinsert. This is what makes a
    // rescan idempotent rather than duplicating — and because it is a single
    // transaction, a crash mid-load leaves the PREVIOUS scan's rows intact
    // rather than a half-written session.
    loadSession(runId: ScanRunId, bundle: SessionBundle): void {
      const txn = db.transaction((): void => {
        const projectId = resolveProjectId(bundle.file.projectDir)
        const fileRow = selectFileIdByPath.get(bundle.file.path)
        if (fileRow === undefined) {
          throw new FatalError(
            'invariant-violation',
            `loadSession called for ${bundle.file.path} before recordInventory`,
          )
        }

        // Reaching this point means the file was parsed, not merely seen —
        // inside the transaction so a crash mid-load cannot leave a file
        // flagged parsed with no session rows to show for it.
        markFileParsed.run(fileRow.id)

        // Anomalies are keyed by file_path, not scan_run_id, and carry no FK —
        // so unlike records/prompts/turns they do NOT cascade off deleteSession
        // below. Deleting them here, in the SAME transaction, is what makes a
        // rescan's anomaly count match a fresh scan's rather than accumulate
        // every prior run's rows on top, and is safe to run even when this
        // file produced zero anomalies last time — DELETE of no rows is a
        // no-op. NARROWED to exclude walk-level kinds — see
        // deleteBundleAnomaliesForFile's own comment for why an unscoped
        // delete here silently destroys a walk anomaly for the same path.
        // One consequence worth naming: a surviving anomaly row is always
        // stamped with the scan_run_id of the MOST RECENT run that parsed
        // its file, never an earlier one — so a future "what did run N find"
        // query against `idx_anomalies_run` will not see history for runs
        // that have since been superseded by a rescan of the same file.
        deleteBundleAnomaliesForFile.run(bundle.file.path, ...WALK_ANOMALY_KINDS)

        // Bundle anomalies are inserted HERE, in the same transaction as the
        // delete above, rather than left to a separate
        // IngestApi.recordAnomalies call — a prior version split delete and
        // insert across two methods with an ordering contract enforced only
        // by a doc comment, which a batching driver could violate. Today
        // ADR-0003 measures one session per file, so the two anomaly sets
        // (bundle-level here, walk-level in recordAnomalies) cannot collide
        // on a path — but ADR-0003 states that as a MEASUREMENT, not a law,
        // precisely because `duplicate-uuid` and `multiple-session-ids` exist
        // as anomaly kinds for the day a future corpus breaks it. Folding the
        // insert into this transaction makes delete-then-reinsert atomic per
        // file the same way sessions already are below, so the ordering
        // hazard stops existing rather than being documented against.
        for (const anomaly of bundle.anomalies) {
          insertAnomaly.run(
            runId,
            anomaly.file,
            anomaly.line,
            anomaly.kind,
            anomaly.field,
            anomaly.detail,
          )
        }

        // DELETE cascades to records/prompts/turns via ON DELETE CASCADE in
        // the schema; label_items/labels are NOT children of sessions, so a
        // hand-labeled sample survives this every time. See ADR-0004.
        deleteSession.run(bundle.sessionId)

        insertSession.run(
          bundle.sessionId,
          projectId,
          fileRow.id,
          bundle.file.parentSessionId,
          bundle.records[0]?.timestamp ?? null,
          bundle.records.at(-1)?.timestamp ?? null,
          bundle.leafUuid,
          bundle.claudeCodeVersion,
          bundle.records.length,
          JSON.stringify(bundle.unknownTypeCounts),
        )

        // CROSS-FILE UUID COLLISIONS, resolved before ANY insert below.
        //
        // `records.uuid` is a GLOBAL primary key but `tree.ts`'s `dedupe()`
        // is per-file, so a uuid appearing in two DIFFERENT files reaches
        // here undeduplicated and SQLite throws a raw UNIQUE-constraint
        // error — which is what aborted the 2026-08-06 full scan at 433 of
        // 2863 files. `deleteSession` above cannot prevent it: it is scoped
        // to the session being loaded and the other copy belongs to a
        // different session, in a different file, possibly loaded by an
        // earlier RUN.
        //
        // Computed as a set FIRST, and consulted by all three insert loops,
        // because `prompts.uuid` and `turns.uuid` are
        // `REFERENCES records(uuid) ON DELETE CASCADE` with
        // `foreign_keys = ON` — dropping a record while still inserting its
        // prompt just trades a UNIQUE violation for an FK violation.
        //
        // Note the asymmetry with `duplicate-uuid`: there the FIRST sighting
        // is kept and later ones dropped, because within one file "first" is
        // a real, reproducible property of file order. Across files it is a
        // race between concurrent parse tasks, so `incumbentWins` decides on
        // path instead. See its comment for why the winner is arbitrary-but-
        // stable rather than correct.
        const droppedUuids = new Set<string>()
        for (const record of bundle.records) {
          const owner = selectUuidOwner.get(record.uuid)
          // Unowned, or owned by THIS session — the latter is the ordinary
          // rescan path, where `deleteSession` above has already removed the
          // rows and this lookup finds nothing. Belt-and-braces on
          // `session_id` regardless, so a future change to the delete order
          // cannot turn a rescan into a self-collision that drops everything.
          if (owner === undefined || owner.session_id === bundle.sessionId) continue

          if (incumbentWins(owner.path, bundle.file.path)) {
            // The row already in the store wins. Drop ours, and say so.
            droppedUuids.add(record.uuid)
            insertAnomaly.run(
              runId,
              bundle.file.path,
              // `line: null`, like `missing-leaf`. `RecordSkeleton` carries no
              // line number and `domain/corpus.ts` is frozen (ADR-0004), so
              // this is the honest value rather than a fabricated 0. The uuid
              // in `detail` is what a reader greps for anyway.
              null,
              'cross-file-uuid',
              'uuid',
              `uuid ${record.uuid} is also in ${owner.path} (session ${owner.session_id}), which sorts lower and keeps it; this file's copy is dropped`,
            )
          } else {
            // We win. Remove the incumbent's row — NOT via `deleteSession`,
            // which would delete that entire other session, but by uuid, so
            // only the colliding records go and the rest of that session
            // survives. CASCADE takes its prompt/turn rows with it.
            //
            // The anomaly is filed against the LOSER's path, not ours, so
            // that `anomalies.file_path` always names the file whose records
            // are missing from the store. That is the file a reader needs to
            // open. It does mean this row is deleted by
            // `deleteBundleAnomaliesForFile` when the loser is itself
            // rescanned later — correct, since that rescan re-runs this same
            // resolution and re-files it.
            deleteRecordByUuid.run(record.uuid)
            const detail = `uuid ${record.uuid} is also in ${bundle.file.path} (session ${bundle.sessionId}), which sorts lower and keeps it; this file's copy is dropped`
            // Delete-then-insert, the same shape as every other anomaly write
            // here — but against the LOSER's path, which
            // `deleteBundleAnomaliesForFile` above cannot reach. See that
            // statement's comment for what accumulates without this.
            deleteForeignCrossFileAnomaly.run(owner.path, detail)
            insertAnomaly.run(runId, owner.path, null, 'cross-file-uuid', 'uuid', detail)
          }
        }

        for (const record of bundle.records) {
          if (droppedUuids.has(record.uuid)) continue
          insertRecord.run(
            record.uuid,
            bundle.sessionId,
            record.parentUuid,
            record.type,
            record.timestamp,
            record.isSidechain ? 1 : 0,
            record.onFinalPath ? 1 : 0,
          )
        }

        const isDepth1 = bundle.file.depth === 1 ? 1 : 0
        for (const prompt of bundle.prompts) {
          // A dropped record takes its prompt with it — `prompts.uuid`
          // REFERENCES `records(uuid)`, so inserting this would be an FK
          // violation, i.e. the same abort with a different error code.
          if (droppedUuids.has(prompt.uuid)) continue
          insertPrompt.run(
            prompt.uuid,
            prompt.sessionId,
            projectId,
            prompt.text,
            prompt.source,
            prompt.originKind,
            prompt.isHuman ? 1 : 0,
            prompt.onFinalPath ? 1 : 0,
            prompt.isSidechain ? 1 : 0,
            prompt.timestamp,
            prompt.gitBranch,
            prompt.cwd,
            isDepth1,
          )
        }

        for (const turn of bundle.turns) {
          // Same FK reason as prompts above.
          if (droppedUuids.has(turn.uuid)) continue
          insertTurn.run(
            turn.uuid,
            turn.sessionId,
            turn.model,
            turn.usage.input,
            turn.usage.output,
            turn.usage.cacheCreation,
            turn.usage.cacheRead,
            turn.timestamp,
          )
        }
      })
      txn()
    },

    // For WALK-LEVEL anomalies only — ones with no owning SessionBundle, e.g.
    // a file that fails to open at all. Anomalies that DO belong to a bundle
    // are inserted by loadSession itself now, in the same delete-then-
    // reinsert transaction as everything else in that file, which is what
    // keeps a rescan idempotent without relying on call-order between two
    // separate methods. Batched: a scan can surface thousands of anomalies
    // (corrupt lines, unknown types) across 1.2GB, and un-batched inserts are
    // the ~100x penalty this store exists to avoid — still true for this
    // narrower caller.
    recordAnomalies(runId: ScanRunId, anomalies: readonly ScanAnomaly[]): void {
      const txn = db.transaction((rows: readonly ScanAnomaly[]): void => {
        for (const anomaly of rows) {
          insertAnomaly.run(
            runId,
            anomaly.file,
            anomaly.line,
            anomaly.kind,
            anomaly.field,
            anomaly.detail,
          )
        }
      })
      txn(anomalies)
    },

    // `summary` is part of the frozen `IngestApi` signature but has nowhere
    // to land: `scan_runs` carries only start/finish timestamps, reader
    // version, and args — every count in `ScanSummary` is either derivable
    // from stored rows (corpusStats() does exactly that) or is scan-local
    // detail (elapsedMs, filesByDepth) with no consumer once the run ends.
    // Adding columns for it would be a schema change "after the first
    // migration ships", which the spec's "Ask first" list names explicitly.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- required by IngestApi's frozen signature
    finishRun(runId: ScanRunId, _summary: ScanSummary): void {
      finishRunStmt.run(new Date().toISOString(), runId)
    },
  }
}

// --- QueryApi ------------------------------------------------------------

interface PromptRow {
  readonly uuid: string
  readonly session_id: string
  readonly project_id: number
  readonly project_dir: string
  readonly text: string
  readonly prompt_source: string
  readonly origin_kind: string | null
  readonly is_human: number
  readonly on_final_path: number
  readonly is_sidechain: number
  readonly timestamp: string
  readonly git_branch: string | null
  readonly cwd: string | null
}

function rowToPrompt(row: PromptRow): Prompt {
  return {
    uuid: asRecordUuid(row.uuid),
    sessionId: asSessionId(row.session_id),
    projectDir: asProjectDir(row.project_dir),
    text: row.text,
    source: row.prompt_source as Prompt['source'],
    originKind: row.origin_kind,
    isHuman: row.is_human === 1,
    onFinalPath: row.on_final_path === 1,
    isSidechain: row.is_sidechain === 1,
    timestamp: row.timestamp,
    gitBranch: row.git_branch,
    cwd: row.cwd,
  }
}

function createQueryApi(db: Database.Database): QueryApi {
  const insertBaseline = db.prepare<
    [
      computedAt: string,
      scanRunId: number,
      preferenceSlug: string,
      restatementCount: number,
      sessionCount: number,
      daySpan: number,
      projectCount: number,
      evidenceJson: string,
    ]
  >(`
    INSERT INTO baseline_metrics
      (computed_at, scan_run_id, preference_slug, restatement_count, session_count, day_span, project_count, evidence_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scan_run_id, preference_slug) DO UPDATE SET
      computed_at = excluded.computed_at,
      restatement_count = excluded.restatement_count,
      session_count = excluded.session_count,
      day_span = excluded.day_span,
      project_count = excluded.project_count,
      evidence_json = excluded.evidence_json
  `)

  const selectBaselines = db.prepare<
    [],
    {
      readonly preference_slug: string
      readonly restatement_count: number
      readonly session_count: number
      readonly day_span: number
      readonly project_count: number
      readonly evidence_json: string
    }
  >(
    'SELECT preference_slug, restatement_count, session_count, day_span, project_count, evidence_json FROM baseline_metrics',
  )

  const selectFilesByPath = db.prepare<[], { readonly id: number; readonly path: string }>(
    'SELECT id, path FROM files',
  )
  const deleteFile = db.prepare<[id: number]>('DELETE FROM files WHERE id = ?')

  // Deliberately BROAD — unlike createIngestApi's deleteBundleAnomaliesForFile,
  // this one is NOT narrowed to exclude WALK_ANOMALY_KINDS. The two look like
  // near-duplicate DELETEs and are not: loadSession's version must spare
  // anomalies it did not write, because the file it is reloading still
  // exists. This one runs when the file is GONE — pruned from `presentPaths`
  // — so every anomaly kind about it, walk-level included, should go too.
  // Resist collapsing these into one statement later; the WHERE clauses
  // differ for a reason tied to what each caller is doing, not by accident.
  //
  // Prepared again here rather than shared with createIngestApi's statement:
  // `createIngestApi` and `createQueryApi` are separate closures with no
  // shared scope, and a prepared statement is cheap enough per store (one
  // process, one connection, opened once) that duplicating the `db.prepare`
  // call is simpler than threading a value across factory functions for it.
  // `files` DELETE cascades to sessions/records/prompts/turns (schema FKs),
  // but anomalies.file_path carries no FK, so a pruned file's anomalies would
  // otherwise survive the file that produced them — visible forever in
  // corpusStats as anomalies attributed to a path `find` no longer sees.
  // That is criterion 1's instrument drifting permanently.
  const deleteAllAnomaliesForFile = db.prepare<[filePath: string]>(
    'DELETE FROM anomalies WHERE file_path = ?',
  )

  return {
    corpusStats(): CorpusStats {
      return computeCorpusStats(db)
    },

    prompts(filter: PromptFilter): readonly Prompt[] {
      const clauses: string[] = []
      const params: (string | number)[] = []

      if (filter.human === 'only') clauses.push('p.is_human = 1')
      if (filter.human === 'excluded') clauses.push('p.is_human = 0')
      if (filter.finalPathOnly === true) clauses.push('p.on_final_path = 1')
      if (filter.depth1Only === true) clauses.push('p.is_depth1 = 1')
      if (filter.projectDir !== undefined) {
        clauses.push('pr.dir_name = ?')
        params.push(filter.projectDir)
      }
      if (filter.since !== undefined) {
        clauses.push('p.timestamp >= ?')
        params.push(filter.since)
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const limit = filter.limit !== undefined ? 'LIMIT ?' : ''
      if (filter.limit !== undefined) params.push(filter.limit)

      // ORDER BY (session_id, uuid) is part of the CONTRACT, not an artifact
      // of the query plan — see the doc comment on QueryApi.prompts. A seeded
      // shuffle downstream is only reproducible if its input order is.
      const sql = `
        SELECT p.uuid, p.session_id, p.project_id, pr.dir_name AS project_dir, p.text,
               p.prompt_source, p.origin_kind, p.is_human, p.on_final_path, p.is_sidechain,
               p.timestamp, p.git_branch, p.cwd
        FROM prompts p
        JOIN projects pr ON pr.id = p.project_id
        ${where}
        ORDER BY p.session_id ASC, p.uuid ASC
        ${limit}
      `
      const stmt = db.prepare<(string | number)[], PromptRow>(sql)
      return stmt.all(...params).map(rowToPrompt)
    },

    depth1UserRecordCount(): number {
      const row = db
        .prepare<[], { readonly c: number }>(
          'SELECT count(*) AS c FROM prompts WHERE is_depth1 = 1',
        )
        .get()
      return row?.c ?? 0
    },

    pruneMissingFiles(presentPaths: ReadonlySet<string>): number {
      // Read all file paths, diff in JS, delete by id inside one transaction.
      // The corpus tops out around 2,500 files, so a full scan here is cheap
      // and avoids building a dynamic NOT IN (...) with thousands of params.
      // Correctness here assumes `presentPaths` is a COMPLETE walk, not a
      // filtered one: inventory events fire for every file at every depth
      // always (ADR-0004), and today nothing gates them. A future flag that
      // gated inventory itself (unlike `--since`, which only gates parsing)
      // would make this over-prune every file it skipped.
      const rows = selectFilesByPath.all()
      const toDelete = rows.filter((row) => !presentPaths.has(row.path))

      // Both id AND path travel into the transaction: `files` is deleted by
      // id (its primary key), but anomalies has no FK to files and is keyed
      // by path instead, so pruning a file without also deleting its
      // anomalies by path would orphan them permanently — see
      // deleteAllAnomaliesForFile's comment above.
      const txn = db.transaction(
        (toPrune: readonly { readonly id: number; readonly path: string }[]): void => {
          for (const row of toPrune) {
            deleteFile.run(row.id)
            deleteAllAnomaliesForFile.run(row.path)
          }
        },
      )
      txn(toDelete)

      return toDelete.length
    },

    saveBaselineMetrics(runId: ScanRunId, metrics: readonly BaselineMetric[]): void {
      const txn = db.transaction((rows: readonly BaselineMetric[]): void => {
        for (const metric of rows) {
          insertBaseline.run(
            new Date().toISOString(),
            runId,
            metric.preferenceSlug,
            metric.restatementCount,
            metric.sessionCount,
            metric.daySpan,
            metric.projectCount,
            JSON.stringify(metric.evidence),
          )
        }
      })
      txn(metrics)
    },

    baselineMetrics(): readonly BaselineMetric[] {
      return selectBaselines.all().map((row) => ({
        preferenceSlug: row.preference_slug,
        restatementCount: row.restatement_count,
        sessionCount: row.session_count,
        daySpan: row.day_span,
        projectCount: row.project_count,
        evidence: JSON.parse(row.evidence_json) as BaselineMetric['evidence'],
      }))
    },
  }
}

/**
 * Every `AnomalyKind`, held at 0. `src/corpus/normalize.ts` keeps the same
 * literal under the name `ZERO_ANOMALY_COUNTS` for the same reason — GROUP BY
 * only returns rows for kinds that actually fired, so seeding from an empty
 * `{}` leaves `stats.anomalyCounts[kind]` `undefined` for every kind absent
 * from THIS run, not 0. `src/domain/` is frozen (ADR-0004) and does not export
 * this array, and `db.ts` must not import from `corpus/` (store cannot depend
 * on corpus — wrong direction), so it is duplicated here rather than shared.
 * The `Readonly<Record<AnomalyKind, number>>` annotation is what makes the
 * duplication safe: a tenth `AnomalyKind` added to the union fails `tsc` on
 * this literal instead of silently returning `undefined` at runtime.
 */
const ZERO_ANOMALY_COUNTS: Readonly<Record<AnomalyKind, number>> = {
  'corrupt-line': 0,
  'unknown-record-type': 0,
  'schema-mismatch': 0,
  'missing-leaf': 0,
  'orphan-record': 0,
  cycle: 0,
  'duplicate-uuid': 0,
  'unexpected-depth': 0,
  'multiple-session-ids': 0,
  // Unlike every other kind here, this one is written BY this module — see
  // `claimUuid` in `loadSession`. So this is the only anomaly count in the
  // system that the store can be nonzero on while `ScanSummary` reports 0;
  // `corpus/normalize.ts`'s copy of this literal explains why that is correct.
  'cross-file-uuid': 0,
}

/** Isolated for readability — `corpusStats` aggregates across most of the schema. */
function computeCorpusStats(db: Database.Database): CorpusStats {
  const filesSeen =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM files').get()?.c ?? 0
  const filesParsed =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM files WHERE parsed = 1').get()
      ?.c ?? 0
  // The depth-1 slice of `filesParsed` — see `CorpusStats.filesParsedDepth1`'s
  // doc comment (src/store/types.ts) for why this exists and the
  // fixed-`--source`-root precondition it relies on.
  const filesParsedDepth1 =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(*) AS c FROM files WHERE parsed = 1 AND depth = 1',
      )
      .get()?.c ?? 0
  const sessions =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM sessions').get()?.c ?? 0
  const projects =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM projects').get()?.c ?? 0
  const totalUserRecords =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM prompts').get()?.c ?? 0
  const humanPrompts =
    db
      .prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM prompts WHERE is_human = 1')
      .get()?.c ?? 0
  const depth1Total =
    db
      .prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM prompts WHERE is_depth1 = 1')
      .get()?.c ?? 0
  const depth1Human =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(*) AS c FROM prompts WHERE is_depth1 = 1 AND is_human = 1',
      )
      .get()?.c ?? 0

  const byModel = db
    .prepare<
      [],
      {
        readonly model: string
        readonly turns: number
        readonly input: number
        readonly output: number
        readonly cache_creation: number
        readonly cache_read: number
      }
    >(
      `SELECT model, count(*) AS turns, sum(input_tokens) AS input, sum(output_tokens) AS output,
              sum(cache_creation_tokens) AS cache_creation, sum(cache_read_tokens) AS cache_read
       FROM turns GROUP BY model`,
    )
    .all()

  const modelUsage: ModelUsage[] = byModel.map((row) => {
    const usage = {
      input: row.input,
      output: row.output,
      cacheCreation: row.cache_creation,
      cacheRead: row.cache_read,
    }
    return {
      model: row.model,
      turns: row.turns,
      usage,
      billableEquivalent: billableEquivalent(usage, row.model),
    }
  })

  const unknownRows = db
    .prepare<[], { readonly unknown_type_json: string }>('SELECT unknown_type_json FROM sessions')
    .all()
  const unknownTypeCounts: Record<string, number> = {}
  for (const row of unknownRows) {
    const parsed = JSON.parse(row.unknown_type_json) as Record<string, number>
    for (const [type, count] of Object.entries(parsed)) {
      unknownTypeCounts[type] = (unknownTypeCounts[type] ?? 0) + count
    }
  }

  const anomalyRows = db
    .prepare<[], { readonly kind: AnomalyKind; readonly c: number }>(
      'SELECT kind, count(*) AS c FROM anomalies GROUP BY kind',
    )
    .all()
  const anomalyCounts: Record<AnomalyKind, number> = { ...ZERO_ANOMALY_COUNTS }
  for (const row of anomalyRows) anomalyCounts[row.kind] = row.c

  const rejectionRows = db
    .prepare<[], { readonly field: string; readonly c: number }>(
      "SELECT field, count(*) AS c FROM anomalies WHERE kind = 'schema-mismatch' AND field IS NOT NULL GROUP BY field ORDER BY c DESC",
    )
    .all()

  const branchStats = computeBranchStats(db)

  // The verify check-8 fence (types.ts's doc comment on `lastScanRunId` has
  // the full argument). `WHERE finished_at IS NOT NULL` is not decorative:
  // an aborted scan (src/app/scan.ts PROPERTY 2) commits a
  // `scan_runs` row with `finished_at` still NULL, by design, to record
  // "started, did not finish" honestly. `ORDER BY id DESC` alone — i.e.
  // `MAX(id)` — would let that aborted row advance the fence anyway, since
  // ids increase regardless of whether the run finished, and a fence that
  // moves on an aborted run defeats the reason it exists.
  const lastFinishedRun = db
    .prepare<[], { readonly id: number; readonly finished_at: string }>(
      'SELECT id, finished_at FROM scan_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1',
    )
    .get()

  // The COMPLEMENT of the query above, and deliberately not derived from it —
  // see `CorpusStats.unfinishedScanRuns` (store/types.ts) for why a store can
  // have a healthy-looking `lastScanRunId` and still be partial. `ateam-2y8`.
  const unfinishedScanRuns =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(*) AS c FROM scan_runs WHERE finished_at IS NULL',
      )
      .get()?.c ?? 0

  return {
    filesSeen,
    filesParsed,
    filesParsedDepth1,
    sessions,
    projects,
    totalUserRecords,
    humanPrompts,
    humanPromptRateDepth1: depth1Total === 0 ? 0 : depth1Human / depth1Total,
    byModel: modelUsage,
    ratesVersion: RATES_VERSION,
    unknownTypeCounts,
    anomalyCounts,
    rejectionsByField: rejectionRows.map((row) => ({ field: row.field, count: row.c })),
    branchStats,
    lastScanRunId: lastFinishedRun?.id ?? null,
    lastScanFinishedAt: lastFinishedRun?.finished_at ?? null,
    unfinishedScanRuns,
  }
}

function computeBranchStats(db: Database.Database): BranchStats {
  // A session "has branches" when some record is NOT on the final path —
  // i.e. at least one abandoned prompt exists in it.
  const sessionsWithBranches =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(DISTINCT session_id) AS c FROM records WHERE on_final_path = 0',
      )
      .get()?.c ?? 0
  const abandonedPrompts =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(*) AS c FROM prompts WHERE on_final_path = 0',
      )
      .get()?.c ?? 0
  const finalPathPrompts =
    db
      .prepare<[], { readonly c: number }>(
        'SELECT count(*) AS c FROM prompts WHERE on_final_path = 1',
      )
      .get()?.c ?? 0

  return { sessionsWithBranches, abandonedPrompts, finalPathPrompts }
}

// --- LabelApi --------------------------------------------------------------

function createLabelApi(db: Database.Database): LabelApi {
  const insertLabelSet = db.prepare<[createdAt: string, seed: number, n: number, strategy: string]>(
    'INSERT INTO label_sets (created_at, seed, n, strategy) VALUES (?, ?, ?, ?)',
  )
  const insertLabelItem = db.prepare<
    [labelSetId: number, promptUuid: string, position: number, text: string, promptSha256: string]
  >(
    'INSERT INTO label_items (label_set_id, prompt_uuid, position, text, prompt_sha256) VALUES (?, ?, ?, ?, ?)',
  )
  const selectItems = db.prepare<
    [labelSetId: number],
    {
      readonly prompt_uuid: string
      readonly position: number
      readonly text: string
      readonly prompt_sha256: string
    }
  >(
    'SELECT prompt_uuid, position, text, prompt_sha256 FROM label_items WHERE label_set_id = ? ORDER BY position ASC',
  )

  const upsertLabelStmt = db.prepare<
    [
      labelSetId: number,
      promptUuid: string,
      labeler: string,
      isFeedback: number,
      tier: string | null,
      crossProject: number | null,
      dimension: string | null,
      polarity: string | null,
      promptSha256: string,
      labeledAt: string,
      notes: string | null,
    ]
  >(`
    INSERT INTO labels
      (label_set_id, prompt_uuid, labeler, is_feedback, tier, cross_project, dimension, polarity, prompt_sha256, labeled_at, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(label_set_id, prompt_uuid, labeler) DO UPDATE SET
      is_feedback = excluded.is_feedback,
      tier = excluded.tier,
      cross_project = excluded.cross_project,
      dimension = excluded.dimension,
      polarity = excluded.polarity,
      prompt_sha256 = excluded.prompt_sha256,
      labeled_at = excluded.labeled_at,
      notes = excluded.notes
  `)

  const selectLabelsAll = db.prepare<
    [labelSetId: number],
    {
      readonly prompt_uuid: string
      readonly labeler: string
      readonly is_feedback: number
      readonly tier: string | null
      readonly cross_project: number | null
      readonly dimension: string | null
      readonly polarity: string | null
      readonly prompt_sha256: string
      readonly labeled_at: string
      readonly notes: string | null
    }
  >(
    `SELECT prompt_uuid, labeler, is_feedback, tier, cross_project, dimension, polarity, prompt_sha256, labeled_at, notes
     FROM labels WHERE label_set_id = ?`,
  )
  const selectLabelsFor = db.prepare<
    [labelSetId: number, labeler: string],
    {
      readonly prompt_uuid: string
      readonly labeler: string
      readonly is_feedback: number
      readonly tier: string | null
      readonly cross_project: number | null
      readonly dimension: string | null
      readonly polarity: string | null
      readonly prompt_sha256: string
      readonly labeled_at: string
      readonly notes: string | null
    }
  >(
    `SELECT prompt_uuid, labeler, is_feedback, tier, cross_project, dimension, polarity, prompt_sha256, labeled_at, notes
     FROM labels WHERE label_set_id = ? AND labeler = ?`,
  )

  /**
   * `labeler TEXT NOT NULL` (0001_init.sql:213) carries no CHECK constraint —
   * unlike `tier`/`dimension`/`polarity` immediately below it in the schema,
   * which each do. So unlike those three columns, a raw read of `labeler`
   * cannot be trusted to already satisfy `Label['labeler']`; this guard is
   * what makes the cast in `rowToLabel` honest instead of asserted.
   *
   * Mirrors the `Labeler` union EXACTLY (`domain/labels.ts:30`:
   * `'human' | \`machine:${string}\``) — `'machine:'` with an empty
   * suffix passes, because the type itself permits the empty string. This
   * guard's job is to make the cast honest, not to invent stricter vocabulary
   * the type does not state.
   */
  function isLabeler(value: string): value is Label['labeler'] {
    return value === 'human' || value.startsWith('machine:')
  }

  function rowToLabel(row: {
    readonly prompt_uuid: string
    readonly labeler: string
    readonly is_feedback: number
    readonly tier: string | null
    readonly cross_project: number | null
    readonly dimension: string | null
    readonly polarity: string | null
    readonly prompt_sha256: string
    readonly labeled_at: string
    readonly notes: string | null
  }): Label {
    // 'invariant-violation', not 'store-corruption': errors.ts:19-32 scopes
    // 'store-corruption' to SQLite INTEGRITY failures (hash mismatch, FK
    // failure, pragma failure) — this is not that. A bad `labeler` string
    // means something upstream wrote a row the write path should never have
    // produced; that is a bug in our own code, which is exactly what
    // 'invariant-violation' is for.
    if (!isLabeler(row.labeler)) {
      throw new FatalError(
        'invariant-violation',
        `labels row for prompt ${row.prompt_uuid} has an invalid labeler: ${JSON.stringify(row.labeler)}`,
      )
    }
    return {
      promptUuid: asRecordUuid(row.prompt_uuid),
      labeler: row.labeler,
      labeledAt: row.labeled_at,
      promptSha256: row.prompt_sha256,
      isFeedback: row.is_feedback === 1,
      tier: row.tier as Label['tier'],
      crossProject: row.cross_project === null ? null : row.cross_project === 1,
      dimension: row.dimension as Label['dimension'],
      polarity: row.polarity as Label['polarity'],
      ...(row.notes !== null ? { notes: row.notes } : {}),
    }
  }

  return {
    createSample(spec: SampleSpec, items: readonly SampleItem[]): LabelSetId {
      // The database assigns the id; `spec.id` is read from nowhere here.
      // Three places could plausibly own this id (spec.id, this return value,
      // the column) and the contract test in store-contract.ts exists because
      // an implementation honouring spec.id passes every single-sample test
      // and collides on the second draw.
      const txn = db.transaction((): number => {
        const result = insertLabelSet.run(
          new Date().toISOString(),
          spec.seed,
          spec.n,
          spec.strategy,
        )
        const id = Number(result.lastInsertRowid)
        for (const item of items) {
          insertLabelItem.run(id, item.promptUuid, item.position, item.text, item.promptSha256)
        }
        return id
      })
      return asLabelSetId(txn())
    },

    sampleItems(labelSetId: LabelSetId): readonly SampleItem[] {
      return selectItems.all(labelSetId).map((row) => ({
        promptUuid: asRecordUuid(row.prompt_uuid),
        position: row.position,
        text: row.text,
        promptSha256: row.prompt_sha256,
      }))
    },

    upsertLabel(labelSetId: LabelSetId, label: Label): void {
      upsertLabelStmt.run(
        labelSetId,
        label.promptUuid,
        label.labeler,
        label.isFeedback ? 1 : 0,
        label.tier,
        label.crossProject === null ? null : label.crossProject ? 1 : 0,
        label.dimension,
        label.polarity,
        label.promptSha256,
        label.labeledAt,
        label.notes ?? null,
      )
    },

    labels(labelSetId: LabelSetId, labeler?: Labeler): readonly Label[] {
      const rows =
        labeler === undefined
          ? selectLabelsAll.all(labelSetId)
          : selectLabelsFor.all(labelSetId, labeler)
      return rows.map(rowToLabel)
    },
  }
}

// --- openStore ---------------------------------------------------------

export const openStore: OpenStore = (options: StoreOptions): Store => {
  const logger = options.logger ?? silentLogger
  const db = openDatabase(options, logger)

  let closed = false

  return {
    ingest: createIngestApi(db),
    query: createQueryApi(db),
    labels: createLabelApi(db),
    revisions: createRevisionStore(db),

    // A second close() is a NO-OP, not an error. The CLI owns the store's
    // lifetime through one try/finally: if the try body throws, close() runs
    // FROM the finally while that exception is in flight, and a throw here
    // would REPLACE it — turning a diagnosable io-failure into a misleading
    // store-corruption that points at the wrong thing entirely. `closed`
    // makes the second call cheap to detect without asking better-sqlite3,
    // whose own `.close()` already tolerates being called twice.
    close(): void {
      if (closed) return
      closed = true
      db.close()
    },
  }
}

// Re-exported for tests that want to hash a payload independently of append —
// not part of the public Store surface.
export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}
