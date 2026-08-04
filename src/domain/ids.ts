/**
 * Branded identifiers.
 *
 * Five modules pass ids across boundaries and every one is a string or a
 * number underneath. Branding turns "passed a session id where a record uuid
 * was expected" from a runtime mystery into a compile error — worth having
 * when the ids in question are opaque UUIDs that look alike in a debugger.
 *
 * The brand exists only in the type system; at runtime these are plain
 * strings and numbers, so they serialize, compare, and index normally.
 */

declare const brand: unique symbol

type Brand<T, B extends string> = T & { readonly [brand]: B }

/** A Claude Code session. Always equal to the transcript file's basename. */
export type SessionId = Brand<string, 'SessionId'>

/** A record's `uuid`. Only user, assistant, attachment and system records have one. */
export type RecordUuid = Brand<string, 'RecordUuid'>

/** An encoded project directory name, e.g. `-Users-tlj-local-ateam`. */
export type ProjectDir = Brand<string, 'ProjectDir'>

/** Primary key of a `scan_runs` row. */
export type ScanRunId = Brand<number, 'ScanRunId'>

/** Primary key of a `fingerprint_revisions` row. */
export type RevisionId = Brand<number, 'RevisionId'>

/** Primary key of a `label_sets` row. */
export type LabelSetId = Brand<number, 'LabelSetId'>

/**
 * Constructors. These are assertions, not validations — the caller is stating
 * that a string came from the right place. They exist so that the cast happens
 * at a named boundary rather than being scattered as `as SessionId` through
 * the codebase, which makes the boundaries greppable.
 */
export const asSessionId = (value: string): SessionId => value as SessionId
export const asRecordUuid = (value: string): RecordUuid => value as RecordUuid
export const asProjectDir = (value: string): ProjectDir => value as ProjectDir
export const asScanRunId = (value: number): ScanRunId => value as ScanRunId
export const asRevisionId = (value: number): RevisionId => value as RevisionId
export const asLabelSetId = (value: number): LabelSetId => value as LabelSetId
