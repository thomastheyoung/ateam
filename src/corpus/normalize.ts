import {
  asRecordUuid,
  asSessionId,
  type AnomalyKind,
  type CorpusFile,
  type ProjectDir,
  type Prompt,
  type PromptSource,
  type RecordSkeleton,
  type RecordUuid,
  type ScanAnomaly,
  type ScanEvent,
  type ScanOptions,
  type ScanSummary,
  type SessionBundle,
  type SessionId,
  type TokenUsage,
  type Turn,
} from '../domain/index.ts'
import { FatalError, invariant } from '../domain/errors.ts'
import { extractText, humanPromptText, toPromptSource } from './text.ts'
import { splitLines, type Line } from './lines.ts'
import {
  parseCorpusLine,
  type ParsedLine,
  type ParsedRecord,
  type UserRecord,
  type AssistantRecord,
} from './schema.ts'
import { reconstructTree, type TreeNode } from './tree.ts'
import { listDir, readFileBytes } from './fs.ts'
import { walkCorpus } from './walk.ts'

/**
 * `normalizeLine` + `normalizeFile`: the corpus/store seam.
 *
 * `normalizeFile` is pure given `bytes` — no filesystem, no clock except
 * where explicitly noted (there is none: every timestamp comes from the
 * record itself) — which is what makes it goldenable: same bytes in, same
 * `SessionBundle` out, forever. `tests/integration/fixtures.test.ts` already
 * pins `parseCorpusLine`'s per-line output; the goldens this module owes
 * (ateam-ktc.5) pin the bundle assembled from it.
 *
 * Zone 1 throughout (`domain/errors.ts`): corpus data is untrusted, so this
 * module throws nothing for data problems. A corrupt line, a schema
 * mismatch, a duplicate uuid — every one becomes a `ScanAnomaly` value, never
 * an exception. The only throws reachable from here are `invariant()` calls
 * inside `tree.ts`, which fire on OUR bug (a broken internal invariant of the
 * tree walk), not on corpus content — see `tree.ts` for why those stay in
 * Zone 2.
 *
 * DETERMINISM, restated at the point every array is actually built: every
 * array in a `SessionBundle` — `records`, `prompts`, `turns`, `anomalies` —
 * is in FILE ORDER, ascending, and nothing here ever sorts by timestamp.
 * `store/db.ts`'s `loadSession` reads `records[0].timestamp` as `started_at`
 * and `records.at(-1).timestamp` as `ended_at` with no sort of its own, so a
 * timestamp-sorted `records` array would silently swap which record each of
 * those means. Criterion 3 (scan-twice-identical row counts) and the
 * upcoming goldens (ateam-ktc.5) both compare arrays element by element,
 * which only holds if construction order is a pure function of file order —
 * it is, because every array below is built by one linear pass over
 * `splitLines(bytes)` with no interior sort. `leafUuid` selection is the
 * sharpest illustration of why: it is explicitly "last `last-prompt` BY FILE
 * POSITION", not by timestamp, because `last-prompt` records carry no
 * timestamp at all (see `LastPromptRecord` in `schema.ts`) — there would be
 * nothing to sort by even if sorting were otherwise safe.
 */

// ---------------------------------------------------------------------------
// normalizeLine
// ---------------------------------------------------------------------------

/**
 * The outcome of normalizing one already-split `Line`: the parse result, the
 * line's own metadata, and (for a `json-error`) the caught message.
 *
 * Kept internal rather than exported. `normalizeLine` only decodes JSON and
 * delegates to `parseCorpusLine` — the interesting decision it makes is
 * entirely "did `JSON.parse` throw, and what do we call that" — and its
 * result is consumed exactly once, synchronously, by `normalizeFile`'s main
 * loop. There is no second caller and no independently-testable behavior
 * that `tests/integration/fixtures.test.ts`'s `parseLine` (the reference
 * implementation this mirrors) does not already cover at the `parseCorpusLine`
 * layer. Exporting it would invite a second entry point into line dispatch
 * with no consumer to justify the surface.
 */
interface NormalizedLine {
  readonly line: Line
  readonly parsed: ParsedLine
}

/**
 * Decodes one JSONL line and classifies it.
 *
 * This function OWNS the `JSON.parse` try/catch. `parseCorpusLine` takes
 * `unknown`, not a string, specifically so that a `JSON.parse` throw and a
 * Zod schema rejection cannot be collapsed into the same catch block — see
 * `schema.ts`'s doc comment on `parseCorpusLine`. Splitting the two here is
 * what keeps `corrupt-line` (bytes were not JSON at all) and
 * `schema-mismatch` (valid JSON, wrong shape) distinguishable all the way
 * through to `corpus stats`.
 */
function normalizeLine(line: Line): NormalizedLine {
  let value: unknown
  try {
    value = JSON.parse(line.text)
  } catch (error) {
    return {
      line,
      parsed: {
        outcome: 'json-error',
        detail: error instanceof Error ? error.message : String(error),
      },
    }
  }
  return { line, parsed: parseCorpusLine(value) }
}

// ---------------------------------------------------------------------------
// normalizeFile
// ---------------------------------------------------------------------------

/** Accumulator for the fields `normalizeFile` builds in its single pass. */
interface Accumulator {
  /** The one `CorpusFile` property every `Prompt` needs but no record carries. */
  readonly projectDir: ProjectDir
  readonly records: RecordSkeleton[]
  readonly prompts: Prompt[]
  readonly turns: Turn[]
  readonly nodes: TreeNode[]
  /**
   * `promptLines[i]` / `turnLines[i]` is the file line that produced
   * `prompts[i]` / `turns[i]`. Index-aligned by construction — `caseUser` and
   * `caseAssistant` push to the pair together, never one without the other.
   *
   * This exists because uuid is NOT a safe join key for dedup here, unlike
   * for `records`/`nodes`. Every occurrence of a duplicated uuid still
   * produces its OWN `Prompt` (store invariant 2: a Prompt is emitted for
   * every parsing user record, including the two later copies `tree.ts` goes
   * on to drop from the tree) — so two or three `Prompt` objects can share one
   * uuid before dedup runs. Filtering `prompts` by "is this uuid in the
   * surviving set" would keep ALL of them, since the surviving copy's uuid is
   * exactly the duplicated one. Line number is the only field that tells the
   * dropped copies apart from the kept one.
   */
  readonly promptLines: number[]
  readonly turnLines: number[]
  readonly unknownTypeCounts: Record<string, number>
  readonly anomalies: ScanAnomaly[]
  /** (file, type) pairs already reported, so unknown-record-type fires once each. */
  readonly reportedUnknownTypes: Set<string>
  sessionId: SessionId | null
  sawMultipleSessionIds: boolean
  claudeCodeVersion: string | null
  leafHint: RecordUuid | null
}

function newAccumulator(projectDir: ProjectDir): Accumulator {
  return {
    projectDir,
    records: [],
    prompts: [],
    turns: [],
    nodes: [],
    promptLines: [],
    turnLines: [],
    unknownTypeCounts: {},
    anomalies: [],
    reportedUnknownTypes: new Set(),
    sessionId: null,
    sawMultipleSessionIds: false,
    claudeCodeVersion: null,
    leafHint: null,
  }
}

function tallyUnknownType(acc: Accumulator, recordType: string): void {
  acc.unknownTypeCounts[recordType] = (acc.unknownTypeCounts[recordType] ?? 0) + 1
}

/**
 * Records the Claude Code version on first sight, keep-first. Measured
 * constant within a file (0 of 400 files carried two values), so a later
 * disagreement is not something to reconcile — the first value is the file's.
 */
function noteVersion(acc: Accumulator, version: string | undefined): void {
  if (version === undefined) return
  acc.claudeCodeVersion ??= version
}

/**
 * Records the file's `sessionId` on first sight and flags any later
 * disagreement, WITHOUT emitting an anomaly here — `multiple-session-ids`
 * fires at most once per file (ADR-0003 addendum), so emission is deferred
 * to a single check after the main loop rather than repeated per offending
 * record. ADR-0004's file-vs-filename-stem precedent is "keep the first",
 * which this mirrors: `acc.sessionId` is never overwritten once set.
 */
function noteSessionId(acc: Accumulator, sessionId: string): void {
  const candidate = asSessionId(sessionId)
  if (acc.sessionId === null) {
    acc.sessionId = candidate
    return
  }
  if (acc.sessionId !== candidate) acc.sawMultipleSessionIds = true
}

/**
 * Reads the four top-level `usage` fields, `?? 0` on the two optional cache
 * fields. `iterations` is never read — it is not even in `AssistantRecord`'s
 * inferred type (see `schema.ts`'s `Usage`), so there is nothing here that
 * could accidentally reach for it.
 */
function toTokenUsage(usage: AssistantRecord['message']['usage']): TokenUsage {
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheCreation: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
  }
}

/**
 * Builds the `PromptSource` a `Prompt` carries. Reuses `toPromptSource` from
 * `text.ts` — the same narrowing `humanPromptText` uses internally — so a
 * `Prompt.source` and the verdict that produced `Prompt.isHuman` can never
 * disagree about what an unrecognised or absent `promptSource` value means.
 */
function toSource(record: UserRecord): PromptSource {
  return toPromptSource(record.promptSource)
}

/**
 * Appends one uuid-bearing record's skeleton, unconditionally, in the same
 * branch that may go on to build a `Prompt` or `Turn` from it.
 *
 * This function existing at all is store invariant 1, made structural rather
 * than aspirational: `caseUser`/`caseAssistant`/`caseAttachment`/`caseSystem`
 * below each call this FIRST, then decide whether to also push a `Prompt` or
 * `Turn`. There is no code path that appends to `prompts` or `turns` without
 * having just appended the same uuid to `records` in the same statement
 * group — so "every `Prompt.uuid`/`Turn.uuid` appears in `records`" cannot be
 * violated by a future edit that adds a new branch, only by deleting this
 * call from an existing one, which is a much smaller and more visible target.
 */
function pushRecordSkeleton(
  acc: Accumulator,
  uuid: RecordUuid,
  parentUuid: RecordUuid | null,
  type: string,
  timestamp: string | null,
  isSidechain: boolean,
  line: number,
): void {
  acc.records.push({
    uuid,
    parentUuid,
    type,
    timestamp,
    isSidechain,
    // Placeholder — every record starts off the final path; corrected in the
    // second pass once `reconstructTree` has resolved it. `RecordSkeleton` is
    // readonly, so `finalizePass` below replaces array elements rather
    // than mutating them in place.
    onFinalPath: false,
  })
  acc.nodes.push({ uuid, parentUuid, timestamp, line })
}

function caseUser(acc: Accumulator, record: UserRecord, line: number): void {
  noteSessionId(acc, record.sessionId)
  noteVersion(acc, record.version)
  const uuid = asRecordUuid(record.uuid)
  const parentUuid = record.parentUuid === null ? null : asRecordUuid(record.parentUuid)
  const isSidechain = record.isSidechain ?? false
  pushRecordSkeleton(acc, uuid, parentUuid, 'user', record.timestamp, isSidechain, line)

  // Store invariant 2: a Prompt is emitted for EVERY parsing user record,
  // human or not — filtering happens by reading `isHuman` downstream, never
  // by omission here, so `totalUserRecords` (criterion 3's [2%, 8%] band
  // denominator) counts every user record that reached the store, not just
  // the ones that passed the filter.
  const text = extractText(record.message.content)
  const promptFields = {
    promptSource: record.promptSource,
    originKind: record.origin?.kind,
    content: record.message.content,
  }
  const isHuman = humanPromptText(promptFields) !== null

  acc.prompts.push({
    uuid,
    // Placeholder. `finalizePass` overwrites this with the BUNDLE's resolved
    // session id — see its doc comment. The record's own id must not survive
    // to the store: in a file carrying two, it points at a `sessions` row that
    // was never inserted.
    sessionId: asSessionId(record.sessionId),
    // `projectDir` is a `CorpusFile` property, not a per-record field — every
    // record in one file shares one project directory, carried on `acc`.
    projectDir: acc.projectDir,
    // Store invariant 3: '' is not a bug. `prompts.text` is NOT NULL with no
    // length CHECK (0001_init.sql), and `is_human` is 0 whenever `extractText`
    // returned null — see the three-way AND in `humanPromptText`. The label
    // sample draws from `is_human = 1 AND on_final_path = 1` (ADR-0004), so an
    // empty-text row can never be offered to a human labeler; it exists only
    // to keep `totalUserRecords` honest.
    text: text ?? '',
    source: toSource(record),
    originKind: record.origin?.kind ?? null,
    isHuman,
    // Placeholder, corrected in the second pass alongside `records`.
    onFinalPath: false,
    isSidechain,
    // Store invariant 4: `Prompt.timestamp` is `string`, not `string | null`.
    // `UserRecord.timestamp` (schema.ts) is a required `Timestamp` field —
    // unlike `AttachmentRecord`/`SystemRecord`, whose `.optional()` is exactly
    // the gap `RecordSkeleton.timestamp: string | null` exists for — and
    // `sessions.started_at`/`ended_at` are `TEXT` with no NOT NULL constraint
    // covering this column specifically. All three (Zod schema, this domain
    // type, that gap) agree only because attachment/system records never
    // produce a `Prompt` at all; nothing enforces that agreement except this
    // comment and the fixture suite.
    timestamp: record.timestamp,
    gitBranch: record.gitBranch ?? null,
    cwd: record.cwd ?? null,
  } satisfies Prompt)
  acc.promptLines.push(line)
}

function caseAssistant(acc: Accumulator, record: AssistantRecord, line: number): void {
  noteSessionId(acc, record.sessionId)
  noteVersion(acc, record.version)
  const uuid = asRecordUuid(record.uuid)
  const parentUuid = record.parentUuid === null ? null : asRecordUuid(record.parentUuid)
  const isSidechain = record.isSidechain ?? false
  pushRecordSkeleton(acc, uuid, parentUuid, 'assistant', record.timestamp, isSidechain, line)

  acc.turns.push({
    uuid,
    // Placeholder, overwritten by `finalizePass` — same FK reasoning as
    // `Prompt.sessionId`.
    sessionId: asSessionId(record.sessionId),
    model: record.message.model,
    usage: toTokenUsage(record.message.usage),
    // Same three-way correspondence as Prompt.timestamp above:
    // AssistantRecord.timestamp is required in the Zod schema, Turn.timestamp
    // is `string` in the domain type, and attachment/system (the only
    // optional-timestamp types) never produce a Turn.
    timestamp: record.timestamp,
  } satisfies Turn)
  acc.turnLines.push(line)
}

interface AttachmentOrSystemFields {
  readonly uuid: string
  readonly parentUuid: string | null
  readonly timestamp?: string | undefined
  readonly isSidechain?: boolean | undefined
  readonly version?: string | undefined
}

function caseAttachmentOrSystem(
  acc: Accumulator,
  type: 'attachment' | 'system',
  record: AttachmentOrSystemFields,
  line: number,
): void {
  const uuid = asRecordUuid(record.uuid)
  const parentUuid = record.parentUuid === null ? null : asRecordUuid(record.parentUuid)
  // All four uuid-bearing types carry `version`, so an attachment-only or
  // system-only prefix still identifies the file's Claude Code version.
  noteVersion(acc, record.version)
  pushRecordSkeleton(
    acc,
    uuid,
    parentUuid,
    type,
    record.timestamp ?? null,
    record.isSidechain ?? false,
    line,
  )
  // No Prompt, no Turn: attachment/system carry no prompt text and no token
  // usage. This is exactly the gap store invariant 4's comment (above)
  // depends on — these are the only two uuid-bearing types that skip both.
}

/**
 * Dispatches one successfully-parsed record to its case, tallying uuid-less
 * types (`no-uuid` and `unknown-type` alike, per `SessionBundle`'s doc
 * comment on the deliberate merge) and emitting `unknown-record-type` at most
 * once per `(file, type)`.
 *
 * SWITCHES ON `parsed.kind`, NOT `recordType` — this is the crux the bd issue
 * calls out by name. Before ADR-0003's 2026-08-04 addendum, `started` and
 * `result` fell through to `kind: 'unknown-type'` and got an anomaly each
 * time a new one appeared; the addendum moved them into `NO_UUID_TYPES`,
 * which changes their `parsed.kind` to `'no-uuid'` but leaves `recordType`
 * unchanged (still the literal string `'started'` / `'result'`). A switch on
 * `recordType` would not notice that move and would keep emitting
 * `unknown-record-type` for 1,653 records per scan that the schema layer now
 * treats as documented content — silently reintroducing the exact anomaly
 * flood ADR-0003 modelled them to prevent. Switching on `kind` is what makes
 * "move a type into `NO_UUID_TYPES`" and "stop it being an anomaly" the same
 * edit instead of two edits that can drift apart.
 */
function dispatchRecord(
  acc: Accumulator,
  parsed: ParsedRecord,
  filePath: string,
  line: number,
): void {
  switch (parsed.kind) {
    case 'user':
      caseUser(acc, parsed.record, line)
      return
    case 'assistant':
      caseAssistant(acc, parsed.record, line)
      return
    case 'attachment':
      caseAttachmentOrSystem(acc, 'attachment', parsed.record, line)
      return
    case 'system':
      caseAttachmentOrSystem(acc, 'system', parsed.record, line)
      return
    case 'last-prompt':
      // Read for `leafUuid` only, never inserted as a tree node (ADR-0003).
      // Keep-LAST by file position: later `last-prompt` lines simply
      // overwrite `leafHint`, and since records are visited in file order,
      // whatever remains after the loop is the last one by position.
      acc.leafHint = asRecordUuid(parsed.record.leafUuid)
      return
    case 'no-uuid':
      // Known-but-uuid-less type: tallied, per ADR-0003 addendum, but NO
      // anomaly — "a kind that also fires for queue-operation means nothing."
      tallyUnknownType(acc, parsed.recordType)
      return
    case 'unknown-type': {
      tallyUnknownType(acc, parsed.recordType)
      const key = `${filePath}::${parsed.recordType}`
      if (!acc.reportedUnknownTypes.has(key)) {
        acc.reportedUnknownTypes.add(key)
        acc.anomalies.push({
          kind: 'unknown-record-type',
          file: filePath,
          line,
          field: null,
          detail: `unrecognised record type '${parsed.recordType}'`,
        })
      }
      return
    }
  }
}

/**
 * Converts one `ParsedLine` outcome into zero or more anomalies and, for
 * `ok`, dispatches the record. `corrupt-line` and `schema-mismatch` are both
 * per-line (ADR-0003 addendum's cardinality table): every bad line names
 * itself, unlike `unknown-record-type`, which collapses by design.
 */
function handleParsedLine(acc: Accumulator, normalized: NormalizedLine, filePath: string): void {
  const { line, parsed } = normalized
  switch (parsed.outcome) {
    case 'json-error':
      acc.anomalies.push({
        kind: 'corrupt-line',
        file: filePath,
        line: line.lineNumber,
        field: null,
        detail: parsed.detail,
      })
      return
    case 'schema-mismatch':
      acc.anomalies.push({
        kind: 'schema-mismatch',
        file: filePath,
        line: line.lineNumber,
        field: parsed.field,
        detail: parsed.detail,
      })
      return
    case 'ok':
      dispatchRecord(acc, parsed.parsed, filePath, line.lineNumber)
      return
  }
}

/**
 * Second pass: stamps `onFinalPath` from the resolved tree, and the resolved
 * session id onto every prompt and turn.
 *
 * Both corrections have to happen here rather than at construction time, and
 * for the same reason: neither answer exists until every line has been seen.
 * `RecordSkeleton`, `Prompt`, and `Turn` are all `readonly`, so this replaces
 * array elements rather than mutating them.
 *
 * THE SESSION ID IS THE BUNDLE'S, NOT THE RECORD'S, and getting that wrong is
 * a foreign-key violation rather than a wrong number. `loadSession` inserts
 * exactly ONE `sessions` row per bundle, using `bundle.sessionId` — the
 * keep-first winner. `prompts.session_id` and `turns.session_id` both
 * REFERENCE it, with `foreign_keys = ON`. So a prompt carrying the id of the
 * record it came from, in a file where a second id appears, points at a
 * `sessions` row that was never written: a raw better-sqlite3
 * `SqliteError: FOREIGN KEY constraint failed`, naming neither file nor
 * record, aborting a 2,580-file scan.
 *
 * Writing the record's own id was also self-contradictory: this module emits a
 * `multiple-session-ids` anomaly and documents keeping the first, and then the
 * rows said otherwise. Inserting a second `sessions` row instead is not an
 * option — `sessions.file_id` is UNIQUE, so one file cannot own two sessions.
 */
function finalizePass(
  acc: Accumulator,
  onFinalPath: ReadonlySet<RecordUuid>,
  sessionId: SessionId,
): void {
  for (let i = 0; i < acc.records.length; i += 1) {
    const record = acc.records[i]
    // `i < acc.records.length` makes this defined at runtime; `noUncheckedIndexedAccess`
    // just cannot see that. `invariant()`, not a silent `continue`, because a
    // failure here is OUR bug (Zone 2) — an index out of sync with the array's
    // own reported length — never a corpus surprise.
    invariant(record !== undefined, `finalizePass: records[${String(i)}] is undefined`)
    if (onFinalPath.has(record.uuid)) {
      acc.records[i] = { ...record, onFinalPath: true }
    }
  }
  for (let i = 0; i < acc.prompts.length; i += 1) {
    const prompt = acc.prompts[i]
    invariant(prompt !== undefined, `finalizePass: prompts[${String(i)}] is undefined`)
    acc.prompts[i] = { ...prompt, sessionId, onFinalPath: onFinalPath.has(prompt.uuid) }
  }
  for (let i = 0; i < acc.turns.length; i += 1) {
    const turn = acc.turns[i]
    invariant(turn !== undefined, `finalizePass: turns[${String(i)}] is undefined`)
    acc.turns[i] = { ...turn, sessionId }
  }
}

/**
 * Drops every record (and any `Prompt`/`Turn` built from it) that `tree.ts`
 * excluded as a duplicate uuid.
 *
 * `droppedLines` names file POSITIONS, not uuids — deliberately, per
 * `TreeResult`'s doc comment, since a dropped duplicate shares its uuid with
 * the kept copy and a uuid-keyed filter would drop BOTH (or, for `prompts`
 * specifically, would keep every copy: `caseUser` pushes one `Prompt` per
 * occurrence of a duplicated uuid, per store invariant 2, so two or three
 * `Prompt` objects can share one uuid before this runs — filtering by "is
 * this uuid still present" would find it present via the survivor and keep
 * the dropped copies too). Filtering by LINE is what tells the copies apart:
 * `acc.nodes` is index-aligned with `acc.records`, and `acc.promptLines` /
 * `acc.turnLines` are index-aligned with `acc.prompts` / `acc.turns`, both by
 * construction (`pushRecordSkeleton` and `caseUser`/`caseAssistant` always
 * push their pair together).
 */
function dropDuplicates(acc: Accumulator, droppedLines: readonly number[]): void {
  if (droppedLines.length === 0) return
  const droppedLineSet = new Set(droppedLines)

  const keptRecords: RecordSkeleton[] = []
  for (let i = 0; i < acc.nodes.length; i += 1) {
    const node = acc.nodes[i]
    const record = acc.records[i]
    // Index alignment is a construction invariant (`pushRecordSkeleton`
    // always pushes both together), not a corpus surprise — Zone 2.
    invariant(
      node !== undefined && record !== undefined,
      `dropDuplicates: nodes/records misaligned at index ${String(i)}`,
    )
    if (droppedLineSet.has(node.line)) continue
    keptRecords.push(record)
  }
  acc.records.length = 0
  acc.records.push(...keptRecords)

  const keptPrompts: Prompt[] = []
  const keptPromptLines: number[] = []
  for (let i = 0; i < acc.prompts.length; i += 1) {
    const prompt = acc.prompts[i]
    const promptLine = acc.promptLines[i]
    invariant(
      prompt !== undefined && promptLine !== undefined,
      `dropDuplicates: prompts/promptLines misaligned at index ${String(i)}`,
    )
    if (droppedLineSet.has(promptLine)) continue
    keptPrompts.push(prompt)
    keptPromptLines.push(promptLine)
  }
  acc.prompts.length = 0
  acc.prompts.push(...keptPrompts)
  acc.promptLines.length = 0
  acc.promptLines.push(...keptPromptLines)

  const keptTurns: Turn[] = []
  const keptTurnLines: number[] = []
  for (let i = 0; i < acc.turns.length; i += 1) {
    const turn = acc.turns[i]
    const turnLine = acc.turnLines[i]
    invariant(
      turn !== undefined && turnLine !== undefined,
      `dropDuplicates: turns/turnLines misaligned at index ${String(i)}`,
    )
    if (droppedLineSet.has(turnLine)) continue
    keptTurns.push(turn)
    keptTurnLines.push(turnLine)
  }
  acc.turns.length = 0
  acc.turns.push(...keptTurns)
  acc.turnLines.length = 0
  acc.turnLines.push(...keptTurnLines)
}

/**
 * Normalizes one transcript file's raw bytes into a `SessionBundle`.
 *
 * Two passes, both linear in the number of lines:
 *
 *  1. `splitLines` + `normalizeLine` + `dispatchRecord`, building `records`,
 *     `prompts`, `turns`, `unknownTypeCounts`, and the line-level anomalies
 *     (`corrupt-line`, `schema-mismatch`, `unknown-record-type`), plus the
 *     `TreeNode` array `tree.ts` needs and the running `sessionId`/`leafHint`.
 *  2. `reconstructTree` over the accumulated nodes, then a rewrite pass that
 *     (a) drops any record `tree.ts` excluded as a duplicate uuid — see
 *     `dropDuplicates` — and (b) stamps the resolved `onFinalPath` verdict
 *     onto the surviving records and prompts.
 *
 * Anomaly merge order: `tree.ts` returns its own anomalies already sorted by
 * line (duplicates, then orphans, then cycles, internally file-ordered, with
 * `missing-leaf`'s null line sorted last). This function's own per-line
 * anomalies (`corrupt-line`, `schema-mismatch`) are naturally in ascending
 * line order because they are pushed in the single forward pass over
 * `splitLines`' output. `unknown-record-type` anomalies are ALSO naturally
 * ascending, because the first-sighting line of any given `(file, type)` pair
 * can only be found by scanning forward. So every source of anomalies here is
 * independently line-ordered before merging — DECIDED EXPLICITLY: the merged
 * stream is produced by concatenating this pass's anomalies (in file order)
 * with `tree.ts`'s (also file order, `missing-leaf` last) and then doing ONE
 * stable sort by line over the concatenation, exactly mirroring the ordering
 * contract `tree.ts` documents for its own internal merge (duplicates, then
 * orphans, then cycles) — a reader who has already read that comment gets the
 * same rule again rather than a different one. `multiple-session-ids`, being
 * file-scoped with `line: null`, sorts last alongside `missing-leaf` for the
 * same reason: it is a property of the session, not of any one line.
 */
export function normalizeFile(file: CorpusFile, bytes: Buffer): SessionBundle {
  const acc = newAccumulator(file.projectDir)

  const lines = splitLines(bytes)
  for (const line of lines) {
    handleParsedLine(acc, normalizeLine(line), file.path)
  }

  if (acc.sawMultipleSessionIds) {
    // Once per file (ADR-0003 addendum) — a property of the session, not of
    // any one off-session record, so it is emitted here rather than inside
    // `noteSessionId`'s per-record call.
    //
    // `acc.sessionId` is never null here: `noteSessionId` can only set
    // `sawMultipleSessionIds` from its `acc.sessionId !== candidate` branch,
    // which is reachable only after the `acc.sessionId === null` branch above
    // it has already assigned a value and returned. A disagreement requires a
    // first sighting to disagree WITH.
    invariant(
      acc.sessionId !== null,
      'normalizeFile: sawMultipleSessionIds set with no sessionId recorded',
    )
    acc.anomalies.push({
      kind: 'multiple-session-ids',
      file: file.path,
      line: null,
      field: 'sessionId',
      detail: `multiple sessionId values observed in this file; kept first: ${acc.sessionId}`,
    })
  }

  const tree = reconstructTree(acc.nodes, acc.leafHint, file.path)

  // Duplicates must be dropped BEFORE `onFinalPath` is stamped: a dropped
  // record's uuid can still appear in `tree.onFinalPath` if it happens to
  // match the kept copy's uuid (same uuid, by definition), and finalizing
  // first would let the dropped array element receive a final-path verdict
  // that is then discarded anyway. Order does not change the OUTPUT here
  // (dropped elements are removed regardless), but it does keep the two
  // rewrite passes from operating on inconsistent array lengths were a future
  // edit to touch line numbers.
  dropDuplicates(acc, tree.droppedLines)

  // Resolved BEFORE the finalize pass, because prompts and turns must carry
  // this exact value — it is the only id `loadSession` writes a `sessions` row
  // for, and both tables have a foreign key onto it.
  const sessionId = acc.sessionId ?? asSessionId(sessionIdFromPath(file.path))
  finalizePass(acc, tree.onFinalPath, sessionId)

  // Merge: this pass's anomalies are already file-ordered (see the doc
  // comment above), and so is `tree.anomalies`. Concatenate then stable-sort
  // by line, with null (file-scoped) lines sorted to the end — the same rule
  // `tree.ts` applies to its own three-phase merge, applied one level up.
  const merged = [...acc.anomalies, ...tree.anomalies].sort((a, b) => {
    if (a.line === null) return b.line === null ? 0 : 1
    if (b.line === null) return -1
    return a.line - b.line
  })

  return {
    file,
    // `acc.sessionId` is null only when the file contains zero user/assistant
    // records with a `sessionId` — i.e. a file that is entirely no-uuid
    // annotations, uuid-less by ADR-0003, or entirely corrupt/mismatched
    // lines. `SessionBundle.sessionId` is not optional, so this falls back to
    // the file's own basename-derived kind: ADR-0004 measured that
    // `sessionId` always equals the transcript filename's stem, which is the
    // one piece of session identity that survives even when every record in
    // the file failed to parse.
    sessionId,
    // Keep-first, exactly like `sessionId`, and for the same reason: the
    // corpus measures `version` as constant within a file (0 of 400 files
    // carried two values), so a disagreement would be news rather than
    // something to average. Null only for a file whose every uuid-bearing
    // record failed to parse — annotation-only files carry no version, since
    // no uuid-less type does.
    //
    // An earlier draft hardcoded `null` here and justified it with "no field
    // in any schema carries a version". That was circular: `schema.ts` did not
    // model `version` because nobody had looked for it, and this reported null
    // because `schema.ts` did not model it. The corpus carries it on 100% of
    // all four uuid-bearing types.
    claudeCodeVersion: acc.claudeCodeVersion,
    leafUuid: tree.resolvedLeaf,
    records: acc.records,
    prompts: acc.prompts,
    turns: acc.turns,
    unknownTypeCounts: acc.unknownTypeCounts,
    anomalies: merged,
  }
}

/** The transcript filename's stem, e.g. `/a/b/s-1234.jsonl` -> `s-1234`. */
function sessionIdFromPath(path: string): string {
  const base = path.split('/').at(-1) ?? path
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base
}

// ---------------------------------------------------------------------------
// scanCorpus
// ---------------------------------------------------------------------------

/**
 * Every `AnomalyKind`, so `ScanSummary.anomalyCounts` can be seeded with all
 * of them at 0 rather than only the kinds a given scan happened to produce.
 * `domain/corpus.ts` is frozen (ADR-0004) and exports no such array, so it is
 * kept here, next to the one function that needs it. `Record<AnomalyKind, number>`
 * below makes the compiler — not a runtime assertion — catch a future kind
 * added to the union without a matching entry here.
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
  // ALWAYS 0 HERE, AND THAT IS NOT A GAP TO CLOSE. `cross-file-uuid` is the
  // one kind `scanCorpus` cannot produce: it is detected in `store/db.ts`,
  // which is the first place two files' records coexist. This walker parses
  // one file per task with no cross-file join, so it has nothing to count.
  //
  // The consequence, stated because it looks like a bug: a scan's
  // `ScanSummary.anomalyCounts['cross-file-uuid']` and the store's
  // `anomalies` table row count for that kind LEGITIMATELY DISAGREE — 0 here
  // versus 132 in the store on the corpus as of 2026-08-06. Do not "fix" that
  // by making them agree. Making the summary match would require the walker
  // to hold every uuid in the corpus in memory to join against, which is the
  // exact cross-file join ADR-0003's per-file closure exists to avoid; making
  // the STORE match by suppressing the anomaly would delete the only record
  // that 132 records were dropped.
  'cross-file-uuid': 0,
}

/** Mutable accumulator behind `ScanSummary` — built up over the whole scan, frozen once at `done`. */
interface SummaryAcc {
  filesSeen: number
  filesParsed: number
  filesSkipped: number
  filesByDepth: Record<number, number>
  sessions: number
  projects: Set<ProjectDir>
  humanPrompts: number
  totalUserRecords: number
  unknownTypeCounts: Record<string, number>
  anomalyCounts: Record<AnomalyKind, number>
}

function newSummaryAcc(): SummaryAcc {
  return {
    filesSeen: 0,
    filesParsed: 0,
    filesSkipped: 0,
    filesByDepth: {},
    sessions: 0,
    projects: new Set(),
    humanPrompts: 0,
    totalUserRecords: 0,
    unknownTypeCounts: {},
    anomalyCounts: { ...ZERO_ANOMALY_COUNTS },
  }
}

function tallyInventory(acc: SummaryAcc, file: CorpusFile): void {
  acc.filesSeen += 1
  acc.filesByDepth[file.depth] = (acc.filesByDepth[file.depth] ?? 0) + 1
  acc.projects.add(file.projectDir)
}

function tallyAnomaly(acc: SummaryAcc, kind: AnomalyKind): void {
  acc.anomalyCounts[kind] += 1
}

/** Folds one parsed `SessionBundle` into the running summary. */
function tallySession(acc: SummaryAcc, bundle: SessionBundle): void {
  acc.filesParsed += 1
  acc.sessions += 1
  // `bundle.file.projectDir` is already counted by `tallyInventory` — every
  // parsed file was inventoried first (event-ordering guarantee below) — so
  // this is a no-op re-add to the same Set, not a second project.
  acc.projects.add(bundle.file.projectDir)

  for (const prompt of bundle.prompts) {
    acc.totalUserRecords += 1
    if (prompt.isHuman) acc.humanPrompts += 1
  }
  for (const [type, count] of Object.entries(bundle.unknownTypeCounts)) {
    acc.unknownTypeCounts[type] = (acc.unknownTypeCounts[type] ?? 0) + count
  }
  for (const anomaly of bundle.anomalies) {
    tallyAnomaly(acc, anomaly.kind)
  }
}

function finalizeSummary(acc: SummaryAcc, elapsedMs: number): ScanSummary {
  return {
    filesSeen: acc.filesSeen,
    filesParsed: acc.filesParsed,
    filesSkipped: acc.filesSkipped,
    filesByDepth: acc.filesByDepth,
    sessions: acc.sessions,
    projects: acc.projects.size,
    humanPrompts: acc.humanPrompts,
    totalUserRecords: acc.totalUserRecords,
    unknownTypeCounts: acc.unknownTypeCounts,
    anomalyCounts: acc.anomalyCounts,
    elapsedMs,
  }
}

/**
 * Decides whether `opts.parseSubagents` and `opts.since` together mean a file
 * gets its body read and normalized, as opposed to inventoried only.
 *
 * Depth gating: depth 1 (`kind: 'session'`) always parses; depths 3/5
 * (`kind: 'subagent'`) parse only when the caller opted in. This mirrors the
 * spec's `--full` flag one level down — `scanCorpus` takes the already-
 * resolved boolean, not the flag itself, so it has no CLI concept to know
 * about.
 *
 * `since` filtering: `CorpusFile` carries no parse-time information (no
 * lines have been read yet), so `mtimeMs` — the file's last-modified time —
 * is the only signal available before `readFileBytes` runs, and is what this
 * checks against. This is deliberately mtime, not the timestamps inside the
 * transcript: Claude Code appends to session files, so a session started
 * before `since` but still active after it has an mtime past the cutoff and
 * is correctly included; a session that was already finished and untouched
 * is correctly excluded without opening it. A record-timestamp filter would
 * require parsing the file to decide whether to parse it.
 *
 * A file that fails this check is SKIPPED, not omitted: it was already
 * inventoried (event ordering below), and `filesSkipped` counts it. Nothing
 * downstream can tell "skipped because of depth" from "skipped because of
 * `since`" except by cross-referencing `filesByDepth`, which is accepted
 * because `ScanSummary` has no per-reason skip breakdown to give it and the
 * spec does not ask for one.
 */
function shouldParse(file: CorpusFile, opts: ScanOptions): boolean {
  if (file.kind === 'subagent' && !opts.parseSubagents) return false
  // A pinned manifest (`ScanOptions.manifest`) restricts parsing to a set
  // captured before the scan started, so two scans read the same input even
  // while the machine keeps writing to the corpus. Checked BEFORE `since`
  // because it is a cheaper test and the two are independent — a file must
  // satisfy both.
  if (opts.manifest !== undefined && !opts.manifest.has(file.path)) return false
  if (opts.since !== undefined) {
    const sinceMs = Date.parse(opts.since)
    // An unparseable `since` is a caller bug (bad CLI argument), not corpus
    // data — `Date.parse` returns NaN, and NaN comparisons are always false,
    // which would silently parse nothing. Fail loudly instead: this is Zone 2
    // (our input), not Zone 1 (corpus content).
    invariant(
      !Number.isNaN(sinceMs),
      `scanCorpus: opts.since is not a valid ISO date: ${opts.since}`,
    )
    if (file.mtimeMs < sinceMs) return false
  }
  return true
}

/**
 * One unit of the bounded pool's work: read and normalize a single file, or
 * report why it could not be.
 *
 * Kept as a discriminated result rather than letting `normalizeFile` or
 * `readFileBytes` throw for corpus problems, per this module's Zone 1
 * contract. The one exception is a file that vanishes between `walkCorpus`
 * listing it and this call opening it — see the `vanished` case below, which
 * is the sole path by which `scanCorpus` can propagate `FatalError`.
 */
type ParseOutcome =
  { readonly kind: 'parsed'; readonly bundle: SessionBundle } | { readonly kind: 'vanished' }

/**
 * Reads and normalizes one file. ENOENT here means the file existed when
 * `walkCorpus` listed it (synchronously, at scan start) and was deleted or
 * moved before this async task reached it — Claude Code compacting or
 * pruning its own transcripts while a 1.2GB scan is still in flight is a real
 * timing window, not a hypothetical.
 *
 * DECISION: this is corpus data being surprising (the file's mere existence
 * changed underfoot), so it is Zone 1 — an anomaly the caller sees via
 * `filesSkipped`/`filesParsed` disagreeing with `filesSeen`, NOT a thrown
 * `FatalError`. `walk.ts`'s ENOENT/ENOTDIR handling during directory listing
 * sets the precedent this mirrors: a listing race is corpus behavior, an
 * access race (EACCES, EIO) is our own failure and still propagates, exactly
 * as `readFileBytes`/`fs.ts` would raise it (an uncaught `NodeJS.ErrnoException`,
 * which bubbles out of the pool and fails the scan — deliberately, since
 * `walk.ts`'s doc comment on EACCES applies here too: swallowing it risks the
 * same silent undercount criterion 1 guards against, and readable-but-gone is
 * the one race actually observed by scanning a live, mutating corpus).
 */
function readAndNormalize(file: CorpusFile, maxBytes?: number): ParseOutcome {
  let bytes: Buffer
  try {
    bytes = readFileBytes(file.path, maxBytes)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'vanished' }
    throw error
  }
  return { kind: 'parsed', bundle: normalizeFile(file, bytes) }
}

/**
 * The corpus/CLI seam: walks, parses, and filters an entire corpus tree as an
 * async event stream.
 *
 * SIGNATURE NOTE — divergence from the spec, intentional: `docs/specs/
 * m0-corpus-seed-fingerprint.md` writes this as `AsyncIterable<Session>`, but
 * that sentence predates the ADR-0004 domain freeze, which pinned `ScanEvent`
 * (inventory / session / done) as the actual seam. `AsyncGenerator`, not
 * `AsyncIterable`, so `finally`-block cleanup (the `done` guarantee below)
 * runs on an early consumer `break`, which `AsyncIterable` alone cannot
 * express. DO NOT "fix" this back to the spec's literal type — the frozen
 * union supersedes it.
 *
 * EVENT ORDERING (part of the contract, not an implementation accident): every
 * `inventory` event for every file at every depth is emitted BEFORE any
 * `session` event, because `walkCorpus` is synchronous and returns its full
 * file list up front, so the driver's first act is a plain loop over it. This
 * is what lets `store/db.ts`'s `loadSession` assume `recordInventory` already
 * ran for a file — it throws `FatalError('invariant-violation')` otherwise —
 * STREAM-WIDE rather than per-file: a caller can pump every `inventory` event
 * into `recordInventory` first and only then start handling `session` events,
 * with no need to interleave or track which files have been seen.
 *
 * SESSION ORDER IS COMPLETION ORDER, NOT FILE ORDER — also part of the
 * contract, not a bug. The bounded pool below yields each bundle as soon as
 * its parse finishes, and parse time varies with file size, so a 26MB file
 * queued first can finish after ten small ones queued after it. Nothing
 * downstream depends on scan order: `QueryApi.prompts` (store/types.ts)
 * documents `ORDER BY session_id, uuid` as ITS OWN contract, independent of
 * insertion order. Serializing this loop to force file-order `session` events
 * would only slow the scan to buy an ordering property no consumer reads. If
 * you are tempted to "fix" this, the fix is a bug.
 *
 * BOUNDED POOL, NOT `mapWithConcurrency`: that helper (`walk.ts`) collects
 * into `R[]` via `Readable.map`, which for ~2,580 files would hold every
 * `SessionBundle` in memory before yielding the first one — exactly the
 * eager-materialization this generator exists to avoid. Instead this hand-
 * rolls a pool: an in-flight `Map<token, Promise<ParseOutcome>>` capped at
 * `opts.concurrency` entries, using `Promise.race` to discover whichever
 * finishes first, removing it, and starting the next queued file. Peak
 * resident memory is bounded by `concurrency` in-flight bundles plus
 * `concurrency` read buffers, not by corpus size.
 *
 * WALK ANOMALIES (`unexpected-depth`, from `walkCorpus` itself) belong to no
 * session — they are properties of a path, discovered before any file is
 * opened. DECISION: they are folded directly into `ScanSummary.anomalyCounts`
 * rather than attached to a `SessionBundle` or given their own `ScanEvent`
 * variant. The frozen `ScanEvent` union (domain/corpus.ts) has no bare-
 * anomaly event kind, so inventing one here would mean widening a frozen
 * contract from inside its own implementation; folding into the summary is
 * the one placement available without doing that, and it satisfies the actual
 * requirement — `corpus stats` can still report every anomaly kind's count —
 * without a file to (mis)attribute them to.
 *
 * THROWS: nothing for corpus data (Zone 1). The only propagating throw is
 * `FatalError('io-failure')` surfacing out of `walkCorpus` (a directory
 * became unreadable) or a non-ENOENT/ENOTDIR error out of `fs.ts` (the same
 * access-failure class `walk.ts` already treats as fatal) — see
 * `readAndNormalize`'s doc comment for the ENOENT exception to that rule.
 */
export async function* scanCorpus(opts: ScanOptions): AsyncGenerator<ScanEvent, void, undefined> {
  const startedAt = Date.now()
  const acc = newSummaryAcc()
  // Set by the catch below so the finally can tell an abort from a normal
  // return or a consumer break. See the catch for why an abort must not also
  // yield a `done`.
  let aborted = false

  try {
    // A ROOT that does not exist is a caller bug, not a corpus surprise, and
    // the two are indistinguishable downstream without this check. `walkCorpus`
    // catches ENOENT/ENOTDIR and returns silently — correct for a subdirectory
    // that vanished mid-walk, which is a real race against a live corpus, but
    // applied to the root it means "the path you handed me is not there" and
    // produces a clean, empty, exit-0 scan reporting `filesSeen: 0`.
    //
    // Phase 3.1 wires `--source <path>`. A typo, an unexpanded `~`, or a wrong
    // default would report "scan complete: 0 files" and succeed. `walk.ts`
    // already argues that swallowing an unreadable subtree is unacceptable
    // because it is "a silent undercount whose only symptom is a mismatch with
    // no cause attached" — at the root that undercount is total. Zone 2.
    //
    // An empty-but-existing root stays a clean scan of zero files, which is a
    // legitimate answer and must not be confused with this.
    //
    // Wrapped rather than left to propagate: `listDir` surfaces a raw Node
    // `Error` with a `code`, and a raw error escaping this module bypasses the
    // two-zone strategy the same way the FK bug bypassed it one layer down.
    // `io-failure` is the code `walk.ts` already uses for exactly this class.
    try {
      listDir(opts.root)
    } catch (error) {
      throw new FatalError('io-failure', `corpus root is not a readable directory: ${opts.root}`, {
        cause: error,
      })
    }

    const { files, anomalies: walkAnomalies } = walkCorpus(opts.root)

    // Walk anomalies first: they are known before any file is opened, and
    // tallying them here rather than interleaved with per-file work keeps
    // this loop's only job "emit inventory, decide skip vs parse".
    for (const anomaly of walkAnomalies) {
      tallyAnomaly(acc, anomaly.kind)
    }

    // Phase 1: ALL inventory, unconditionally, before any parsing starts —
    // see the event-ordering contract in the doc comment above.
    const toParse: CorpusFile[] = []
    for (const file of files) {
      tallyInventory(acc, file)
      yield { kind: 'inventory', file }
      if (shouldParse(file, opts)) {
        toParse.push(file)
      } else {
        acc.filesSkipped += 1
      }
    }

    // Phase 2: bounded-concurrency parse. `nextIndex` is the cursor into
    // `toParse`; the pool holds at most `opts.concurrency` in-flight promises
    // at any time, each tagged with a token so the settled one can be found
    // and removed from `inFlight` after `Promise.race` resolves (a Promise is
    // not otherwise identifiable once several are racing).
    let nextIndex = 0
    const inFlight = new Map<
      number,
      Promise<{ readonly token: number; readonly outcome: ParseOutcome }>
    >()

    function launch(token: number, file: CorpusFile): void {
      // `readAndNormalize` is synchronous (whole-buffer `readFileBytes` plus
      // pure `normalizeFile`), but it is wrapped in `Promise.resolve` so its
      // work happens on a microtask rather than blocking the event loop
      // between `yield`s, and so a synchronous throw becomes a rejection this
      // pool's `Promise.race` can observe the same way as any other failure.
      const promise = Promise.resolve()
        // The pinned length, when a manifest is in play. `shouldParse` has
        // already established membership, so an absent entry here means no
        // manifest at all — never "pinned but unbounded".
        .then(() => readAndNormalize(file, opts.manifest?.get(file.path)))
        .then((outcome) => ({ token, outcome }))
      inFlight.set(token, promise)
    }

    const concurrency = Math.max(1, opts.concurrency)
    while (nextIndex < toParse.length && inFlight.size < concurrency) {
      const file = toParse[nextIndex]
      invariant(file !== undefined, 'scanCorpus: toParse index out of range while filling pool')
      launch(nextIndex, file)
      nextIndex += 1
    }

    while (inFlight.size > 0) {
      const { token, outcome } = await Promise.race(inFlight.values())
      inFlight.delete(token)

      // REFILL BEFORE YIELDING, and the order is the whole point of the pool.
      // A generator suspends at `yield` until the consumer calls `next()`
      // again, and the consumer this is built for — Phase 3.1's CLI — spends
      // that suspension inside `loadSession`, a synchronous better-sqlite3
      // transaction. Refilling after the yield leaves the slot just vacated
      // empty for exactly that window, so the scan degenerates to strict
      // alternation: read one file, wait for the write, read one file.
      // Measured that way with a 2ms consumer, `concurrency: 8` started 8
      // reads and then exactly one per tick — the setting bought nothing past
      // the first burst.
      //
      // Peak memory is unaffected: an entry was just deleted, so `inFlight`
      // still never exceeds `opts.concurrency`. What the ordering buys is
      // pipelining, which is the actual win here — `readFileBytes` is
      // synchronous, so concurrency is not parallel I/O but having the next
      // files already read and normalized while the consumer writes this one.
      if (nextIndex < toParse.length) {
        const file = toParse[nextIndex]
        invariant(file !== undefined, 'scanCorpus: toParse index out of range while refilling pool')
        launch(nextIndex, file)
        nextIndex += 1
      }

      if (outcome.kind === 'parsed') {
        tallySession(acc, outcome.bundle)
        yield { kind: 'session', bundle: outcome.bundle }
      } else {
        // Vanished between walk and read: already inventoried, never parsed.
        // Counting it as skipped (not a silent drop) keeps
        // `filesSeen = filesParsed + filesSkipped` an invariant a consumer can
        // rely on.
        acc.filesSkipped += 1
      }
    }
  } catch (error) {
    // An abort must NOT also report success. A `finally` that yields runs
    // while an exception is propagating, and the consumer receives that value
    // BEFORE the throw reaches it — so a `for await` doing the obvious thing,
    // `if (event.kind === 'done') store.finishRun(runId, event.summary)`,
    // would commit a scan record and only then blow up. The summary it
    // committed describes a scan that did not happen: with an EACCES on file
    // 3 of 10 the tallies read `filesSeen: 10, filesParsed: 2, filesSkipped:
    // 0`, violating this module's own stated `seen = parsed + skipped`
    // invariant, because the other eight were abandoned in flight and nothing
    // in `ScanSummary` can say so.
    //
    // Suppressing `done` is the correct half of the contract to drop. The
    // throw is already the signal, and a consumer that never sees `done`
    // cannot commit a false summary — whereas widening `ScanSummary` with a
    // completeness flag would change a frozen ADR-0004 type to encode
    // something the exception already conveys.
    aborted = true
    throw error
  } finally {
    // Exactly once, last, on every path EXCEPT an abort (see the catch above).
    // A `finally` block around a generator body runs on normal return and on
    // externally-triggered `.return()` — which is what `break` calls — so
    // this is the one place a single `done` is guaranteed regardless of
    // consumer behavior.
    //
    // Note that a `for await` consumer cannot observe the value yielded here
    // when it `break`s: the loop has already committed to exiting, and
    // discards what `.return()` surfaces. That is JS semantics, not a defect;
    // driving the generator with an explicit `.return()` does see it, which
    // is how `corpus-scan.test.ts` proves this fires.
    if (!aborted) {
      yield { kind: 'done', summary: finalizeSummary(acc, Date.now() - startedAt) }
    }
  }
}
