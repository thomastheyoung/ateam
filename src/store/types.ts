import type {
  AnomalyKind,
  BaselineMetric,
  CorpusFile,
  FingerprintPayload,
  Label,
  Labeler,
  LabelSetId,
  Logger,
  Prompt,
  RevisionId,
  SampleItem,
  SampleSpec,
  ScanAnomaly,
  ScanRunId,
  ScanSummary,
  SessionBundle,
  TokenUsage,
} from '../domain/index.ts'

/**
 * The store's public surface.
 *
 * Methods are TASK-shaped, not row-shaped: `loadSession(bundle)` rather than
 * `insertRecord()` called N times. That is deliberate. A row-shaped API puts
 * the transaction boundary in the caller, which means five agents each decide
 * where to batch — and batching is the one performance decision that matters
 * here, at roughly 100x. Task-shaped keeps the boundary inside the module that
 * owns the SQL.
 *
 * The corollary rule: no module outside src/store/ contains a SQL string.
 */

export interface CorpusStats {
  readonly filesSeen: number
  readonly filesParsed: number
  readonly sessions: number
  readonly projects: number
  /**
   * Rows in `prompts`, i.e. every user-role record including machine-authored
   * ones — NOT `records WHERE type='user'`. The two differ if a user record
   * fails normalization, and the [2%, 8%] band is tight enough that the choice
   * matters, so it is pinned here rather than inferred.
   */
  readonly totalUserRecords: number
  readonly humanPrompts: number
  /** Human share of DEPTH-1 user records. The denominator is fixed regardless
   * of how the store was loaded: subagent transcripts are dense with
   * tool-result records and contain no human prompts, so an all-depths
   * denominator would fail a correct implementation under `--full`. */
  readonly humanPromptRateDepth1: number
  readonly byModel: readonly ModelUsage[]
  /** The rate table that produced every `billableEquivalent` below. */
  readonly ratesVersion: string
  readonly unknownTypeCounts: Readonly<Record<string, number>>
  readonly anomalyCounts: Readonly<Record<AnomalyKind, number>>
  /** Schema rejections ranked by field — the spec requires per-field ranking. */
  readonly rejectionsByField: readonly { readonly field: string; readonly count: number }[]
  readonly branchStats: BranchStats
  /**
   * The fence `corpus verify`'s check 8 (double-scan row identity) needs to
   * avoid passing vacuously. Without an identifier for WHICH scan produced a
   * given `corpus stats --json` dump, two dumps of an UNCHANGED database are
   * byte-identical, and a check that diffs them "passes" having proven
   * nothing — the exact "test that cannot fail" shape this project hit four
   * times in Phase 3.1 (`bd memories test-blind-spot`). `lastScanRunId`
   * changing between two dumps is the evidence that a scan actually ran
   * between them; if it does not change, check 8 has no business claiming it
   * verified anything.
   *
   * Both fields are `null`, never `0` or `''`, for a store that has never
   * completed a scan — `0` would be indistinguishable from a real (if
   * implausible) run id in a future comparison, and `null` is the honest
   * "this genuinely has not happened yet."
   *
   * `lastScanFinishedAt` is DIAGNOSTIC, never the fence. `finishRun` stamps
   * `new Date().toISOString()` — millisecond resolution — so two runs that
   * complete inside the same millisecond share a timestamp while their ids
   * still differ. That is unreachable on the real corpus (ADR-0002 measures
   * 5-7s per scan) but routine on the near-empty stores a test or a dry run
   * uses, which is precisely where a check written against the timestamp
   * would turn into the vacuous pass this fence exists to prevent. Compare
   * `lastScanRunId` when asserting that a scan happened; read this one only
   * to tell a human WHEN.
   *
   * Subtlety: this identifies the latest FINISHED run, not the latest
   * STARTED one. `scan.ts`'s abort path deliberately leaves
   * `scan_runs.finished_at` NULL — "started, did not finish" is a correct,
   * readable record, not a bug (see `src/app/scan.ts`, PROPERTY 2). If this
   * fence tracked `MAX(id)` instead, an aborted scan sitting between two
   * `corpus stats` snapshots would still advance it, and check 8 would then
   * grade a database whose second scan never completed — reintroducing the
   * vacuous pass from a different direction, just with an id that happens to
   * change instead of one that doesn't.
   */
  readonly lastScanRunId: number | null
  readonly lastScanFinishedAt: string | null
  /**
   * `count(*) FROM scan_runs WHERE finished_at IS NULL` — how many scans
   * started and never finished. Nonzero means THIS STORE IS PARTIAL: some
   * scan wrote rows into it and died before `finishRun`, so every count in
   * this object describes a truncated corpus (`ateam-2y8`).
   *
   * WHY THIS IS NOT DERIVABLE FROM THE TWO FIELDS ABOVE, which is the whole
   * reason it exists. `lastScanRunId === null` catches only the case where
   * NO scan has ever finished. The dangerous case is a store with an OLD
   * FINISHED run and a NEWER CRASHED one: `loadSession` commits per bundle,
   * not per run, so run 2 overwrites rows and dies, while `lastScanRunId`
   * still reports run 1's id and `lastScanFinishedAt` still reports run 1's
   * timestamp. Both fence fields read perfectly healthy over contents that
   * are half of run 2. A partial-store guard written against `lastScanRunId`
   * would pass exactly there — on the store whose rows are most misleading,
   * because it is the one that looks scanned.
   *
   * So this counts UNFINISHED RUNS rather than reading the latest finished
   * one. The two questions are genuinely different: the fence above asks
   * "did a scan ever complete", this asks "did one fail to", and a store can
   * answer yes to both.
   *
   * A COUNT, not a boolean, so the diagnosis can say "3 scan runs started and
   * never finished" — an operator who crashed three times in a row is
   * looking at a reproducible failure, not a one-off, and that is worth the
   * one extra integer. Callers should branch on `> 0`, never on a specific
   * value.
   *
   * NOT SELF-HEALING, and callers must not assume otherwise: nothing clears
   * these rows. A store that crashed once and was then scanned successfully
   * still carries the old NULL row forever, so this stays nonzero and the
   * degraded banner keeps firing. That is deliberate for M0 — the rows are
   * evidence, and silently reclassifying "was partial, then rescanned" as
   * clean would require deciding that a later run fully overwrote an earlier
   * one's damage, which nothing here can actually establish (a crashed
   * `--full` run leaves rows a later default-depth run never revisits). The
   * honest remedy is a fresh store; a "resolve" path is filed rather than
   * guessed at.
   */
  readonly unfinishedScanRuns: number
  /**
   * `count(*) FROM files WHERE parsed = 1 AND depth = 1` — the depth-1 slice
   * of `filesParsed` above, LIFETIME like it, not scoped to the latest run.
   *
   * Exists so a caller can answer "has anything below depth 1 EVER been
   * parsed into this store", the question `filesParsed` alone cannot answer.
   * `filesParsed` never resets (see `markFileParsed`, db.ts) and is a union
   * over every scan a store has ever seen, so after even one `--full` scan —
   * which spec:266 MANDATES for M0's first report — it stays pinned above
   * the current depth-1 file count forever, on every scan after, including
   * default-depth ones. A check that infers "was this store `--full`-loaded"
   * from `filesParsed` alone (verify's check 7, `ateam-cim.36`) therefore
   * abstains permanently past that point, on a store a later check might
   * need to reason about correctly. Two LIFETIME counts subtract cleanly:
   * `parsedNested = filesParsed - filesParsedDepth1` answers the real
   * question regardless of how many scans, in which modes, produced the
   * union — computed by the caller, not stored here, since it is derived
   * and this interface does not carry derived fields.
   *
   * PRECONDITION THIS RELIES ON: `depth` is a pure function of `path` for a
   * FIXED root (`pathDepth`, `src/corpus/walk.ts`), and `files.path` is
   * UNIQUE (`0001_init.sql`), so a given row's `depth` cannot change while
   * `--source` stays the same between scans. It CAN change if `--source`
   * points at a different root into the SAME store — `ateam-cim.27`'s
   * scenario — because the same relative path can sit at a different depth
   * under a different root. This field is therefore sound for "has this
   * store ever seen a nested file", NOT "regardless of run history": a
   * store scanned under two different `--source` roots can have rows whose
   * recorded `depth` reflects a root that is no longer the one in use.
   *
   * No migration: `files.depth INTEGER NOT NULL` has existed since
   * `0001_init.sql`. This is a new query over an existing column, not DDL.
   */
  readonly filesParsedDepth1: number
}

export interface ModelUsage {
  readonly model: string
  readonly turns: number
  readonly usage: TokenUsage
  readonly billableEquivalent: number
}

/**
 * Reported because a degenerate tree walk is otherwise invisible. If
 * `abandonedPrompts` is zero across 1.2GB, the walk is treating files as flat
 * lists — rewinds demonstrably exist in three weeks of heavy use, so a zero is
 * a bug signal rather than a clean result.
 */
export interface BranchStats {
  readonly sessionsWithBranches: number
  readonly abandonedPrompts: number
  readonly finalPathPrompts: number
}

export interface PromptFilter {
  /**
   * `'only'` restricts to `is_human = 1`, `'excluded'` to `is_human = 0`,
   * and omitting the field draws both. A RENAME of the earlier `humanOnly?:
   * boolean`, not a widening — `humanOnly?: boolean` read with `=== true`
   * (`db.ts`) was a latent trap: `{humanOnly: false}` type-checked, read as
   * "non-human only" at every call site, and silently returned every row,
   * because the clause it should have added was never written for the
   * `false` case. A second independent optional boolean (`nonHumanOnly?:
   * boolean`) would not fix that — it would admit `{humanOnly: true,
   * nonHumanOnly: true}`, which reads as `is_human = 1 AND is_human = 0` and
   * silently returns nothing. One string field cannot self-contradict, and
   * its members make every call site self-documenting rather than requiring
   * a reader to know that `false` here does NOT mean "non-human".
   *
   * `finalPathOnly`/`depth1Only` below stay boolean, deliberately: nothing in
   * this codebase needs "on an abandoned branch only" or "below depth 1
   * only", so there is no second state for either to confuse with absence.
   * Do not "fix" that inconsistency by widening them to match — it would add
   * two dead states with no caller and no test that could ever exercise them.
   */
  readonly human?: 'only' | 'excluded'
  readonly finalPathOnly?: boolean
  /**
   * Restrict to depth-1 records only.
   *
   * Spec:264 ("Resolution"): "Prompt extraction never reads below depth 1."
   * `is_depth1` is denormalized from `files.depth` at db.ts:461, and this
   * field is the only way `PromptFilter` can express that restriction —
   * before it existed, a caller that wanted "human, final-path, depth-1"
   * prompts had no way to say the third clause, because nothing on this
   * interface carried depth at all. `verify-independent.ts`'s own depth check
   * runs against raw records for the same reason a checker built to catch
   * production bugs cannot lean on production's query layer; this field is
   * what lets an ordinary `QueryApi.prompts()` caller — `label sample`, for
   * one — ask the same question without duplicating that predicate by hand.
   */
  readonly depth1Only?: boolean
  readonly projectDir?: string
  readonly since?: string
  readonly limit?: number
}

export interface IngestApi {
  beginRun(meta: { readonly readerVersion: string; readonly argsJson: string }): ScanRunId
  /** Idempotency: false when size and mtime are unchanged since the last scan. */
  shouldParse(file: CorpusFile): boolean
  recordInventory(runId: ScanRunId, file: CorpusFile): void
  /**
   * One transaction per file: delete-then-reinsert, so a rescan cannot
   * duplicate. Also persists `bundle.anomalies` in that same transaction —
   * there is no separate call needed for anomalies belonging to this bundle.
   */
  loadSession(runId: ScanRunId, bundle: SessionBundle): void
  /**
   * For anomalies with no owning `SessionBundle` — walk-level failures such
   * as a file that could not be opened at all. Anomalies that belong to a
   * bundle are recorded by `loadSession`, not here.
   */
  recordAnomalies(runId: ScanRunId, anomalies: readonly ScanAnomaly[]): void
  finishRun(runId: ScanRunId, summary: ScanSummary): void
}

export interface QueryApi {
  corpusStats(): CorpusStats
  /**
   * Ordered by `(session_id, uuid)` ascending. The ordering is part of the
   * contract, not an artifact of the query plan.
   *
   * Criterion 3 requires `label sample --seed 42` to be byte-identical across
   * runs and machines, and a seeded shuffle is only reproducible if its input
   * order is. SQLite returns rows in whatever order the chosen index yields,
   * which for a `human: 'only'` filter tracks rowid allocation — that is, the
   * order the filesystem walk happened to produce. Reproducible on a fresh
   * database, and quietly not reproducible once the corpus grows and the
   * planner picks differently.
   *
   * `label/sample.ts` sorts again before shuffling anyway. The redundancy is
   * deliberate: it costs O(n log n) on ~1k rows and removes the entire class
   * of bug where a future query-plan change silently breaks a byte-identity
   * guarantee that no test on this method would notice.
   */
  prompts(filter: PromptFilter): readonly Prompt[]
  /**
   * Depth-1 rows in `prompts`.
   *
   * This was added as "the denominator of the verify harness's band", and
   * that description is now wrong in a way worth correcting rather than
   * deleting: `corpus verify` CANNOT call this. Spec correction 14 (:487)
   * requires verify's second computation to share no code with the path it
   * checks, and reaching this method means importing `openStore` and the
   * whole query layer — precisely what that correction forbids. Verify
   * counts its own depth-1 denominator instead (`app/verify-independent.ts`),
   * which is the point: a denominator computed by the code under test cannot
   * falsify that code.
   *
   * The number itself still reaches verify — as `humanPromptRateDepth1` on
   * `CorpusStats`, computed from the same `is_depth1` predicate inline — so
   * nothing is missing from the pipe. What is orphaned is this ENTRY POINT,
   * which has no production caller today. Kept because it is the honest way
   * for an in-process consumer (a future `label sample` stratifier, say) to
   * ask the question without duplicating the predicate, and because deleting
   * it would push the next such caller into writing SQL outside `src/store/`,
   * against this file's own top-of-module rule.
   */
  depth1UserRecordCount(): number
  /** Removes store rows for files no longer on disk, so `find` agreement holds. */
  pruneMissingFiles(presentPaths: ReadonlySet<string>): number
  saveBaselineMetrics(runId: ScanRunId, metrics: readonly BaselineMetric[]): void
  baselineMetrics(): readonly BaselineMetric[]
}

export interface LabelApi {
  /**
   * Freezes a drawn sample and returns the id the STORE assigned.
   *
   * `spec.id` is ignored. It exists on `SampleSpec` so a spec read back from
   * disk can round-trip, not so a caller can choose an id — `label_sets.id` is
   * an INTEGER PRIMARY KEY and the database is the only thing positioned to
   * guarantee uniqueness. Three sources could plausibly own this (the optional
   * field, this return value, the column), which is exactly why it is written
   * down: two implementations picking differently fails on the SECOND `label
   * sample` invocation, not the first.
   */
  createSample(spec: SampleSpec, items: readonly SampleItem[]): LabelSetId
  /**
   * Reads the FROZEN sample: text and hash come from label_items, not prompts.
   *
   * Ordered by `position` ascending. A resumed labeling session must present
   * prompts in the same sequence it started with, so position is part of the
   * reproducibility guarantee rather than a display detail.
   */
  sampleItems(labelSetId: LabelSetId): readonly SampleItem[]
  /**
   * Inserts or replaces, keyed on `(labelSetId, promptUuid, labeler)`.
   *
   * Calling twice for the same key leaves exactly one row carrying the second
   * call's values. This is what makes the TUI resumable and what lets human
   * and machine labels coexist for one prompt: they differ in `labeler`, so
   * they are different rows and a machine pass can never overwrite ground
   * truth.
   */
  upsertLabel(labelSetId: LabelSetId, label: Label): void
  /**
   * All labelers when `labeler` is omitted; otherwise that labeler's rows only.
   *
   * Typed `Labeler`, not `string` — `db.ts`'s `rowToLabel` asserts a raw
   * column value against this exact union on the READ side (`isLabeler`), and
   * a bare `string` here would let a typo'd or trimmed-wrong caller ask for
   * `'machine:foo '` and silently get back `[]` instead of a type error.
   */
  labels(labelSetId: LabelSetId, labeler?: Labeler): readonly Label[]
}

/**
 * Append-only revision storage.
 *
 * `payloadBytes` is returned verbatim from the BLOB, never re-serialized, and
 * its hash is verified on every read. That is what makes "every prior revision
 * reads back byte-identical" survive a serializer change or key-order drift.
 */
export interface StoredRevision {
  readonly id: RevisionId
  readonly createdAt: string
  readonly asOf: string
  readonly supersedes: RevisionId | null
  readonly extractorVersion: string
  readonly payloadBytes: Buffer
  readonly payload: FingerprintPayload
}

export interface RevisionSummary {
  readonly id: RevisionId
  readonly createdAt: string
  readonly asOf: string
  readonly extractorVersion: string
}

export interface RevisionStore {
  /**
   * Appends a revision. `supersedes` is computed INTERNALLY from the current
   * head and is deliberately not a parameter — a caller passing it would be
   * reading the head outside the write transaction, which is how a fork
   * appears. The whole operation runs in one IMMEDIATE transaction, and the
   * partial unique index on roots makes a concurrent double-append a
   * constraint violation rather than a silent second root.
   */
  append(payload: FingerprintPayload): RevisionId
  get(id: RevisionId): StoredRevision
  /**
   * The single revision nothing supersedes, or null when none exist.
   *
   * Well-defined because the schema permits exactly one root: `UNIQUE` alone
   * would not, since SQL allows unlimited NULLs in a unique column.
   */
  head(): StoredRevision | null
  list(): readonly RevisionSummary[]
  count(): number
}

export interface Store {
  readonly ingest: IngestApi
  readonly query: QueryApi
  readonly labels: LabelApi
  readonly revisions: RevisionStore
  /** Idempotent: a second call is a no-op, so a `finally` block can call it unconditionally. */
  close(): void
}

/**
 * How a store is opened. `path` accepts `':memory:'`, which is what makes a
 * contract test cheap enough to run against every implementation.
 */
export interface StoreOptions {
  readonly path: string
  readonly logger?: Logger
  /** Opens without applying migrations. For inspection tools, not the pipeline. */
  readonly readonly?: boolean
}

/**
 * The factory's shape, declared here and implemented in `db.ts`.
 *
 * A type alias rather than a function declaration, deliberately: this file is
 * the shared contract surface, and a value exported from it would mean the
 * store agent editing a file every other agent imports. The alias lets
 * `db.ts` own the implementation while this file stays type-only.
 *
 * Note what is absent — the `better-sqlite3` `Database` never appears in any
 * signature here. Leaking it would let callers reach around `Store` and issue
 * their own SQL, breaking the rule stated at the top of this file that no
 * module outside `src/store/` contains a SQL string.
 *
 * Opening applies pragmas (WAL, synchronous=NORMAL, foreign_keys=ON) and then
 * any pending migrations, synchronously. A migration failure is
 * `FatalError('migration-failure')` — our data, so violations are fatal.
 */
export type OpenStore = (options: StoreOptions) => Store
