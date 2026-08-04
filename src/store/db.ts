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
    loadSession(_runId: ScanRunId, bundle: SessionBundle): void {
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

        for (const record of bundle.records) {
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

    recordAnomalies(runId: ScanRunId, anomalies: readonly ScanAnomaly[]): void {
      // Batched: a scan can surface thousands of anomalies (corrupt lines,
      // unknown types) across 1.2GB, and un-batched inserts are the ~100x
      // penalty this store exists to avoid.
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

  return {
    corpusStats(): CorpusStats {
      return computeCorpusStats(db)
    },

    prompts(filter: PromptFilter): readonly Prompt[] {
      const clauses: string[] = []
      const params: (string | number)[] = []

      if (filter.humanOnly === true) clauses.push('p.is_human = 1')
      if (filter.finalPathOnly === true) clauses.push('p.on_final_path = 1')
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
      const rows = selectFilesByPath.all()
      const toDelete = rows.filter((row) => !presentPaths.has(row.path))

      const txn = db.transaction((ids: readonly number[]): void => {
        for (const id of ids) deleteFile.run(id)
      })
      txn(toDelete.map((row) => row.id))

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

/** Isolated for readability — `corpusStats` aggregates across most of the schema. */
function computeCorpusStats(db: Database.Database): CorpusStats {
  const filesSeen =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM files').get()?.c ?? 0
  const filesParsed =
    db.prepare<[], { readonly c: number }>('SELECT count(*) AS c FROM files WHERE parsed = 1').get()
      ?.c ?? 0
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
  const anomalyCounts = {} as Record<AnomalyKind, number>
  for (const row of anomalyRows) anomalyCounts[row.kind] = row.c

  const rejectionRows = db
    .prepare<[], { readonly field: string; readonly c: number }>(
      "SELECT field, count(*) AS c FROM anomalies WHERE kind = 'schema-mismatch' AND field IS NOT NULL GROUP BY field ORDER BY c DESC",
    )
    .all()

  const branchStats = computeBranchStats(db)

  return {
    filesSeen,
    filesParsed,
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
    return {
      promptUuid: asRecordUuid(row.prompt_uuid),
      labeler: row.labeler as Label['labeler'],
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

    labels(labelSetId: LabelSetId, labeler?: string): readonly Label[] {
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

    close(): void {
      if (closed) {
        throw new FatalError('store-corruption', 'close() called on an already-closed store')
      }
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
