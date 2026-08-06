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
    '  corpus verify [--stats-json <file>] [--snapshot-b <file>] [--source <path>] [--json]',
    '  label sample --n <count> --seed <int> --out <file> [--strategy <uniform|stratified>] [--no-store]',
    '  label review --label-set <id>',
    '  label machine-pass --in <file> --label-set <id> --model <name> [--transport <t>] [--out <file>] [--dry-run]',
    '  label report --label-set <id> [--in <file>] [--json]',
    '  label spotcheck draw --seed <int> --out <file> [--n-per-side <n>]',
    '  label spotcheck score --in <file> --answers <file> [--json]',
    '  fingerprint extract [--as-of <ISO date>]',
    '  report first-run [--blind] [--verify-refs] [--out <path>] [--json]',
  ].join('\n')
}

/** `corpus scan` usage, shown when its own arguments are malformed. */
export function scanUsage(): string {
  return [
    'usage: ateam corpus scan [--source <path>] [--since <ISO date>] [--full] [--concurrency <n>]',
    '                         [--manifest <file>]',
    '',
    '  --source        Corpus root. Defaults to ~/.claude/projects.',
    '  --since         Only files modified at or after this ISO date.',
    '  --full          Also parse subagent transcripts (depths 3 and 5).',
    '  --concurrency   Bounded file concurrency. Defaults to 8.',
    '  --manifest      Parse only the absolute paths listed in this file, one',
    '                  per line. Every file is still inventoried; this pins',
    '                  what gets PARSED so two scans read the same input while',
    '                  the corpus keeps growing.',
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

/**
 * `corpus verify` usage. Doubles as the message printed on the TTY guard
 * (`src/cli/corpus.ts`) when stdin is a terminal and no `--stats-json` was
 * given — the documented shape is `ateam corpus stats --json | ateam corpus
 * verify`, and a human who runs `corpus verify` bare with no pipe needs to see
 * that shape immediately rather than watch the process hang on stdin.
 */
export function verifyUsage(): string {
  return [
    'usage: ateam corpus verify [--stats-json <file>] [--snapshot-b <file>] [--source <path>] [--json]',
    '',
    '  Reads snapshot A from stdin by default:',
    '    ateam corpus stats --json | ateam corpus verify',
    '',
    '  --stats-json    Read snapshot A from this file instead of stdin.',
    '  --snapshot-b    A second corpus stats --json snapshot, for the double-scan-identity check.',
    '  --source        Corpus root for the independent pass. Defaults to ~/.claude/projects.',
    '  --json          Emit machine-readable JSON instead of a human-readable report.',
  ].join('\n')
}

/**
 * `label sample` usage.
 *
 * `--n`, `--seed`, and `--out` are all required — see `parseSampleArgs`'s doc
 * comment (app/args.ts) for why none of the three may silently default.
 */
export function sampleUsage(): string {
  return [
    'usage: ateam label sample --n <count> --seed <int> --out <file> [--strategy <uniform|stratified>] [--no-store]',
    '',
    '  --n           Number of prompts to draw. Required, positive integer.',
    '  --seed        RNG seed, an integer in [0, 2^32). Required.',
    '  --out         Path to write the serialized sample artifact. Required.',
    '                A sibling <out>.meta.json records the label set id.',
    '  --strategy    uniform (default) or stratified (by project).',
    '  --no-store    Do not record this draw as a label set in the store.',
  ].join('\n')
}

/**
 * `label review` usage.
 *
 * `--label-set` is the only flag — see `parseReviewArgs`'s doc comment
 * (`app/args.ts`) for why neither `--file` nor `--labeler` exist.
 */
export function reviewUsage(): string {
  return [
    'usage: ateam label review --label-set <id>',
    '',
    '  --label-set   Id of the label set to review. Required, positive integer.',
  ].join('\n')
}

/**
 * `label machine-pass` usage.
 *
 * `--in`, `--label-set`, and `--model` are all required — see
 * `parseMachinePassArgs`'s doc comment (`app/args.ts`) for why none of the
 * three may silently default.
 */
export function machinePassUsage(): string {
  return [
    'usage: ateam label machine-pass --in <file> --label-set <id> --model <name> [--transport <t>] [--out <file>] [--dry-run]',
    '',
    '  --in            Path to a serialized sample artifact. Required.',
    '  --label-set     Id of the label set this sample was drawn into. Required, positive integer.',
    '  --model         Model name to classify with. Required.',
    '  --transport     claude-cli (default), codex-cli, or anthropic-api.',
    '  --out           Path to write the full run record. Defaults to data/labels/machine-run.json.',
    '  --dry-run       Print item count and estimated cost; make zero classifier calls.',
  ].join('\n')
}

/**
 * `label report` usage.
 *
 * `--label-set` is required, `--in` is optional — see `parseReportArgs`'s doc
 * comment (`app/args.ts`) for why. No `--band` flag: the band path stays
 * pinned to `docs/protocols/criterion-4-band.json` — see
 * `REPORT_FLAG_SCHEMA`'s doc comment for why a flag here would defeat the
 * whole point of the gate.
 */
export function reportUsage(): string {
  return [
    'usage: ateam label report --label-set <id> [--in <file>] [--json]',
    '',
    '  --label-set   Id of the label set to report on. Required, positive integer.',
    '  --in          Path to the sample artifact this label set was drawn from. Optional —',
    '                when omitted, the committed sampleSha256 cannot be verified and the',
    '                sample-identity check reports indeterminate (exit 3), never a silent skip.',
    '  --json        Emit machine-readable JSON instead of a human-readable report.',
  ].join('\n')
}

/**
 * `label spotcheck draw` usage.
 *
 * `--seed` and `--out` are required — see `parseSpotcheckDrawArgs`'s doc
 * comment (`app/args.ts`) for why, and for why there is no unqualified
 * `--n` (criterion 2 fixes the count at 50-per-side; `--n-per-side` is the
 * one escape hatch, and it is optional).
 */
export function spotcheckDrawUsage(): string {
  return [
    'usage: ateam label spotcheck draw --seed <int> --out <file> [--n-per-side <n>]',
    '',
    '  --seed          RNG seed, an integer in [0, 2^32). Required.',
    '  --out           Path to write the serialized spotcheck artifact. Required.',
    '                  A sibling <out>.answers.json is written alongside it: the',
    '                  100 promptUuids in shuffled order, each with human: null,',
    '                  for the operator to fill in and hand to `label spotcheck score`.',
    '  --n-per-side    Accepted and rejected items to draw each. Defaults to 50.',
  ].join('\n')
}

/**
 * `label spotcheck score` usage.
 *
 * `--in` and `--answers` are both required — see `parseSpotcheckScoreArgs`'s
 * doc comment (`app/args.ts`) for why.
 */
export function spotcheckScoreUsage(): string {
  return [
    'usage: ateam label spotcheck score --in <file> --answers <file> [--json]',
    '',
    '  --in         Path to the spotcheck artifact `label spotcheck draw` wrote. Required.',
    '  --answers    Path to the judged answers file. Required. Refused if any item',
    '               still has human: null.',
    '  --json       Emit machine-readable JSON instead of a human-readable report.',
  ].join('\n')
}

/**
 * `fingerprint extract` usage.
 *
 * "Run extraction, write a new CoW revision. Never overwrites." is the
 * spec's own wording (docs/specs/m0-corpus-seed-fingerprint.md:86-88) —
 * quoted rather than paraphrased so this line and the spec cannot drift
 * apart on what the command promises.
 */
export function fingerprintExtractUsage(): string {
  return [
    'usage: ateam fingerprint extract [--as-of <ISO date>]',
    '',
    '  Run extraction, write a new CoW revision. Never overwrites.',
    '',
    '  --as-of   Only consider prompts at or before this instant (inclusive upper',
    '            bound). A date-only value (YYYY-MM-DD) means through the END of',
    '            that day (23:59:59.999 UTC), not the start — otherwise every',
    '            prompt from that day would be silently dropped. A full ISO',
    '            instant (with Z or a numeric offset) is normalized to canonical',
    '            UTC. Defaults to now.',
  ].join('\n')
}

/**
 * `report first-run` usage.
 *
 * Named `firstRunUsage`, not folded into `reportUsage` — that name is
 * already taken by `label report` above, and `src/app/report.ts` is that
 * command's module. Two distinct commands sharing one label would make
 * "report" ambiguous in exactly the place a reader needs it disambiguated.
 */
export function firstRunUsage(): string {
  return [
    'usage: ateam report first-run [--blind] [--verify-refs] [--out <path>] [--json]',
    '',
    '  --blind         Withhold evidence quotes, session ids, and falsifiedBy —',
    '                  the format the human scorer reads cold.',
    '  --verify-refs   Verify every emitted evidence ref against the source prompt',
    '                  text before rendering.',
    '  --out           Path to write the rendered artifact. Defaults to stdout.',
    '  --json          Emit machine-readable JSON instead of a human-readable report.',
  ].join('\n')
}
