import type { Logger } from '../domain/logging.ts'
import type { DirEntry, FileStats } from '../corpus/fs.ts'

/**
 * The independent pass: `corpus verify`'s second computation.
 *
 * Read docs/specs/m0-corpus-seed-fingerprint.md:333-354 before touching this
 * file. The whole reason this module exists is spelled out there: "Fixtures
 * prove the code does what its author thinks. They cannot prove that what the
 * author thinks matches the corpus." Production computes file counts, human
 * prompts, and token sums through `corpus/walk.ts`, `corpus/text.ts`,
 * `corpus/schema.ts` (Zod), and `domain/tokens.ts`. This module recomputes the
 * same numbers by walking the filesystem and parsing JSON itself, sharing
 * NONE of that code, so a bug shared between the two paths — the one failure
 * mode a fixture test can never catch — shows up as a disagreement instead of
 * a silent double-agreement.
 *
 * IMPORT DISCIPLINE, enforced by review rather than by eslint (there is no
 * lint rule that can express "this file may import fs.ts but not walk.ts"):
 * only `corpus/fs.ts` (OS facts: directory entries, stat, bytes — zero
 * inference) and `domain/` TYPES. Never `corpus/walk.ts` (depth logic, check
 * 1's subject), `corpus/lines.ts` (line splitting, check 7's subject),
 * `corpus/schema.ts` (the Zod layer check 3 exists to control for),
 * `corpus/text.ts` (the filter, checks 2 and 3's subject), `corpus/tree.ts`,
 * `corpus/normalize.ts`, anything in `store/`, `app/stats.ts`, or
 * `domain/tokens.ts` (check 4's subject — the four sums are reimplemented
 * below by hand). `node:fs` is never imported directly: eslint blocks it
 * outside `corpus/fs.ts`, and that restriction is not to be loosened here —
 * see `corpus/fs.ts`'s own doc comment for why a 65-line auditable choke
 * point is worth more than the convenience of a second entry point.
 *
 * I/O is injected (`VerifyIndependentDeps`) rather than imported at module
 * scope, for the same reason `app/scan.ts` injects its sink and source:
 * `tests/setup.ts` blocks reads of the real corpus, so a module that calls
 * `fs.ts` directly at the top level would be untestable. Tests pass fakes
 * built over `tests/helpers/tmp.ts` fixtures instead.
 */

// ---------------------------------------------------------------------------
// Local types
//
// `verify-types.ts` and `verify-stats-input.ts` are being built concurrently
// by other agents and do not exist yet. Nothing here imports them. Every type
// this module needs is defined locally; reconciling the three files into a
// shared vocabulary is later work, not this task's.
// ---------------------------------------------------------------------------

/** The three injectable filesystem operations this module needs, matching `corpus/fs.ts`'s exports structurally. */
export interface VerifyIndependentDeps {
  readonly listDir: (path: string) => readonly DirEntry[]
  readonly statFile: (path: string) => FileStats
  readonly readFileBytes: (path: string) => Buffer
  readonly logger?: Logger
}

/** Four separate token totals. Never collapsed into one "tokens used" figure — spec:268-272. */
export interface TokenSums {
  readonly input: number
  readonly output: number
  readonly cacheCreation: number
  readonly cacheRead: number
}

/** A file whose stat changed between the read and the re-stat that followed it. See "Corpus-mutation detection" below. */
export interface MutatedFile {
  readonly path: string
  readonly before: FileStats
  readonly after: FileStats
}

export interface VerifyIndependentResult {
  /** Every `*.jsonl` at every depth — the `find -type f` equivalent. No depth filtering. */
  readonly filesSeen: number
  /** Directories containing at least one `.jsonl` at any depth. A bare directory with zero `.jsonl` files is not counted — it never reaches the store's `projects` table either. */
  readonly projects: number
  /** Records with `type === 'user'` carrying a `uuid`, at depth 1 only. */
  readonly depth1UserRecords: number
  /** UUIDs of depth-1 human prompts. A SET, not a count — see the module doc on why a count is the wrong shape here. */
  readonly depth1HumanPromptUuids: ReadonlySet<string>
  /** Four separate totals from assistant records' top-level `message.usage`, `iterations` ignored entirely. */
  readonly tokenSums: TokenSums
  /** Lines where `JSON.parse` succeeded, at every depth — the `find -type f`-equivalent population, no depth filtering. */
  readonly jsonParsedLines: number
  /** Lines where `JSON.parse` succeeded, restricted to files at depth 1 — check 7's denominator (spec:347's "parsed lines"), which exists nowhere in the database (`finishRun` discards its `ScanSummary`, db.ts:529). Differs from `jsonParsedLines` ONLY in depth scope: both increment on the identical "JSON.parse succeeded" event, so a check pairing this against a depth-1-scoped numerator (`anomalyCounts['schema-mismatch']` under a default, non-`--full` scan) compares two numbers over the same population. Pairing the numerator against the all-depth `jsonParsedLines` instead would bias the rate low — inflating the denominator with depth-3/5 subagent lines the numerator never had a chance to reject — which is exactly the direction that hides a real rejection problem. */
  readonly depth1JsonParsedLines: number
  /** Lines where `JSON.parse` threw. */
  readonly corruptLines: number
  /** Files whose size or mtime changed between the initial read and a re-stat. Non-empty makes the whole run INVALID — W3a decides what that means, this module only reports the list. */
  readonly mutatedFiles: readonly MutatedFile[]
}

/**
 * The human prompt-source set, TRANSCRIBED from spec:244, not imported from
 * `domain/corpus.ts`'s `HUMAN_PROMPT_SOURCES`.
 *
 * THIS DUPLICATION IS DELIBERATE. Do not "fix" it by importing the domain
 * constant. If a future engineer notices this set is textually identical to
 * `HUMAN_PROMPT_SOURCES` and imports it to remove the duplication, check 3 (the
 * independent-filter-reimplementation check, spec:343) becomes vacuous in one
 * direction: both implementations would be reading the exact same `Set`
 * object, so a bug in that set — a typo, a dropped source, a source added to
 * one and not the other — could never produce a disagreement, only identical
 * wrongness. The entire value of a second computation is that it cannot share
 * a mistake with the first one. Keep this list hand-typed, forever, even
 * though it will look like dead-simple DRY-violating copy-paste to anyone who
 * has not read this comment.
 */
const HUMAN_PROMPT_SOURCES_TRANSCRIBED: ReadonlySet<string> = new Set([
  'typed',
  'queued',
  'suggestion_accepted',
])

// ---------------------------------------------------------------------------
// Own JSON line splitting (no import from corpus/lines.ts)
// ---------------------------------------------------------------------------

const LF = 0x0a
const CR = 0x0d

/**
 * Splits a whole-file `Buffer` into raw line strings, one per record.
 *
 * Deliberately simple relative to `corpus/lines.ts`'s streaming
 * `LineSplitter`: this module reads whole files (`readFileBytes` already
 * returns a whole-file `Buffer` — see the module doc's performance note) and
 * does not need cross-chunk carry handling. Strips a trailing `\r` so CRLF
 * files decode the same as LF ones, and drops empty lines (including a lone
 * trailing newline at EOF) — nothing to parse from a blank line. A missing
 * trailing newline on the final line still yields that line, since the loop
 * below always flushes whatever remains after the last `\n`.
 */
function splitIntoLines(buffer: Buffer): string[] {
  const lines: string[] = []
  let start = 0
  for (;;) {
    const nl = buffer.indexOf(LF, start)
    if (nl === -1) break
    const end = nl > start && buffer[nl - 1] === CR ? nl - 1 : nl
    if (end > start) lines.push(buffer.subarray(start, end).toString('utf8'))
    start = nl + 1
  }
  if (start < buffer.length) {
    const end =
      buffer.length > start && buffer[buffer.length - 1] === CR ? buffer.length - 1 : buffer.length
    if (end > start) lines.push(buffer.subarray(start, end).toString('utf8'))
  }
  return lines
}

// ---------------------------------------------------------------------------
// Own depth derivation (no import from corpus/walk.ts's pathDepth)
// ---------------------------------------------------------------------------

/**
 * Path segments below `root`, minus one. `<root>/<project>/<session>.jsonl`
 * is depth 1: the project segment is the addressing scheme, not conversation
 * nesting, so it is excluded from the count — matching the spec's table
 * (spec:248-260), derived independently rather than imported from
 * `corpus/walk.ts`'s `pathDepth`, which is check 1's subject.
 *
 * Takes the segments below root directly rather than `(root, path)` like
 * `walk.ts`'s `pathDepth` — the caller here already has the relative segment
 * list from its own recursive walk, so there is no `path.relative` call to
 * make independently reimplement path-relativization semantics too.
 */
function deriveDepth(relativeSegments: readonly string[]): number {
  return Math.max(relativeSegments.length - 1, 0)
}

// ---------------------------------------------------------------------------
// Own raw-JSON structural narrowing (unknown, never any)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key]
  return typeof v === 'string' ? v : undefined
}

function getNumber(obj: Record<string, unknown>, key: string): number {
  const v = obj[key]
  return typeof v === 'number' ? v : 0
}

/**
 * The three-way AND, reimplemented from spec:244 rather than from
 * `corpus/text.ts`. All three clauses are required:
 *
 *   1. `origin.kind === 'human'`
 *   2. `promptSource` in {typed, queued, suggestion_accepted}
 *      (`HUMAN_PROMPT_SOURCES_TRANSCRIBED` above — see its doc comment)
 *   3. non-empty extracted text
 *
 * Three records in the real corpus carry `promptSource: 'sdk'` with
 * `origin.kind: 'human'` — the discriminating cell an OR-instead-of-AND
 * implementation, or one that trusts `origin` alone, gets wrong (spec:374).
 * Returns the extracted text (so a caller has both the boolean-equivalent
 * AND the text without extracting twice), or `null` if this record is not a
 * human prompt.
 */
function humanPromptTextIndependent(record: Record<string, unknown>): string | null {
  const origin = record.origin
  const originKind = isRecord(origin) ? getString(origin, 'kind') : undefined
  if (originKind !== 'human') return null

  const promptSource = getString(record, 'promptSource')
  if (promptSource === undefined || !HUMAN_PROMPT_SOURCES_TRANSCRIBED.has(promptSource)) return null

  const message = record.message
  const content = isRecord(message) ? message.content : undefined
  return extractTextIndependent(content)
}

/**
 * Text extraction, reimplemented from spec:196-220 (the code snippet and the
 * "Trimming applies to both content shapes" correction). String content:
 * trim. Array content: join the `{type:'text', text}` blocks in order with
 * `\n`, then trim — non-text blocks (e.g. `image`) contribute nothing. Empty
 * either way is "not a prompt" (`null`).
 *
 * Array content IS eligible: 7 of 974 human records in the real corpus are
 * `[text, image]` pairs — a typed prompt with a pasted screenshot. Treating
 * array content as automatically non-human would lose that 0.72% of recall
 * silently (spec:214-216).
 */
function extractTextIndependent(content: unknown): string | null {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  if (Array.isArray(content)) {
    const blocks = content as unknown[]
    const text = blocks
      .filter((block): block is { type: string; text: string } => {
        if (!isRecord(block)) return false
        return block.type === 'text' && typeof block.text === 'string'
      })
      .map((block) => block.text)
      .join('\n')
      .trim()
    return text.length > 0 ? text : null
  }

  return null
}

// ---------------------------------------------------------------------------
// Own token-sum arithmetic (no import from domain/tokens.ts)
// ---------------------------------------------------------------------------

/**
 * Reads the four token fields from an assistant record's TOP-LEVEL
 * `message.usage`, and nothing else. `usage.iterations` is read by nothing
 * in this function — deliberately: spec:302-306 states, as a measured fact
 * rather than an assumption, that top-level `usage` already includes
 * whatever `iterations` would otherwise contribute, so summing both would
 * double every token figure. `fixtures/corpus/cache-heavy-iterations-mismatch.jsonl`
 * exists specifically to catch a future implementation that sums both: its
 * `iterations` entries carry deliberately wrong, deliberately huge numbers
 * that disagree with the top-level totals, so summing them would be
 * unmistakably wrong rather than plausibly wrong.
 */
/**
 * NOTE on the two `null` returns below: they are currently INDISTINGUISHABLE
 * from returning a zero-filled `TokenSums`, and that is by construction, not
 * by oversight. The caller adds the result into four running sums, so "no
 * usage" and "all four zero" contribute identically — measured, replacing
 * either `null` with zeros leaves the suite green, and no test can separate
 * them because there is no observable difference to separate.
 *
 * Kept as `null` rather than collapsed, because the two mean different
 * things to a reader and the distinction becomes real the moment anything
 * counts assistant TURNS (as `stats.ts`'s `byModel[].turns` already does on
 * the production side): a record with no `usage` is not a turn that used zero
 * tokens, it is a record this function could not read. Do not "simplify" this
 * into zeros — that is the edit that would make a future turn count wrong,
 * silently, with nothing here to catch it.
 */
function readTokenUsage(record: Record<string, unknown>): TokenSums | null {
  const message = record.message
  if (!isRecord(message)) return null
  const usage = message.usage
  if (!isRecord(usage)) return null

  return {
    input: getNumber(usage, 'input_tokens'),
    output: getNumber(usage, 'output_tokens'),
    cacheCreation: getNumber(usage, 'cache_creation_input_tokens'),
    cacheRead: getNumber(usage, 'cache_read_input_tokens'),
  }
}

// ---------------------------------------------------------------------------
// Walk + accumulate
// ---------------------------------------------------------------------------

interface JsonlFile {
  readonly path: string
  readonly relativeSegments: readonly string[]
  readonly depth: number
}

/**
 * Discovers every `.jsonl` file under `root`, own recursive walk (no import
 * from `corpus/walk.ts`). Directories are visited depth-first; every file
 * ending in `.jsonl` is reported at every depth — no `--full`-style gating,
 * matching the "find -type f equivalent" contract `filesSeen` promises.
 */
function discoverJsonlFiles(
  deps: Pick<VerifyIndependentDeps, 'listDir'>,
  dir: string,
  relativePrefix: readonly string[],
  out: JsonlFile[],
): void {
  const entries = deps.listDir(dir)
  for (const entry of entries) {
    const childRelative = [...relativePrefix, entry.name]
    const childPath = dir.endsWith('/') ? `${dir}${entry.name}` : `${dir}/${entry.name}`
    if (entry.isDirectory) {
      discoverJsonlFiles(deps, childPath, childRelative, out)
      continue
    }
    if (!entry.isFile || !entry.name.endsWith('.jsonl')) continue
    out.push({
      path: childPath,
      relativeSegments: childRelative,
      depth: deriveDepth(childRelative),
    })
  }
}

/**
 * Runs the full independent pass over `root` and returns every number the
 * verify checks need. See the module doc comment for the import discipline
 * this function's body is written under, and spec:339-348 for what each
 * output field is evidence for.
 *
 * Single pass per file: each file is read once, split into lines once, and
 * every line is `JSON.parse`d once — `jsonParsedLines`/`corruptLines` and the
 * human-prompt/token accumulation all fall out of that one parse per line, per
 * the module doc's "do not parse every line twice" performance note.
 */
export function runVerifyIndependent(
  deps: VerifyIndependentDeps,
  root: string,
): VerifyIndependentResult {
  const logger = deps.logger
  const files: JsonlFile[] = []
  discoverJsonlFiles(deps, root, [], files)

  const projectDirs = new Set<string>()
  let depth1UserRecords = 0
  const depth1HumanPromptUuids = new Set<string>()
  let inputSum = 0
  let outputSum = 0
  let cacheCreationSum = 0
  let cacheReadSum = 0
  let jsonParsedLines = 0
  let depth1JsonParsedLines = 0
  let corruptLines = 0
  const mutatedFiles: MutatedFile[] = []

  for (const file of files) {
    // A project dir is the first relative segment; recorded only for files
    // that actually exist below it, so a project directory with zero
    // `.jsonl` files is never counted — it never reaches the store's
    // `projects` table either (spec framing carried into this module's doc
    // comment on `VerifyIndependentResult.projects`).
    const project = file.relativeSegments[0]
    if (project !== undefined) projectDirs.add(project)

    // MUTATION DETECTION: stat before the read and again after. `fs.ts`'s
    // `readFileBytes` silently truncates on a concurrent shrink — `if
    // (bytesRead === 0) break` then returns a short buffer with no error —
    // so a corpus that mutates mid-run could make BOTH production and this
    // independent pass see the same truncated bytes and agree on a wrong,
    // undercounted answer. That correlated-error path is the one thing that
    // survives the "fs.ts is safe because it does no inference" argument,
    // and re-statting after the read is the only way to detect it: if size or
    // mtime moved between the two stats, the bytes just read cannot be
    // trusted, and the whole run must be reported invalid rather than pass
    // or fail (W3a's call, not this module's).
    const before = deps.statFile(file.path)
    const bytes = deps.readFileBytes(file.path)
    const after = deps.statFile(file.path)
    if (before.sizeBytes !== after.sizeBytes || before.mtimeMs !== after.mtimeMs) {
      mutatedFiles.push({ path: file.path, before, after })
      logger?.warn('file mutated during verify read', {
        path: file.path,
        sizeBefore: before.sizeBytes,
        sizeAfter: after.sizeBytes,
      })
    }

    const lines = splitIntoLines(bytes)
    for (const line of lines) {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        corruptLines += 1
        continue
      }
      jsonParsedLines += 1
      if (file.depth === 1) depth1JsonParsedLines += 1
      if (!isRecord(parsed)) continue

      const type = getString(parsed, 'type')

      if (type === 'assistant') {
        const usage = readTokenUsage(parsed)
        if (usage !== null) {
          inputSum += usage.input
          outputSum += usage.output
          cacheCreationSum += usage.cacheCreation
          cacheReadSum += usage.cacheRead
        }
        continue
      }

      // Prompt extraction never reads below depth 1 (spec:264, "Resolution").
      // A depth-3/5 subagent transcript can carry a record that looks exactly
      // like a real human prompt by every field the filter reads — see
      // `fixtures/corpus/nested-depths/.../agent-outer.jsonl`'s tripwire
      // record — so this depth check must run BEFORE the filter, not after,
      // or a correct filter reimplementation still leaks a subagent "prompt"
      // into the depth-1 result.
      if (file.depth !== 1) continue
      if (type !== 'user') continue

      // ORDER MATTERS, and for a reason that is easy to lose: the uuid guard
      // runs BEFORE `depth1UserRecords` is incremented, so a user record
      // carrying no `uuid` is counted by NEITHER side. That is not merely a
      // convenience for the `Set` below needing a key — it is what keeps this
      // denominator counting the same population production's does.
      //
      // Production's `totalUserRecords` is `SELECT count(*) FROM prompts`,
      // and a `prompts` row only exists for a record that passed the Zod
      // `UserRecord` schema, where `uuid` is REQUIRED. A uuid-less user
      // record therefore becomes a `schema-mismatch` anomaly upstream and
      // never reaches `prompts`. Counting it here would make verify's
      // denominator larger than production's over exactly those records.
      //
      // This is the one place this module deliberately MIRRORS a rule from
      // the Zod layer it is otherwise forbidden to import, and the mirroring
      // has to be named or it reads as an incidental consequence of needing
      // a Set key. Check 2 is `humanPrompts / depth1UserRecords`: inflating
      // only the denominator drags the rate DOWN toward the 2% floor, and
      // the resulting failure points at the filter, which would be correct.
      // A plausible wrong number with a misleading diagnosis attached —
      // precisely the class spec:335 exists to prevent.
      //
      // If `schema.ts` ever makes `uuid` optional on `UserRecord`, this
      // guard must move below the increment in the same commit.
      const uuid = getString(parsed, 'uuid')
      if (uuid === undefined) continue
      depth1UserRecords += 1

      const promptText = humanPromptTextIndependent(parsed)
      if (promptText !== null) depth1HumanPromptUuids.add(uuid)
    }
  }

  return {
    filesSeen: files.length,
    projects: projectDirs.size,
    depth1UserRecords,
    depth1HumanPromptUuids,
    tokenSums: {
      input: inputSum,
      output: outputSum,
      cacheCreation: cacheCreationSum,
      cacheRead: cacheReadSum,
    },
    jsonParsedLines,
    depth1JsonParsedLines,
    corruptLines,
    mutatedFiles,
  }
}
