import type { ProjectDir, RecordUuid, SessionId } from './ids.ts'
import type { TokenUsage } from './tokens.ts'

/**
 * The normalized corpus vocabulary — what flows from `corpus/` to everything
 * downstream.
 *
 * Raw JSONL shapes are NOT here. Those are Zod schemas private to
 * `corpus/schema.ts`, because they change whenever Claude Code changes and no
 * other module should be coupled to them. What crosses the boundary is
 * normalized, and carries its verdicts already computed.
 */

/**
 * How a user record entered the transcript.
 *
 * The three human values are the entire basis of the human-prompt filter.
 * `unknown` covers both an absent field and a value not seen before — the
 * latter must not be an error, since Claude Code adds these between versions.
 */
export type PromptSource = 'typed' | 'queued' | 'suggestion_accepted' | 'sdk' | 'system' | 'unknown'

export const HUMAN_PROMPT_SOURCES: ReadonlySet<PromptSource> = new Set<PromptSource>([
  'typed',
  'queued',
  'suggestion_accepted',
])

/**
 * A user-role record, normalized.
 *
 * `isHuman` and `onFinalPath` are computed once, inside `corpus/`, and carried.
 * No downstream module re-derives them. That is the single most important
 * property of this type: the 27x human-prompt overcount and the abandoned-
 * branch double-count can each only be made in one place.
 */
export interface Prompt {
  readonly uuid: RecordUuid
  readonly sessionId: SessionId
  readonly projectDir: ProjectDir
  /** Extracted text. For array content, text blocks joined by newline. */
  readonly text: string
  readonly source: PromptSource
  readonly originKind: string | null
  /** Did a person type this? See `humanPromptText` in the spec. */
  readonly isHuman: boolean
  /** Is this on the path to the session's final leaf, or an abandoned branch? */
  readonly onFinalPath: boolean
  readonly isSidechain: boolean
  readonly timestamp: string
  readonly gitBranch: string | null
  readonly cwd: string | null
}

/** An assistant record, normalized. Carries the four token counts. */
export interface Turn {
  readonly uuid: RecordUuid
  readonly sessionId: SessionId
  readonly model: string
  readonly usage: TokenUsage
  readonly timestamp: string
}

/**
 * A node in the conversation tree. Bodies are not retained here — prompt text
 * lives in `Prompt`, token counts in `Turn`, and everything else is discarded.
 * Persisting 1.2GB of tool-result bodies would double disk and scan time for
 * no M0 consumer.
 */
export interface RecordSkeleton {
  readonly uuid: RecordUuid
  readonly parentUuid: RecordUuid | null
  readonly type: string
  readonly timestamp: string | null
  readonly isSidechain: boolean
  readonly onFinalPath: boolean
}

/**
 * Depth below `~/.claude/projects/`, which is meaningful rather than
 * incidental: depth 1 is a top-level session where a human types, and depths
 * 3 and 5 are subagent transcripts with no human in the loop.
 *
 * A plain `number`, not the union `1 | 3 | 5`. Those are the only depths
 * observed today, but the union would make a deeper nesting an unrepresentable
 * state in a module whose whole philosophy is that corpus surprises are values
 * — and the corpus grew seven record types in the days between this being
 * specified and implemented. An unexpected depth is reported, never fatal.
 */
export type CorpusDepth = number

/** The depths seen today. Anything else is reported, not rejected. */
export const KNOWN_DEPTHS: readonly number[] = [1, 3, 5]

export interface CorpusFile {
  readonly path: string
  readonly projectDir: ProjectDir
  readonly depth: CorpusDepth
  readonly kind: 'session' | 'subagent'
  /** For subagent transcripts, the owning session — derived from the path. */
  readonly parentSessionId: SessionId | null
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/**
 * Something surprising in the corpus. These are VALUES, not exceptions.
 *
 * Corpus data is untrusted and changes between Claude Code versions, so
 * `scanCorpus` has a throws-nothing contract for data problems: a caller
 * cannot "handle" a corpus exception because none exists to catch, and must
 * instead consume anomalies from the stream. That is what makes `corpus stats`
 * able to report them, and what keeps one corrupt line in 1.2GB from halting
 * a scan.
 *
 * CARDINALITY IS PART OF THE CONTRACT, because `anomalies` is a real table and
 * the kinds differ in how often they can fire:
 *
 *  - `unknown-record-type` — once per (file, type), NEVER per record. The
 *    corpus holds ~1,653 records of types added between Claude Code versions,
 *    and one row each would swamp a table whose purpose is RANKING rejection
 *    reasons. Per-(file, type) keeps the file attribution that answers "which
 *    file introduced this?", which `unknownTypeCounts` cannot — it has no file
 *    dimension. A known-but-uuid-less type emits nothing at all: those are
 *    documented ordinary content (ADR-0003), and a kind that also fires for
 *    `queue-operation` means nothing.
 *  - `cycle` — once per CYCLE, not once per record in it. A cycle is a
 *    property of a set, and "once per participating record" would make the
 *    count depend on which node the detector happened to enter from: for
 *    A->B->C->A, three anomalies for one defect, or one, depending on whether
 *    "offending" means every member or only the edge that closed the loop.
 *    An anomaly count that varies with traversal order is not reproducible,
 *    and criterion 3 requires scanning twice to agree. One anomaly, keyed on
 *    the lowest-sorting member uuid so the choice is data-determined rather
 *    than order-determined, with the remaining members listed in `detail`.
 *  - `orphan-record` — once per record. Genuinely per-record: each names a
 *    distinct dangling `parentUuid` that a reader has to go and look at.
 *  - `duplicate-uuid` — once per duplicate occurrence AFTER the first. The
 *    first sighting is the record that gets kept, so it is not the offender;
 *    a uuid appearing three times yields two anomalies, not three.
 *  - `missing-leaf`, `multiple-session-ids` — once per file. Both are
 *    properties of the session, not of a record.
 *  - `cross-file-uuid` — once per LOSING record, i.e. once per uuid this file
 *    yields to another file. Deliberately NOT `duplicate-uuid`: that kind is
 *    per-file and its "the first sighting is kept, so it is not the offender"
 *    rule has no meaning across files, where "first" is whichever of the two
 *    the walker happened to reach with concurrency 8. See `SessionBundle` and
 *    `store/db.ts`'s `claimUuid` for the data-determined tie-break that
 *    replaces it, and why this one can only be detected in the store.
 *
 * `cross-file-uuid` is the ONLY kind emitted by the store rather than by
 * `normalize.ts`. That is forced, not stylistic: `scanCorpus` parses one file
 * per task with no cross-file join (ADR-0003's closing measurement is what
 * licenses that), so the walker structurally cannot see a uuid that lives in
 * a file it is not currently holding. The store is the first place both
 * copies exist.
 *
 * Note the deliberate asymmetry with `unknownTypeCounts`, which merges
 * unrecognised and known-but-uuid-less types into one map. The tally answers
 * "what is in this corpus"; the anomaly answers "what is new". Merging the
 * second into the first would lose the distinction that makes it actionable.
 */
export type AnomalyKind =
  | 'corrupt-line'
  | 'unknown-record-type'
  | 'schema-mismatch'
  | 'missing-leaf'
  | 'orphan-record'
  | 'cycle'
  | 'duplicate-uuid'
  | 'unexpected-depth'
  | 'multiple-session-ids'
  | 'cross-file-uuid'

export interface ScanAnomaly {
  readonly kind: AnomalyKind
  readonly file: string
  readonly line: number | null
  /**
   * Which field was rejected, for `schema-mismatch`. A structured field rather
   * than prose inside `detail`, because `corpus stats` must rank rejection
   * reasons per field — and ranking by parsing free text would mean two agents
   * inventing a shared string format.
   */
  readonly field: string | null
  readonly detail: string
}

/**
 * Everything parsed from one transcript file — the corpus/store seam.
 *
 * `prompts` contains ALL user records including machine-authored ones, each
 * flagged. Filtering happens by reading `isHuman`, never by omission, so that
 * `corpus stats` can report the ratio and `corpus verify` can check it.
 */
export interface SessionBundle {
  readonly file: CorpusFile
  readonly sessionId: SessionId
  readonly claudeCodeVersion: string | null
  /** From the last `last-prompt` record in file order. Null when absent. */
  readonly leafUuid: RecordUuid | null
  readonly records: readonly RecordSkeleton[]
  readonly prompts: readonly Prompt[]
  readonly turns: readonly Turn[]
  /** Per-type counts for records with no `uuid`, plus unrecognised types. */
  readonly unknownTypeCounts: Readonly<Record<string, number>>
  readonly anomalies: readonly ScanAnomaly[]
}

export interface ScanSummary {
  readonly filesSeen: number
  readonly filesParsed: number
  readonly filesSkipped: number
  /** Per-depth breakdown, so a wrong-glob-depth bug points at the depth. */
  readonly filesByDepth: Readonly<Record<number, number>>
  readonly sessions: number
  readonly projects: number
  readonly humanPrompts: number
  readonly totalUserRecords: number
  readonly unknownTypeCounts: Readonly<Record<string, number>>
  readonly anomalyCounts: Readonly<Record<AnomalyKind, number>>
  readonly elapsedMs: number
}

/**
 * The scan event stream.
 *
 * `inventory` is emitted for EVERY file at EVERY depth, always — even without
 * `--full`. Success criterion 1 compares `corpus stats` to an independent
 * `find` count, which sees all ~2,500 files, so discovery always walks the
 * whole tree and only *parsing* is depth-gated.
 */
export type ScanEvent =
  | { readonly kind: 'inventory'; readonly file: CorpusFile }
  | { readonly kind: 'session'; readonly bundle: SessionBundle }
  | { readonly kind: 'done'; readonly summary: ScanSummary }

export interface ScanOptions {
  /** Defaults to `~/.claude/projects`. */
  readonly root: string
  readonly since?: string
  /** Parse subagent transcripts at depths 3 and 5, not just inventory them. */
  readonly parseSubagents: boolean
  /** Bounded file concurrency. 8 measured as the point of diminishing returns. */
  readonly concurrency: number
  /**
   * Parse only files in this pinned set — absolute paths. Undefined means
   * "every file the walk finds", which is the normal scan.
   *
   * WHY A SET OF PATHS AND NOT AN MTIME CUTOFF. Criterion 3b asks that "corpus
   * scan run twice produces identical row counts", which is a determinism
   * property of the scanner over a FIXED INPUT. On a machine in use, the
   * corpus is not fixed: `~/.claude/projects` is written to whenever Claude
   * Code runs anywhere, so two scans minutes apart read different inputs and
   * their disagreement says nothing about the scanner. Pinning the input is
   * what makes the property testable; demanding the machine go quiet is a
   * precondition nobody can satisfy.
   *
   * An `--until` mtime cutoff was rejected for this: it drops a live file
   * ENTIRELY, including the months of history written before the cutoff. The
   * most-used projects are the likeliest to be live, so the corpus would be
   * biased away from exactly the projects that matter most — the same shape of
   * bias that voided label set 1 (`ateam-bk8`).
   *
   * INVENTORY IS UNAFFECTED. Every file the walk finds is still inventoried
   * and counted in `filesSeen`, because criterion 1 compares that against an
   * independent `find` which sees everything. This gates PARSING only.
   *
   * MAPS PATH TO A BYTE LENGTH, not merely a set of paths, and the length is
   * the half that makes this actually work. Pinning paths alone fixes "a new
   * file appeared" but not "a pinned file GREW": session transcripts are
   * append-only, so a live session's file is read at two different lengths by
   * two scans and every count derived from it disagrees. Measured on the real
   * corpus — path-only pinning cut the drifting fields from five to one, and
   * the one that remained was a file being appended to during the run.
   * Capping the read at the pinned length makes both scans read identical
   * bytes.
   */
  readonly manifest?: ReadonlyMap<string, number>
}

export const DEFAULT_CONCURRENCY = 8
