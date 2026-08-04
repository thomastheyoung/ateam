/**
 * `UsageError`, and the text shown when a command is invoked wrongly.
 *
 * This is NOT a `FatalError`. `FatalCode`'s members (see `domain/errors.ts`)
 * are each "an invariant WE control has broken" — a hash mismatch, a failed
 * migration, our own schema rejecting our own JSON. A typo'd flag is neither
 * our invariant nor broken: it is a well-formed request to fail before any of
 * our machinery runs. `errors.ts:66-72` explains why exit code 2 exists
 * separately from 1 — "so a caller can distinguish 'you invoked this wrongly'
 * from 'it ran and failed'" — and `UsageError` is the type that carries a
 * command to that exit code rather than to `FatalError`'s exit 1.
 */

export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

/** Top-level command list, shown when no command or an unknown one is given. */
export function usageText(): string {
  return [
    'usage: ateam <corpus|label|fingerprint|report> ...',
    '',
    '  corpus scan [--source <path>] [--since <ISO date>] [--full]',
    '  corpus stats [--json]',
  ].join('\n')
}

/** `corpus scan` usage, shown when its own arguments are malformed. */
export function scanUsage(): string {
  return [
    'usage: ateam corpus scan [--source <path>] [--since <ISO date>] [--full] [--concurrency <n>]',
    '',
    '  --source        Corpus root. Defaults to ~/.claude/projects.',
    '  --since         Only files modified at or after this ISO date.',
    '  --full          Also parse subagent transcripts (depths 3 and 5).',
    '  --concurrency   Bounded file concurrency. Defaults to 8.',
  ].join('\n')
}

/**
 * `corpus stats` usage. `--json` is documented here; the flag exists so a
 * caller can pipe machine-readable stats to `corpus verify` (Phase 3.2)
 * without importing the store's query layer directly — see
 * `buildArgsJson`'s neighbor, `parseStatsArgs`, for the fuller rationale.
 */
export function statsUsage(): string {
  return [
    'usage: ateam corpus stats [--json]',
    '',
    '  --json   Emit machine-readable JSON instead of a human-readable table.',
  ].join('\n')
}
