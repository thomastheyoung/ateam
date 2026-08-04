import type {
  AnomalyKind,
  BaselineMetric,
  CorpusFile,
  FingerprintPayload,
  Label,
  LabelSetId,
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
  readonly humanOnly?: boolean
  readonly finalPathOnly?: boolean
  readonly projectDir?: string
  readonly since?: string
  readonly limit?: number
}

export interface IngestApi {
  beginRun(meta: { readonly readerVersion: string; readonly argsJson: string }): ScanRunId
  /** Idempotency: false when size and mtime are unchanged since the last scan. */
  shouldParse(file: CorpusFile): boolean
  recordInventory(runId: ScanRunId, file: CorpusFile): void
  /** One transaction per file: delete-then-reinsert, so a rescan cannot duplicate. */
  loadSession(runId: ScanRunId, bundle: SessionBundle): void
  recordAnomalies(runId: ScanRunId, anomalies: readonly ScanAnomaly[]): void
  finishRun(runId: ScanRunId, summary: ScanSummary): void
}

export interface QueryApi {
  corpusStats(): CorpusStats
  prompts(filter: PromptFilter): readonly Prompt[]
  /** Depth-1 rows in `prompts`, the denominator of the verify harness's band. */
  depth1UserRecordCount(): number
  /** Removes store rows for files no longer on disk, so `find` agreement holds. */
  pruneMissingFiles(presentPaths: ReadonlySet<string>): number
  saveBaselineMetrics(runId: ScanRunId, metrics: readonly BaselineMetric[]): void
  baselineMetrics(): readonly BaselineMetric[]
}

export interface LabelApi {
  createSample(spec: SampleSpec, items: readonly SampleItem[]): LabelSetId
  /** Reads the FROZEN sample: text and hash come from label_items, not prompts. */
  sampleItems(labelSetId: LabelSetId): readonly SampleItem[]
  upsertLabel(labelSetId: LabelSetId, label: Label): void
  labels(labelSetId: LabelSetId, labeler?: string): readonly Label[]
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
  close(): void
}
