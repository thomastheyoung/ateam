import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_CONCURRENCY, type ScanOptions } from '../domain/corpus.ts'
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
 * Parses and validates `corpus scan` arguments into effective `ScanOptions`.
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
export function parseScanArgs(argv: readonly string[]): ScanOptions {
  const { values } = runParseArgs(argv, {
    source: { type: 'string' },
    since: { type: 'string' },
    full: { type: 'boolean' },
    concurrency: { type: 'string' },
  })

  const root = values.source ?? join(homedir(), '.claude', 'projects')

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
    root,
    parseSubagents: values.full ?? false,
    concurrency,
    ...(values.since !== undefined ? { since: values.since } : {}),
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
  const { values } = runParseArgs(argv, {
    json: { type: 'boolean' },
  })

  return { json: values.json ?? false }
}
