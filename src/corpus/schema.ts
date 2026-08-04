import { z } from 'zod'

/**
 * Zod schemas for the JSONL record types Claude Code writes to
 * `~/.claude/projects/**`.
 *
 * Two rules govern every schema here, and both come from the same fact: the
 * corpus is untrusted and changes between Claude Code versions.
 *
 *  - `z.looseObject`, never `z.object` or `.strict()`. An unrecognised FIELD
 *    must not fail a record, for the identical reason `parseRecordType`
 *    below tolerates an unrecognised TYPE — ADR-0003 found seven record types
 *    absent from a spec written days earlier. A strict object would turn the
 *    next Claude Code release's new field into a mass rejection.
 *  - `safeParse`, never `parse`. Corpus bytes are Zone 1 (see
 *    `domain/errors.ts`): surprises are values, reported as `ScanAnomaly`,
 *    not exceptions. Only `src/corpus/normalize.ts` (Phase 2) decides what a
 *    rejection means for a session; this module only classifies.
 *
 * What is deliberately NOT here: the human-prompt filter. `humanPromptText`
 * lives in `corpus/text.ts` and takes structural fields, not a
 * Zod-inferred record — see that module's header for why the dependency
 * points one way. Schemas here produce something assignable to its
 * `PromptFields`; they never import it.
 */

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

/**
 * Message content is a string, or an array of content blocks. `z.unknown()`
 * per element, not a discriminated union of known block types: `text` is the
 * only shape this module or `corpus/text.ts` ever reads, and a `tool_use` or
 * `tool_result` block schema would need updating every time Claude Code adds
 * a tool-call shape for content this module discards regardless.
 */
const MessageContent = z.union([z.string(), z.array(z.unknown())])

/**
 * Timestamps observed in a 120-file sample are all `Z`-suffixed — ADR-0003 —
 * so `z.iso.datetime()` (UTC-only by default) is safe today. A non-`Z`
 * timestamp becomes an ordinary schema-mismatch anomaly, not a crash: see the
 * hostile-input fixture.
 */
const Timestamp = z.iso.datetime()

/**
 * The Claude Code version that wrote the record.
 *
 * Modeled on all four uuid-bearing types and nowhere else, which is exactly
 * where the corpus puts it: measured over 400 files, `version` is present on
 * 100% of `user`, `assistant`, `attachment`, and `system` records and on 0% of
 * every uuid-less annotation type. It is also constant within a file (0 of 400
 * files carried two values), which is what makes `sessions.cc_version` — a
 * single per-session column that has existed since 0001_init.sql — the right
 * home for it.
 *
 * `.optional()` despite that 100%, because the measurement is of today's
 * corpus and a field that appeared can also disappear. ADR-0003's whole thesis
 * is that this shape decays.
 */
const CcVersion = z.string().optional()

// ---------------------------------------------------------------------------
// The four uuid-bearing record types (ADR-0003: only these carry identity)
// ---------------------------------------------------------------------------

const UserRecord = z.looseObject({
  type: z.literal('user'),
  uuid: z.uuid(),
  parentUuid: z.uuid().nullable(),
  sessionId: z.string(),
  timestamp: Timestamp,
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  isSidechain: z.boolean().optional(),
  version: CcVersion,
  promptSource: z.string().optional(),
  origin: z.looseObject({ kind: z.string().optional() }).optional(),
  message: z.looseObject({
    role: z.literal('user'),
    content: MessageContent,
  }),
})
export type UserRecord = z.infer<typeof UserRecord>

/**
 * The four `usage` token fields, read from the TOP LEVEL only.
 *
 * `iterations` is deliberately absent from this schema, and it is a sibling of
 * these four rather than of `message` — it sits at `message.usage.iterations`,
 * INSIDE the object this schema describes. That placement is the whole reason
 * omitting it works: `looseObject` carries it through untouched and nothing
 * downstream can read what it was never handed.
 *
 * Figures are not restated here; ADR-0003 and its 2026-08-04 addendum are the
 * single source. An earlier version of this comment copied the sample's
 * numbers, and both went stale at once when the full corpus contradicted them
 * — including "zero have length >= 2", which is now known false. One number,
 * one place.
 *
 * Parsing `iterations` here would invite a caller to sum it "for
 * completeness". The fixture that pins the decision feeds top-level and
 * iterations DIFFERENT numbers so that regression is loud — and note that the
 * fixture originally placed its decoy at `message.iterations`, where
 * `toTokenUsage` could never see it, so the tripwire passed by construction
 * rather than by the code ignoring anything. A tripwire nobody re-measures is
 * a comment.
 */
const Usage = z.looseObject({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
})
export type Usage = z.infer<typeof Usage>

const AssistantRecord = z.looseObject({
  type: z.literal('assistant'),
  uuid: z.uuid(),
  parentUuid: z.uuid().nullable(),
  sessionId: z.string(),
  timestamp: Timestamp,
  isSidechain: z.boolean().optional(),
  version: CcVersion,
  message: z.looseObject({
    role: z.literal('assistant'),
    model: z.string(),
    usage: Usage,
  }),
})
export type AssistantRecord = z.infer<typeof AssistantRecord>

const AttachmentRecord = z.looseObject({
  type: z.literal('attachment'),
  uuid: z.uuid(),
  parentUuid: z.uuid().nullable(),
  sessionId: z.string(),
  timestamp: Timestamp.optional(),
  isSidechain: z.boolean().optional(),
  version: CcVersion,
})
export type AttachmentRecord = z.infer<typeof AttachmentRecord>

const SystemRecord = z.looseObject({
  type: z.literal('system'),
  uuid: z.uuid(),
  parentUuid: z.uuid().nullable(),
  sessionId: z.string(),
  timestamp: Timestamp.optional(),
  isSidechain: z.boolean().optional(),
  version: CcVersion,
})
export type SystemRecord = z.infer<typeof SystemRecord>

/** The four record types that carry a `uuid` and therefore a tree node. */
export const UUID_BEARING_TYPES = new Set(['user', 'assistant', 'attachment', 'system'])

// ---------------------------------------------------------------------------
// `last-prompt` — read only for `leafUuid`, never inserted as a tree node
// ---------------------------------------------------------------------------

/**
 * Two shapes coexist in the corpus: `{leafUuid, sessionId, type}` and
 * `{lastPrompt, leafUuid, sessionId, type}`. Both are valid; only `leafUuid`
 * is ever read, so `lastPrompt` is not modeled — `looseObject` carries it
 * through untouched for either shape without this schema needing to know
 * which one it is looking at.
 */
const LastPromptRecord = z.looseObject({
  type: z.literal('last-prompt'),
  leafUuid: z.uuid(),
  sessionId: z.string(),
})
export type LastPromptRecord = z.infer<typeof LastPromptRecord>

// ---------------------------------------------------------------------------
// The remaining no-uuid session-annotation types (ADR-0003's table + addendum)
// ---------------------------------------------------------------------------

/**
 * Session-level annotations carry no `uuid` and have no place in the
 * conversation tree — ADR-0003. They share the same minimal shape as far as
 * this module cares: a literal `type` tag, everything else passed through by
 * `looseObject`. Modeling each by hand would be one more place to keep a field
 * list in sync with a corpus this module explicitly does not read fields from;
 * a shared factory keeps the one thing that varies — the literal — as the only
 * per-type code.
 *
 * Deliberately uncounted, here and below: a list whose whole thesis is that it
 * decays should not carry a numeral that decays with it.
 */
function annotationSchema<T extends string>(type: T) {
  return z.looseObject({ type: z.literal(type) })
}

/**
 * `started` and `result` were added by the 2026-08-04 full-corpus pass, having
 * been absent from ADR-0003's 150-file sample. Both are uuid-less agent
 * annotations — `{agentId, key, type}` and `{agentId, key, result, type}`,
 * exhaustively — so `annotationSchema` accepts them with no special case.
 *
 * Modeling them was a choice, not a fix: unknown-type tolerance already
 * "worked", parsing them as `ok`/`unknown-type` and tallying them. But
 * `unknownTypeCounts` is the one place a genuinely new Claude Code type
 * announces itself, and 1,653 records per scan of types measured across the
 * entire corpus would bury that signal at roughly 1,653:1. Tolerance is for
 * surprises. A type present 1,653 times is not a surprise; it is a gap.
 */

const NO_UUID_TYPES = [
  'ai-title',
  'mode',
  'permission-mode',
  'queue-operation',
  'file-history-snapshot',
  'agent-name',
  'pr-link',
  'file-history-delta',
  'relocated',
  'worktree-state',
  'bridge-session',
  'frame-link',
  // ADR-0003 addendum, 2026-08-04. See the note above.
  'started',
  'result',
] as const

export type NoUuidRecordType = (typeof NO_UUID_TYPES)[number]

// Built with a typed reduce rather than `Object.fromEntries(...) as Record<...>`:
// the cast form does not typecheck here because TS widens the entries' key
// type to `string`, and a double-cast through `unknown` would hide a real
// mistake (a typo'd type literal producing a Record missing a member) behind
// a cast that always compiles. The reduce keeps the accumulator's type exact.
const NoUuidRecordSchemas = NO_UUID_TYPES.reduce<Record<NoUuidRecordType, z.ZodType>>(
  (schemas, type) => {
    schemas[type] = annotationSchema(type)
    return schemas
  },
  {} as Record<NoUuidRecordType, z.ZodType>,
)

/**
 * Every record type ADR-0003 measured, uuid-bearing and not, plus the two its
 * 150-file sample missed (ADR-0003 addendum, 2026-08-04).
 *
 * No count is stated on purpose — see the note above `annotationSchema`.
 */
export const KNOWN_RECORD_TYPES: ReadonlySet<string> = new Set([
  'user',
  'assistant',
  'attachment',
  'system',
  'last-prompt',
  ...NO_UUID_TYPES,
])

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * What became of one JSONL line.
 *
 * Three outcomes, not two — this is the type that lets a caller distinguish
 * JSON-parse failure from schema rejection, which the spec and ADR-0003 both
 * require: they have different causes (corrupt bytes vs. a shape Claude Code
 * changed) and different fixes, and collapsing them into one "failed" bucket
 * hides which one happened.
 *
 *  - `json-error`: the line was not valid JSON at all. `field` is always
 *    null — there is no record to point a field name at.
 *  - `schema-mismatch`: valid JSON, but it failed the schema for its `type`
 *    (or has no recognisable `type`). `field` names the first rejected
 *    field, dotted-path style (`message.role`), for `anomalies.field`.
 *  - `ok`: parsed and validated. `parsed` is exactly one of the record
 *    unions below, discriminated by `recordType`.
 */
export type ParsedLine =
  | { readonly outcome: 'json-error'; readonly detail: string }
  | { readonly outcome: 'schema-mismatch'; readonly field: string | null; readonly detail: string }
  | { readonly outcome: 'ok'; readonly recordType: string; readonly parsed: ParsedRecord }

export type ParsedRecord =
  | { readonly kind: 'user'; readonly record: UserRecord }
  | { readonly kind: 'assistant'; readonly record: AssistantRecord }
  | { readonly kind: 'attachment'; readonly record: AttachmentRecord }
  | { readonly kind: 'system'; readonly record: SystemRecord }
  | { readonly kind: 'last-prompt'; readonly record: LastPromptRecord }
  | {
      readonly kind: 'no-uuid'
      readonly recordType: NoUuidRecordType
      readonly record: Record<string, unknown>
    }
  | {
      readonly kind: 'unknown-type'
      readonly recordType: string
      readonly record: Record<string, unknown>
    }

/** Dotted-path field name from a Zod issue, for `anomalies.field`. */
function fieldPathOf(issue: z.core.$ZodIssue): string | null {
  if (issue.path.length === 0) return null
  return issue.path.map((segment) => String(segment)).join('.')
}

/**
 * Parses and validates one already-JSON-decoded line.
 *
 * Takes `unknown`, not a string: JSON decoding and schema validation are
 * split at the caller (`lines.ts` / the future `normalize.ts`) precisely so
 * this function's return type can distinguish the two failure modes. If this
 * function also called `JSON.parse`, a parse throw and a schema rejection
 * would both have to funnel through the same catch, reintroducing the
 * collapse the two-mode type exists to prevent.
 */
export function parseCorpusLine(value: unknown): ParsedLine {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { outcome: 'schema-mismatch', field: null, detail: 'line is not a JSON object' }
  }

  const record = value as Record<string, unknown>
  const type = record.type

  if (typeof type !== 'string') {
    return {
      outcome: 'schema-mismatch',
      field: 'type',
      detail: 'missing or non-string "type" field',
    }
  }

  switch (type) {
    case 'user': {
      const result = UserRecord.safeParse(record)
      if (!result.success) return schemaMismatch(result.error)
      return { outcome: 'ok', recordType: type, parsed: { kind: 'user', record: result.data } }
    }
    case 'assistant': {
      const result = AssistantRecord.safeParse(record)
      if (!result.success) return schemaMismatch(result.error)
      return { outcome: 'ok', recordType: type, parsed: { kind: 'assistant', record: result.data } }
    }
    case 'attachment': {
      const result = AttachmentRecord.safeParse(record)
      if (!result.success) return schemaMismatch(result.error)
      return {
        outcome: 'ok',
        recordType: type,
        parsed: { kind: 'attachment', record: result.data },
      }
    }
    case 'system': {
      const result = SystemRecord.safeParse(record)
      if (!result.success) return schemaMismatch(result.error)
      return { outcome: 'ok', recordType: type, parsed: { kind: 'system', record: result.data } }
    }
    case 'last-prompt': {
      const result = LastPromptRecord.safeParse(record)
      if (!result.success) return schemaMismatch(result.error)
      return {
        outcome: 'ok',
        recordType: type,
        parsed: { kind: 'last-prompt', record: result.data },
      }
    }
    default: {
      if (isNoUuidType(type)) {
        const schema = NoUuidRecordSchemas[type]
        const result = schema.safeParse(record)
        if (!result.success) return schemaMismatch(result.error)
        return {
          outcome: 'ok',
          recordType: type,
          parsed: {
            kind: 'no-uuid',
            recordType: type,
            record: result.data as Record<string, unknown>,
          },
        }
      }

      // Unknown-type tolerance (ADR-0003): a type this module has never seen
      // is ordinary corpus content, not an error. Counted per-type by
      // `corpus stats`, never fatal — Claude Code adds types between
      // versions and a hard failure here turns a routine upgrade into an
      // outage.
      return {
        outcome: 'ok',
        recordType: type,
        parsed: { kind: 'unknown-type', recordType: type, record },
      }
    }
  }
}

function isNoUuidType(type: string): type is NoUuidRecordType {
  return (NO_UUID_TYPES as readonly string[]).includes(type)
}

function schemaMismatch(error: z.ZodError): ParsedLine {
  const [firstIssue] = error.issues
  return {
    outcome: 'schema-mismatch',
    field: firstIssue ? fieldPathOf(firstIssue) : null,
    detail: error.issues.map((issue) => issue.message).join('; '),
  }
}
