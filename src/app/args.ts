import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_CONCURRENCY, type ScanOptions } from '../domain/corpus.ts'
import { asLabelSetId, type LabelSetId } from '../domain/ids.ts'
import type { LogLevel } from '../domain/logging.ts'
import type { SampleStrategy } from '../domain/labels.ts'
import type { Runner, RunnerTransport } from '../llm/runner.ts'
import { UsageError } from './usage.ts'

/**
 * WHY `src/app/` exists at all.
 *
 * `src/cli/**` is excluded from vitest coverage (`vitest.config.ts:11`) and
 * the phase's issue caps CLI files at ~100 lines — the spec's structure table
 * says `cli/` is "command wiring; thin, no logic". So anything with a
 * decision in it cannot live in `src/cli/`: it would be untested by
 * construction. `src/corpus/` is also the wrong home, because it deliberately
 * does not know a store exists. `src/app/` is the use-case layer that
 * composes `corpus` + `store`; this module — argument parsing and validation
 * — is the first tenant, and Phase 3.2 (`corpus verify`) and 4E (`report`)
 * will need the same layer for the same reason.
 *
 * THE CENTRAL POINT of this file: ALL validation happens HERE, before any
 * store is opened and before `scanCorpus` is called. `scanCorpus`'s private
 * `shouldParse` (`normalize.ts:~871`) throws `FatalError('invariant-violation')`
 * on a bad `--since` from INSIDE the generator — correct as a defense, wrong
 * as the primary check, because by the time that throw fires a database is
 * already open and a run has already begun. A typo'd flag must be exit 2, not
 * exit 1, and the only way to guarantee that is to reject it before anything
 * with side effects has run. This file is that gate.
 */

/**
 * `parseArgs` throws a plain `TypeError` on an unknown option under
 * `strict: true`. This is a translation at a library boundary, not error
 * handling: node:util has no concept of `UsageError`, so the three lines
 * below are the entire seam between "node:util's exception" and "our exit
 * code".
 */
function runParseArgs<T extends Record<string, { readonly type: 'string' | 'boolean' }>>(
  args: readonly string[],
  options: T,
): ReturnType<typeof parseArgs<{ readonly strict: true; readonly options: T }>> {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: false })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

/**
 * `corpus scan`'s own flag schema — the single declaration `parseScanArgs`
 * validates against. Exported, not private, so `unit/app-args.test.ts` can
 * enumerate it directly rather than hand-maintaining a parallel list of flag
 * names that itself could drift from this one. `parseCliFlags` (below) does
 * NOT read this constant — see its doc comment for why it does not need to.
 */
export const SCAN_FLAG_SCHEMA = {
  source: { type: 'string' },
  since: { type: 'string' },
  full: { type: 'boolean' },
  concurrency: { type: 'string' },
  manifest: { type: 'string' },
} as const

/** `corpus stats`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc comment. */
export const STATS_FLAG_SCHEMA = {
  json: { type: 'boolean' },
} as const

/**
 * `corpus verify`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc comment.
 *
 * `--stats-json <file>` and `--snapshot-b <file>` read a snapshot from a FILE
 * instead of stdin — re-runnable evidence artifacts a human can save from one
 * `corpus stats --json` invocation and hand to `corpus verify` again later,
 * rather than having to keep the producing process alive on the other end of
 * a pipe. Snapshot A still defaults to stdin (the documented `ateam corpus
 * stats --json | ateam corpus verify` shape, spec:487) when `--stats-json` is
 * omitted; `--snapshot-b` has no pipe equivalent at all, since a single stdin
 * stream cannot carry two independent JSON documents.
 */
export const VERIFY_FLAG_SCHEMA = {
  'stats-json': { type: 'string' },
  'snapshot-b': { type: 'string' },
  source: { type: 'string' },
  json: { type: 'boolean' },
} as const

/**
 * The effective, validated options `corpus verify` runs with — everything
 * this module can determine from argv ALONE, before any I/O (reading stdin,
 * reading `--stats-json`'s file, walking `--source`) has happened. `src/cli`
 * owns turning `statsJsonFile`/`snapshotBFile` into actual bytes; this module
 * only validates that the FLAGS are well-formed.
 */
export interface VerifyOptions {
  readonly root: string
  readonly json: boolean
  readonly statsJsonFile: string | undefined
  readonly snapshotBFile: string | undefined
}

/**
 * Parses and validates `corpus verify` arguments.
 *
 * `--source` defaults exactly the way `parseScanArgs`'s does (same default,
 * same "not checked for existence here" boundary — see that function's doc
 * comment for why an unreadable root is `FatalError('io-failure')` at the
 * point of use, not a `UsageError` here). `--stats-json`/`--snapshot-b` are
 * validated only for FLAG well-formedness (a value was supplied); whether the
 * named file exists or is readable is I/O, and I/O belongs to the CLI, not
 * this pure argv parser.
 */
export function parseVerifyArgs(argv: readonly string[]): VerifyOptions {
  const { values } = runParseArgs(argv, VERIFY_FLAG_SCHEMA)

  // Resolved to absolute for the same reason `parseScanArgs` does it, and it
  // must stay in step with that one: verify's independent walk reconciles its
  // own file counts against a scan's, and the two roots have to denote the
  // same directory in the same form or check 7 could diverge over nothing more
  // than how the flag was typed.
  const root = resolve(values.source ?? join(homedir(), '.claude', 'projects'))

  return {
    root,
    json: values.json ?? false,
    statsJsonFile: values['stats-json'],
    snapshotBFile: values['snapshot-b'],
  }
}

/**
 * `parseScanArgs`'s result: the options `scanCorpus` consumes, plus the
 * manifest path the CLI must still load.
 *
 * `manifestPath` is deliberately NOT folded into `options`. `ScanOptions`
 * carries a resolved `ReadonlySet<string>` — the pinned paths themselves — so
 * that `scanCorpus` cannot be handed a filename it would have to read, which
 * would put filesystem access back inside the generator that the two-zone
 * strategy keeps it out of.
 */
export interface ScanArgs {
  readonly options: ScanOptions
  readonly manifestPath?: string
}

/**
 * Parses and validates `corpus scan` arguments into effective `ScanOptions`,
 * plus the `--manifest` PATH if one was given.
 *
 * The manifest's CONTENTS are not read here, and that split is the same
 * boundary `--source` observes: this module validates what argv alone can
 * settle, before any I/O. Reading the file belongs to `src/cli/corpus.ts`,
 * which can reach `corpus/fs.ts` — `node:fs` is barred here. So a malformed
 * flag is exit 2 ("you invoked this wrongly") while an unreadable manifest is
 * exit 1 ("it ran and failed"), which is the distinction exit 2 exists for.
 *
 * `--source` defaults to `~/.claude/projects` but is NOT checked for
 * existence here — that would require `node:fs`, which is blocked outside
 * `src/corpus/fs.ts`, and `scanCorpus` already throws
 * `FatalError('io-failure')` with a good message when the root is missing.
 * This is a deliberate boundary, not a gap: a MALFORMED argument (unparseable
 * `--since`, a non-integer `--concurrency`) is exit 2 — "you invoked this
 * wrongly" — while a WELL-FORMED path that happens not to exist is exit 1 —
 * "it ran and failed". Distinguishing those is the entire reason exit 2
 * exists (`domain/errors.ts:66-72`).
 */
export function parseScanArgs(argv: readonly string[]): ScanArgs {
  const { values } = runParseArgs(argv, SCAN_FLAG_SCHEMA)

  // RESOLVED TO ABSOLUTE, always. `walkCorpus` builds every `CorpusFile.path`
  // by joining onto this root, so a relative `--source` yields relative file
  // paths. `--manifest` entries are required to be absolute, so with a
  // relative root the two sides can never match and the scan reports
  // "N seen, 0 parsed" at exit 0 — byte-identical on rescan, i.e. a pinned
  // scan that silently pinned nothing reads exactly like determinism over an
  // empty corpus. Resolving here makes the comparison well-defined however
  // the flag was typed, and keeps `corpus verify`'s independent walk on the
  // same footing as the scan it reconciles against.
  const root = resolve(values.source ?? join(homedir(), '.claude', 'projects'))

  // Duplicated with normalize.ts's `shouldParse` deliberately: the
  // generator's `invariant` stays as the backstop for non-CLI callers (a
  // future SDK-style entry point that builds `ScanOptions` by hand), while
  // this check is what actually produces exit 2 for the CLI path. Removing
  // this and relying on the backstop would mean a typo surfaces as exit 1,
  // after a database has already been opened.
  if (values.since !== undefined && Number.isNaN(Date.parse(values.since))) {
    throw new UsageError(`--since is not a valid ISO date: ${values.since}`)
  }

  let concurrency = DEFAULT_CONCURRENCY
  if (values.concurrency !== undefined) {
    // parseArgs has no numeric option type, so `--concurrency` arrives as a
    // string and is parsed here. `Number.parseInt` alone accepts "2.5" (it
    // truncates) and "-1" (it's a valid integer, just not a valid pool size),
    // so both the integer-ness and the positivity are checked explicitly.
    const parsed = Number.parseInt(values.concurrency, 10)
    if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== values.concurrency.trim()) {
      throw new UsageError(`--concurrency must be a positive integer: ${values.concurrency}`)
    }
    concurrency = parsed
  }

  // exactOptionalPropertyTypes forbids `{ since: values.since }` here: its
  // type is `string | undefined`, but `ScanOptions.since` is `string?`, and
  // those are DIFFERENT types under this flag — the former can hold the key
  // with value `undefined`, the latter can only omit the key. A conditional
  // spread is what actually omits the key when `since` was not given, rather
  // than setting it to `undefined`.
  return {
    options: {
      root,
      parseSubagents: values.full ?? false,
      concurrency,
      ...(values.since !== undefined ? { since: values.since } : {}),
    },
    ...(values.manifest !== undefined ? { manifestPath: values.manifest } : {}),
  }
}

/**
 * Parses `corpus stats` arguments.
 *
 * `--json` is the only flag. It exists so a caller — including Phase 3.2's
 * `corpus verify` — can consume stats over a pipe rather than importing
 * `openStore` and calling `corpusStats()` directly. The spec (line 334)
 * requires `corpus verify` to give "every silently-wrong-able number a second
 * computation that shares no code with the production path"; a direct import
 * shares the entire query layer with the thing being checked, so `corpus
 * stats --json` piped into a second process is the only shape where "shares
 * no code" is literally true. This also follows an existing convention:
 * `LoggerOptions.json` at `domain/logging.ts:49`.
 */
export function parseStatsArgs(argv: readonly string[]): { readonly json: boolean } {
  const { values } = runParseArgs(argv, STATS_FLAG_SCHEMA)

  return { json: values.json ?? false }
}

/**
 * `label sample`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc comment.
 *
 * `--n`, `--seed`, and `--out` are all REQUIRED: a sample drawn with an
 * implicit size, an implicit seed, or written nowhere in particular is
 * exactly the kind of silently-different-each-time artifact criterion 3
 * exists to rule out. `--strategy` alone defaults, because 'uniform' is a
 * real, named choice rather than an absence of one.
 */
export const SAMPLE_FLAG_SCHEMA = {
  n: { type: 'string' },
  seed: { type: 'string' },
  out: { type: 'string' },
  strategy: { type: 'string' },
  'no-store': { type: 'boolean' },
} as const

/**
 * The effective, validated options `label sample` runs with — everything this
 * module can determine from argv alone, before any store opens or any bytes
 * are written. `src/cli/label.ts` owns turning `out` into an actual file
 * write and `noStore` into skipping `LabelApi.createSample`; this module only
 * validates that the FLAGS are well-formed.
 */
export interface SampleOptions {
  readonly n: number
  readonly seed: number
  readonly out: string
  readonly strategy: SampleStrategy
  readonly noStore: boolean
}

/**
 * Parses a required, positive-integer flag the same way `parseScanArgs`
 * parses `--concurrency`: `Number.parseInt` alone accepts "2.5" (truncates)
 * and "-1" (a valid integer, not a valid count), so integer-ness and sign are
 * both checked, and the `String(parsed) !== trimmed` round-trip catches
 * anything `parseInt` would silently truncate ("3abc", "3.0") that the
 * `Number.isInteger` check alone would not.
 */
function parsePositiveIntFlag(name: string, raw: string | undefined): number {
  if (raw === undefined) throw new UsageError(`--${name} is required`)
  const trimmed = raw.trim()
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== trimmed) {
    throw new UsageError(`--${name} must be a positive integer: ${raw}`)
  }
  return parsed
}

/**
 * Parses `--seed`, which follows `createRng`'s domain (`label/random.ts`)
 * rather than `parsePositiveIntFlag`'s: 0 is a valid seed (`splitmix32(0)` is
 * well-defined), and the generator forces every seed through `>>> 0`, so the
 * accepted range is `[0, 2^32)`, not "positive."
 */
function parseSeedFlag(raw: string | undefined): number {
  if (raw === undefined) throw new UsageError('--seed is required')
  const trimmed = raw.trim()
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= 2 ** 32 || String(parsed) !== trimmed) {
    throw new UsageError(`--seed must be an integer in [0, 2^32): ${raw}`)
  }
  return parsed
}

function parseStrategyFlag(raw: string | undefined): SampleStrategy {
  if (raw === undefined) return 'uniform'
  if (raw === 'uniform' || raw === 'stratified') return raw
  throw new UsageError(`--strategy must be one of uniform, stratified: ${raw}`)
}

/**
 * Parses and validates `label sample` arguments.
 *
 * ALL validation happens here, before `src/cli/label.ts` opens a store —
 * same discipline as `parseScanArgs`'s doc comment states for `corpus scan`.
 * A malformed `--n`/`--seed`/`--strategy` must be exit 2 with nothing open to
 * close, not a `FatalError` raised after a database file already exists on
 * disk.
 */
export function parseSampleArgs(argv: readonly string[]): SampleOptions {
  const { values } = runParseArgs(argv, SAMPLE_FLAG_SCHEMA)

  const n = parsePositiveIntFlag('n', values.n)
  const seed = parseSeedFlag(values.seed)
  const strategy = parseStrategyFlag(values.strategy)

  if (values.out === undefined) throw new UsageError('--out is required')

  return {
    n,
    seed,
    out: values.out,
    strategy,
    noStore: values['no-store'] ?? false,
  }
}

/**
 * `label review`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc comment.
 *
 * `--label-set` ONLY. Two flags this schema deliberately does NOT have:
 *
 *   - `--file`, against spec:80. `runSampleDraw` never sets `spec.id`
 *     (`app/sample.ts:59-65`), so a written sample artifact carries no id for
 *     a `--file` flag to read back — `serializeSample` DOES emit `spec.id`
 *     when present (`label/sample.ts:225-235`), so this is a gap in the
 *     PRODUCER, not the format; a future reader must not "fix" the
 *     serializer to compensate. Nor is content-matching (seed/n/strategy) a
 *     fallback: `label_sets` has no UNIQUE constraint on `(seed, n,
 *     strategy)` (`0001_init.sql:172-178`), and
 *     `tests/integration/label-cli.test.ts:181-198` PINS two same-seed draws
 *     under different ids as normal — guessing would silently split 200
 *     labels across two label sets.
 *   - `--labeler`. `ReviewOptions.labeler` is typed `'human'` LITERALLY
 *     (`src/label/review.ts:63`), and that literal type is the anti-anchoring
 *     guarantee that a hand-labeling session can never be pointed at a
 *     machine labeler by accident. A flag here would hole that guarantee from
 *     outside without touching `review.ts` itself.
 */
export const REVIEW_FLAG_SCHEMA = {
  'label-set': { type: 'string' },
} as const

/**
 * The effective, validated options `label review` runs with. `labelSetId` is
 * BRANDED HERE, at the parser, not left as a raw number for a later module to
 * brand: `asLabelSetId` is an assertion, not a validation (`domain/ids.ts:36-
 * 39`), so the positivity check that justifies trusting it must happen at the
 * same boundary that produces the brand. Splitting the check from the brand
 * would put the assertion in a module that never saw the raw flag.
 */
export interface ReviewCliOptions {
  readonly labelSetId: LabelSetId
}

/**
 * Parses and validates `label review` arguments.
 *
 * Reuses `parsePositiveIntFlag` — it takes the flag name as DATA, so no new
 * error strings are needed for this second caller. `label_sets.id` is an
 * `INTEGER PRIMARY KEY` (`0001_init.sql`), so SQLite rowids start at 1;
 * positive-int is the correct domain here, unlike `--seed` above, which
 * legitimately allows 0 and uses `parseSeedFlag` instead.
 */
export function parseReviewArgs(argv: readonly string[]): ReviewCliOptions {
  const { values } = runParseArgs(argv, REVIEW_FLAG_SCHEMA)

  const labelSetId = parsePositiveIntFlag('label-set', values['label-set'])

  return { labelSetId: asLabelSetId(labelSetId) }
}

/**
 * `label machine-pass`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc
 * comment.
 *
 * `--in`, `--label-set`, and `--model` are all REQUIRED, for the same reason
 * `label sample`'s `--n`/`--seed`/`--out` are: a machine pass over an
 * implicit file or an implicit model produces a band whose provenance cannot
 * be reconstructed, and criterion 4's whole point is that the band is
 * provably tied to ONE sample and ONE model. `--label-set` is required HERE
 * TOO, not only in `label review`: `runMachinePass` cannot obtain it from
 * `--in` (same "the artifact carries no id" reason as `REVIEW_FLAG_SCHEMA`'s
 * doc comment) — the committed band record must carry `labelSetId` to be
 * provably tied to this sample, and only a flag can supply it.
 *
 * `--transport` and `--out` both default, because each has a real, named
 * default choice rather than an absence of one — same reasoning as
 * `--strategy` in `SAMPLE_FLAG_SCHEMA`. `--dry-run` defaults to false.
 *
 * NO `--inspect-payload` flag. `runMachinePass`'s local `--dry-run` arm
 * already answers the question one would ask — it reports item count, source
 * path, sample digest, requested model and estimated cost, without touching a
 * classifier at all. A flag that additionally spawned one just to print a
 * payload would duplicate an answer this command already gives rather than
 * add one, and the payload itself is reviewable without any flag: it is
 * exactly the bytes of `--in`, which is what spec:400 means by "the set of
 * prompts sent is explicit and reviewable" (ateam-cim.44).
 */
export const MACHINE_PASS_FLAG_SCHEMA = {
  in: { type: 'string' },
  'label-set': { type: 'string' },
  transport: { type: 'string' },
  model: { type: 'string' },
  out: { type: 'string' },
  'dry-run': { type: 'boolean' },
} as const

/**
 * The path `label machine-pass` writes its full per-item run record to when
 * `--out` is not given. A defaulting flag keeps this path decision here, in
 * `args.ts`, where every other path decision in this file lives, rather than
 * hardcoding it inside `app/machine-pass.ts` — a module that is forbidden
 * from writing files itself (see that module's doc comment).
 */
export const DEFAULT_MACHINE_RUN_OUT = 'data/labels/machine-run.json'

/**
 * The effective, validated options `label machine-pass` runs with. `runner`
 * is built HERE, from `--transport` and `--model`, rather than left as two
 * loose fields for `app/machine-pass.ts` to assemble — assembling a `Runner`
 * is itself a flag-validation concern (an unknown transport is a `UsageError`
 * exactly like an unknown `--strategy`), so it belongs at this boundary.
 */
export interface MachinePassOptions {
  readonly in: string
  readonly labelSetId: LabelSetId
  readonly runner: Runner
  readonly out: string
  readonly dryRun: boolean
}

/**
 * Validates `--transport` against `RunnerTransport`, mirroring
 * `parseStrategyFlag`'s shape exactly: an omitted value defaults to the
 * project's first-shipped transport, and any other string is rejected by
 * name rather than silently coerced.
 */
function parseTransportFlag(raw: string | undefined): RunnerTransport {
  if (raw === undefined) return 'claude-cli'
  if (raw === 'claude-cli' || raw === 'codex-cli' || raw === 'anthropic-api') return raw
  throw new UsageError(`--transport must be one of claude-cli, codex-cli, anthropic-api: ${raw}`)
}

/**
 * Parses `--model`, trim-then-validate like `parsePositiveIntFlag` above.
 *
 * This is where a bad model string ENTERS and fans out to three consumers:
 * `Runner.model`, the in-memory labeler `machine:${modelRequested}`
 * (`app/machine-pass.ts:423`) that class balance is computed over and that
 * `machine-run.json` records — note machine-pass never writes to the `labels`
 * table — and `provenance.runner.modelRequested`. A
 * trailing space is a copy-paste artifact with exactly one sane reading, so
 * it is trimmed silently. Internal whitespace ("a b") is a different case —
 * there is no single sane reading of which model that names — so it is
 * rejected rather than guessed at, same as an empty value after trimming.
 * This is also what keeps `labeler` values written downstream honest against
 * `db.ts`'s `isLabeler` guard: a `machine:${string}` built from an untrimmed
 * or malformed model name is exactly the kind of write-path bug that guard
 * exists to catch on the READ side, and rejecting it here means it never gets
 * written in the first place.
 */
function parseModelFlag(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') throw new UsageError(`--model must not be empty: ${JSON.stringify(raw)}`)
  if (/\s/.test(trimmed)) {
    throw new UsageError(`--model must not contain internal whitespace: ${JSON.stringify(raw)}`)
  }
  return trimmed
}

/**
 * Parses and validates `label machine-pass` arguments.
 *
 * ALL validation happens here, before `src/cli/label.ts` reads `--in` or
 * `app/machine-pass.ts` invokes a classifier — same discipline as
 * `parseScanArgs`'s and `parseSampleArgs`'s doc comments state for their own
 * commands.
 */
export function parseMachinePassArgs(argv: readonly string[]): MachinePassOptions {
  const { values } = runParseArgs(argv, MACHINE_PASS_FLAG_SCHEMA)

  if (values.in === undefined) throw new UsageError('--in is required')
  const labelSetId = asLabelSetId(parsePositiveIntFlag('label-set', values['label-set']))
  if (values.model === undefined) throw new UsageError('--model is required')
  const model = parseModelFlag(values.model)

  const transport = parseTransportFlag(values.transport)

  // `Runner.maxConcurrency`/`timeoutMs` are optional and unset by any flag in
  // this iteration; exactOptionalPropertyTypes forbids assigning `undefined`
  // to them explicitly, so they are simply omitted rather than spread in —
  // see parseScanArgs's `since` handling above for the identical idiom
  // applied to a flag that IS sometimes present.
  const runner: Runner = {
    id: 'classifier-bulk',
    transport,
    model,
  }

  return {
    in: values.in,
    labelSetId,
    runner,
    out: values.out ?? DEFAULT_MACHINE_RUN_OUT,
    dryRun: values['dry-run'] ?? false,
  }
}

/**
 * `label report`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc comment.
 *
 * `--label-set` is REQUIRED, same reasoning as `REVIEW_FLAG_SCHEMA`'s: a
 * report over an implicit label set is not reproducible. `--in` is
 * OPTIONAL — see `parseReportArgs`'s doc comment for why (the cim.43 failure
 * mode: requiring a path be remembered across a multi-day labeling task).
 *
 * NO `--band` FLAG. `cli/label.ts:33-41`'s `BAND_OUT_PATH` comment already
 * states the reason: `docs/protocols/criterion-4-band.json` is the one path
 * `label machine-pass` writes the committed band to, and `label report` must
 * read that EXACT path back for criterion 4's pre-commitment to mean
 * anything. A `--band <file>` flag would let an operator point the gate at
 * an arbitrary file — including a hand-edited one that was never committed —
 * defeating the entire "the band's value is committed before the first hand
 * label" property this command exists to check.
 */
export const REPORT_FLAG_SCHEMA = {
  'label-set': { type: 'string' },
  in: { type: 'string' },
  json: { type: 'boolean' },
} as const

/**
 * The effective, validated options `label report` runs with. `labelSetId` is
 * branded here, at the parser — same discipline as `ReviewCliOptions`'s doc
 * comment states for `parseReviewArgs`.
 */
export interface ReportCliOptions {
  readonly labelSetId: LabelSetId
  readonly in: string | undefined
  readonly json: boolean
}

/**
 * Parses and validates `label report` arguments.
 *
 * ALL validation happens here, before `src/cli/label-report.ts` reads the
 * committed band, opens a store, or shells out to git — same discipline as
 * every other `parse*Args` function in this file.
 */
export function parseReportArgs(argv: readonly string[]): ReportCliOptions {
  const { values } = runParseArgs(argv, REPORT_FLAG_SCHEMA)

  const labelSetId = asLabelSetId(parsePositiveIntFlag('label-set', values['label-set']))

  return {
    labelSetId,
    in: values.in,
    json: values.json ?? false,
  }
}

/**
 * `label spotcheck draw`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc
 * comment.
 *
 * `--seed` and `--out` are REQUIRED, same reasoning as `SAMPLE_FLAG_SCHEMA`'s:
 * a draw with an implicit seed or written nowhere in particular is exactly
 * the kind of silently-different-each-time artifact criterion 3 exists to
 * rule out. NO `--n` FLAG: `bd ateam-59k.1`'s settled design fixes the count
 * at 50-per-side (`spec:427` derives the whole framing from n=50), so only
 * `--n-per-side` exists, and it is OPTIONAL — defaulting to 50 — because
 * exposing an unqualified `--n` would invite confusion with `label sample
 * --n`'s "total items drawn" meaning when this flag means "per side".
 */
export const SPOTCHECK_DRAW_FLAG_SCHEMA = {
  seed: { type: 'string' },
  out: { type: 'string' },
  'n-per-side': { type: 'string' },
} as const

export interface SpotcheckDrawCliOptions {
  readonly seed: number
  readonly out: string
  readonly nPerSide: number
}

const DEFAULT_SPOTCHECK_N_PER_SIDE = 50

/**
 * Parses and validates `label spotcheck draw` arguments.
 *
 * ALL validation happens here, before `src/cli/label-spotcheck.ts` opens a
 * store — same discipline as `parseSampleArgs`'s doc comment states for
 * `label sample`.
 */
export function parseSpotcheckDrawArgs(argv: readonly string[]): SpotcheckDrawCliOptions {
  const { values } = runParseArgs(argv, SPOTCHECK_DRAW_FLAG_SCHEMA)

  const seed = parseSeedFlag(values.seed)
  if (values.out === undefined) throw new UsageError('--out is required')
  const nPerSide =
    values['n-per-side'] === undefined
      ? DEFAULT_SPOTCHECK_N_PER_SIDE
      : parsePositiveIntFlag('n-per-side', values['n-per-side'])

  return { seed, out: values.out, nPerSide }
}

/**
 * `label spotcheck score`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc
 * comment.
 *
 * `--in` and `--answers` are both REQUIRED: scoring needs both the drawn
 * artifact (to confirm the answers file describes the same draw — see
 * `scoreSpotcheck`'s doc comment, `app/spotcheck.ts`) and the judged answers
 * themselves. `--json` mirrors `label report`'s flag of the same name.
 */
export const SPOTCHECK_SCORE_FLAG_SCHEMA = {
  in: { type: 'string' },
  answers: { type: 'string' },
  json: { type: 'boolean' },
} as const

export interface SpotcheckScoreCliOptions {
  readonly in: string
  readonly answers: string
  readonly json: boolean
}

/**
 * Parses and validates `label spotcheck score` arguments.
 *
 * ALL validation happens here, before `src/cli/label-spotcheck.ts` reads
 * either file — same discipline as every other `parse*Args` function in this
 * file.
 */
export function parseSpotcheckScoreArgs(argv: readonly string[]): SpotcheckScoreCliOptions {
  const { values } = runParseArgs(argv, SPOTCHECK_SCORE_FLAG_SCHEMA)

  if (values.in === undefined) throw new UsageError('--in is required')
  if (values.answers === undefined) throw new UsageError('--answers is required')

  return { in: values.in, answers: values.answers, json: values.json ?? false }
}

const DEFAULT_DB_PATH = 'data/ateam.db'
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const satisfies readonly LogLevel[]

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value)
}

/**
 * Pulls `--db` and `--log-level` out of argv for `corpus scan`/`corpus stats`
 * alike, leaving the remainder untouched for `parseScanArgs`/`parseStatsArgs`
 * to validate on their own strict terms.
 *
 * A separate function, not folded into those two: `--db` names where the
 * STORE lives and `--log-level` configures the CLI's logger, neither of which
 * `ScanOptions` or `{ json }` has any business carrying — those two types are
 * exactly what `scanCorpus`/`corpusStats` need, and widening them here would
 * make an unrelated caller (a future SDK-style entry point building
 * `ScanOptions` by hand) inherit CLI-only fields it cannot use.
 *
 * `tokens: true` under `strict: false` is what makes stripping exact: it
 * reports each option's argv index, so `--db`/`--log-level` are removed by
 * INDEX, from the ORIGINAL `argv` array — never by re-serializing `values` or
 * `positionals`. That distinction is what makes this function safe to stay
 * genuinely ignorant of every OTHER flag `corpus scan`/`corpus stats` accept
 * (`--source`, `--since`, `--full`, `--concurrency`, `--json` — none
 * declared below, deliberately, not merely omitted). `parseArgs` under
 * `strict: false` treats any option it was not told about as boolean, so
 * `--source /some/path` internally reports `{source: true}` plus a
 * POSITIONAL `/some/path` — but this function never reads `positionals` or
 * `values.source`. It only asks "does the ORIGINAL argv, filtered by the
 * indices `db`/`log-level` actually consumed, still contain `--source` and
 * `/some/path` adjacent and in order?" — and the answer is always yes,
 * regardless of how `strict: false` privately classified either token,
 * because nothing here ever reconstructs an argument list FROM `values` or
 * `positionals`. `rest` re-enters `parseScanArgs`/`parseStatsArgs`
 * unmodified from this function's point of view, and THEY declare `--source`
 * et al. under their own `strict: true` schema, where the same tokens parse
 * correctly the second time. (An earlier version of this function DID spread
 * `SCAN_FLAG_SCHEMA`/`STATS_FLAG_SCHEMA` into its own `options` on the theory
 * that omitting them was unsafe — measured and found not to change `rest` in
 * any case tried, including inline `--flag=value`, adjacent `--db`, and a
 * value starting with `-`; removed as unnecessary complexity that also
 * implied a coupling obligation — "declare every new flag here too" — that
 * does not actually exist. `unit/app-args.test.ts` pins the resulting
 * behavior directly: every scan/stats string flag's value survives
 * `parseCliFlags` well enough for its OWNING strict parser to accept it,
 * without this function needing to know that flag exists.)
 */
export function parseCliFlags(argv: readonly string[]): {
  readonly rest: readonly string[]
  readonly dbPath: string
  readonly logLevel: LogLevel
} {
  const { values, tokens } = parseArgs({
    args: [...argv],
    options: {
      db: { type: 'string' },
      'log-level': { type: 'string' },
    },
    strict: false,
    allowPositionals: true,
    tokens: true,
  })

  const consumed = new Set<number>()
  for (const token of tokens) {
    if (token.kind === 'option' && (token.name === 'db' || token.name === 'log-level')) {
      // `token.value` has THREE possible states here, not two: a string (a
      // real value was supplied, either inline `--db=x` or as the next
      // argument `--db x`), or `undefined` — which covers BOTH "no more argv
      // left" (`['--db']`) and "the next token is itself an option"
      // (`['--db', '--full']`, where `--full` starts with `-` and parseArgs
      // refuses to swallow it as `--db`'s value). Both undefined shapes are a
      // malformed invocation, not a value to fall back from — silently
      // defaulting `dbPath` here would mean a user who typed `--db` and
      // nothing else gets the DEFAULT database with no error, and
      // `['--db', '--full']` would drop `--full` on the floor with `--full`
      // then surviving into `rest` as an ordinary flag for the OTHER parser
      // to misinterpret. `strict: true` (parseScanArgs/parseStatsArgs) would
      // reject both as "argument is ambiguous"; this function must reject
      // them itself, because it is the one place required to stay
      // `strict: false` to remain value-blind to flags it does not own.
      if (typeof token.value !== 'string' || token.value.startsWith('-')) {
        throw new UsageError(`--${token.name} requires a value`)
      }
      consumed.add(token.index)
      // `token.index` is the FLAG's own argv position. When the value was
      // written as a separate argument (`--db x`, not `--db=x`), that value
      // occupies the NEXT argv slot and needs stripping too — `inlineValue`
      // is what tells the two shapes apart; only the two-argument form has an
      // extra index to remove.
      if (!token.inlineValue) {
        consumed.add(token.index + 1)
      }
    }
  }
  const rest = argv.filter((_arg, index) => !consumed.has(index))

  // `values.db`/`values['log-level']` are typed `string | boolean | undefined`
  // only because `values`'s type is shared across this schema's mixed
  // `string`/`boolean` options — the loop above already guarantees each is a
  // real STRING whenever present, since a bare or option-shadowed flag throws
  // before reaching here. `typeof` narrows that back down without an `as`;
  // adding a silent fallback instead (`typeof values.db === 'string' ? ... :
  // DEFAULT_DB_PATH`) would be dead defensive code hiding which check is
  // actually doing the work — the loop, not this line.
  const rawLevel = typeof values['log-level'] === 'string' ? values['log-level'] : undefined
  if (rawLevel !== undefined && !isLogLevel(rawLevel)) {
    throw new UsageError(`--log-level must be one of ${LOG_LEVELS.join(', ')}: ${rawLevel}`)
  }

  return {
    rest,
    dbPath: (typeof values.db === 'string' ? values.db : undefined) ?? DEFAULT_DB_PATH,
    logLevel: rawLevel ?? 'info',
  }
}

/**
 * `fingerprint extract`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc
 * comment. `--as-of` is the ONLY flag: see `parseFingerprintExtractArgs`'s
 * doc comment for the full validation contract it exists to enforce.
 */
export const FINGERPRINT_EXTRACT_FLAG_SCHEMA = {
  'as-of': { type: 'string' },
} as const

/**
 * The effective, validated options `fingerprint extract` runs with.
 *
 * `asOf` is the single clock read in the whole extraction path
 * (`ateam-cim.55`): `Date.now()`/`new Date()` are globals, so no
 * `no-restricted-imports` rule inside `src/fingerprint/**` can catch a stray
 * clock read there — the discipline that stands in for that missing lint
 * rule is that `asOf` arrives as a PARAMETER, threaded from this one call
 * site, and the pure zone never reads the clock itself. Every downstream
 * consumer receives this value rather than reading the clock, which is what
 * makes two extractions run with the same `--as-of` produce byte-identical
 * output.
 */
export interface FingerprintExtractOptions {
  /** Canonical ISO instant, always Z-suffixed, always exactly 24 chars. Inclusive UPPER bound. */
  readonly asOf: string
}

/**
 * Matches a bare `YYYY-MM-DD` date, structurally only — it does not rule out
 * a nonexistent calendar date like `2026-02-31` or `2026-13-01`; that is
 * `Number.isNaN(Date.parse(...))`'s job below, plus (for the specific case
 * `Date.parse` does not itself catch — see this file's `parseAsOfFlag` doc
 * comment) a Y/M/D round-trip check.
 */
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Matches a full ISO instant: `YYYY-MM-DDTHH:MM:SS`, an optional
 * fractional-seconds component of 1-3 digits, and a MANDATORY `Z` or
 * `±HH:MM` offset. The offset is mandatory deliberately — an offset-less
 * date-time string (`2026-08-01T00:00:00`) is exactly the `ateam-cim.13`
 * failure mode: ECMA-262 parses that shape as LOCAL time, so the same flag
 * value would mean a different instant on a machine in a different
 * timezone, and `corpus scan run twice produces identical row counts` would
 * hold on one machine but not across two.
 */
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/

const ACCEPTED_AS_OF_FORMATS =
  '--as-of must be YYYY-MM-DD or a full ISO instant YYYY-MM-DDTHH:MM:SS(.sss)(Z|±HH:MM)'

/**
 * Parses and validates `--as-of`, the fixed shape `ateam-cim.13` describes
 * for `--since`: this is the parser `--since` should have been, not a copy
 * of the bug. `--since` (`parseScanArgs`, above) gates with a bare
 * `Date.parse`, which accepts non-ISO input (`"March 5 2026"`, `"2026"`,
 * `"2026-8-6"`) and is timezone-ambiguous for offset-less date-time forms.
 * This function is deliberately NOT built the same way.
 *
 * THE NORMALIZATION CHAIN, and why it exists: the stored corpus timestamps
 * (`prompts.timestamp` et al.) are ALL exactly 24-char `Z`-suffixed UTC —
 * verified directly against the store (`select distinct length(timestamp)`
 * returns only 24; zero rows lack a `Z`), and enforced upstream by
 * `z.iso.datetime()` at the write boundary. Downstream, `asOf` is compared
 * against those stored values with a LEXICOGRAPHIC string `<=` (ISO-8601's
 * whole point is that lexicographic order equals chronological order, but
 * ONLY for strings in the same canonical form — a mix of forms, or a
 * non-canonical offset, breaks that property silently). So a `--as-of` value
 * that reached the comparison in whatever form the user typed it — a
 * date-only string, a non-Z offset, two vs. three fractional-second digits —
 * would compare wrongly against the canonical stored strings even when the
 * INSTANT it names is correct. Normalizing every accepted input to
 * `new Date(v).toISOString()` (always `Z`-suffixed, always exactly 24 chars,
 * always 3-digit milliseconds) is what makes the lexicographic compare
 * sound. This function is the only place that normalization needs to
 * happen, because every downstream consumer receives its output rather than
 * re-parsing the original flag text.
 *
 * VALIDATION ORDER matters: a strict regex runs BEFORE `Date.parse`, not
 * instead of it. The regex alone cannot catch a structurally-valid but
 * real-world-impossible date — `2026-13-01` passes `\d{4}-\d{2}-\d{2}`
 * structurally, and `2026-02-31` does too — so `Number.isNaN(Date.parse(v))`
 * runs second to catch those. `Date.parse('2026-13-01')` is `NaN`, so that
 * one is caught directly. `Date.parse('2026-02-31')` is NOT NaN, though —
 * measured in this Node runtime, it silently ROLLS OVER to
 * `2026-03-03T00:00:00.000Z`, the same overflow-into-next-month behavior
 * `Date` gives `new Date(2026, 1, 31)`. Neither the regex nor a bare
 * `Date.parse` rejects it, so the date-only branch additionally round-trips
 * the parsed instant's UTC year/month/day back against the digits the regex
 * itself captured; a mismatch means the input named a calendar date that
 * does not exist, and is rejected.
 *
 * A bare `--as-of` with no value, an empty string, and a whitespace-only
 * string are all `UsageError`, not a silent fall-through to "absent" — see
 * `parseFingerprintExtractArgs`'s own doc comment for why "absent" has a
 * different, deliberate meaning (the one clock read) that a mistyped flag
 * must never be silently routed into.
 */
function parseAsOfFlag(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new UsageError(`--as-of must not be empty: ${JSON.stringify(raw)}`)
  }

  const dateOnlyMatch = DATE_ONLY_RE.exec(trimmed)
  if (dateOnlyMatch !== null) {
    if (Number.isNaN(Date.parse(trimmed))) {
      throw new UsageError(`${ACCEPTED_AS_OF_FORMATS}: ${JSON.stringify(raw)}`)
    }
    // End-of-day, inclusive: "--as-of 2026-08-06" means "through the 6th".
    // Normalizing to START of day would silently drop every prompt from the
    // 6th itself out of an inclusive upper-bound comparison.
    const candidate = `${trimmed}T23:59:59.999Z`
    const parsed = new Date(candidate)
    const [, year, month, day] = dateOnlyMatch
    const roundTrips =
      String(parsed.getUTCFullYear()) === year &&
      String(parsed.getUTCMonth() + 1).padStart(2, '0') === month &&
      String(parsed.getUTCDate()).padStart(2, '0') === day
    if (!roundTrips) {
      // The case a bare Date.parse cannot catch: "2026-02-31" parses without
      // NaN but silently rolls over into March. Rejecting it here is what
      // `Number.isNaN(Date.parse(...))` alone does not do.
      throw new UsageError(`${ACCEPTED_AS_OF_FORMATS}: ${JSON.stringify(raw)}`)
    }
    return parsed.toISOString()
  }

  if (INSTANT_RE.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    // Canonicalizes the offset away: "+02:00" becomes "Z", "Z" with 1-2
    // fractional digits becomes exactly 3 — see this function's doc comment
    // for why the lexicographic compare downstream requires this.
    return new Date(trimmed).toISOString()
  }

  throw new UsageError(`${ACCEPTED_AS_OF_FORMATS}: ${JSON.stringify(raw)}`)
}

/**
 * Parses and validates `fingerprint extract` arguments.
 *
 * ALL validation happens here, before `src/fingerprint/**`'s extractor runs
 * or any store opens — same discipline as every other `parse*Args` function
 * in this file. `UsageError` here maps to exit code 2 at the CLI boundary,
 * same as everywhere else in this module.
 *
 * `--as-of` absent → `new Date().toISOString()`. This is the ONE clock read
 * in the whole extraction path — see `FingerprintExtractOptions`'s doc
 * comment for why that matters. An explicit `--as-of` never reaches this
 * branch; only "the flag was not given at all" does.
 */
export function parseFingerprintExtractArgs(argv: readonly string[]): FingerprintExtractOptions {
  const { values } = runParseArgs(argv, FINGERPRINT_EXTRACT_FLAG_SCHEMA)

  const asOf =
    values['as-of'] === undefined ? new Date().toISOString() : parseAsOfFlag(values['as-of'])

  return { asOf }
}

/**
 * `report first-run`'s own flag schema — see `SCAN_FLAG_SCHEMA`'s doc
 * comment.
 *
 * FLAGS THAT MUST NOT EXIST, per the `--band` precedent above
 * (`REPORT_FLAG_SCHEMA`'s doc comment) — each one would let an operator route
 * around a pre-committed part of the scoring protocol:
 *
 *   - `--revision <id>`: would let a better-scoring SUPERSEDED revision
 *     masquerade as "the first run". Input is always `RevisionStore.head()`.
 *   - `--categories <list>`: dropping a category is protocol bucket (c)
 *     (report-scoring.md:88) and requires an ADR, not a flag — a filter here
 *     would be a gate-renegotiation device disguised as an operator
 *     convenience.
 *   - `--in` / `--claims-file`: input is the store, never a file — there is
 *     no path a "first run" report can validly be read from except the head
 *     revision.
 *   - `--decoy-seed`: a flag whose honest value cannot exist yet. Decoys are
 *     deferred to H3 (protocol amendment 1); `ScorableReport.decoySeed` is not
 *     constructed at H2 at all (RULING 1, `app/first-run.ts`'s doc comment).
 */
export const FIRST_RUN_FLAG_SCHEMA = {
  blind: { type: 'boolean' },
  'verify-refs': { type: 'boolean' },
  out: { type: 'string' },
  json: { type: 'boolean' },
} as const

/**
 * The effective, validated options `report first-run` runs with.
 *
 * `out` stays `string | undefined` rather than defaulting to stdout here —
 * `src/cli/first-run.ts` decides between `process.stdout.write` and
 * `writeArtifactFile` from the presence of this field, the same split
 * `SampleDrawOptions`/`SampleMeta` observes between "what was requested" and
 * "how the CLI executes it".
 */
export interface FirstRunOptions {
  readonly blind: boolean
  readonly verifyRefs: boolean
  readonly out: string | undefined
  readonly json: boolean
}

/**
 * Parses and validates `report first-run` arguments.
 *
 * ALL validation happens here, before `src/cli/first-run.ts` opens a store —
 * same discipline as every other `parse*Args` function in this file.
 *
 * `--json` with `--out` is a `UsageError`: the artifact `report score` (H3)
 * parses is the checkbox sheet (`first-run-render.ts`'s `VERDICTS`/
 * `checkboxLine` grammar), and JSON sitting where a scoring sheet belongs is
 * a trap for that parser and for the human expected to hand-check boxes in
 * it. `--json` to stdout (piped, inspected, diffed) is fine; `--json --out`
 * is refused before any store opens, per RULING on flags that must not exist.
 */
export function parseFirstRunArgs(argv: readonly string[]): FirstRunOptions {
  const { values } = runParseArgs(argv, FIRST_RUN_FLAG_SCHEMA)

  const json = values.json ?? false
  if (json && values.out !== undefined) {
    throw new UsageError(
      '--json with --out is not allowed: --out writes the checkbox scoring sheet ' +
        '`report score` (H3) parses, and JSON there would be unparsable by it.',
    )
  }

  return {
    blind: values.blind ?? false,
    verifyRefs: values['verify-refs'] ?? false,
    out: values.out,
    json,
  }
}
