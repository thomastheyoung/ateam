#!/usr/bin/env node
/**
 * ateam CLI entry point.
 *
 * Deliberately thin: subcommands map 1:1 onto module calls, and this file
 * carries wiring only. If anything here grows past ~100 lines, logic has
 * leaked out of a module and should go back.
 */
import { EXIT_FATAL, EXIT_USAGE, isFatalError } from '../domain/errors.ts'
import { UsageError, usageText } from '../app/usage.ts'
import { runCorpus } from './corpus.ts'
import { runLabel } from './label.ts'
import { runFingerprint } from './fingerprint.ts'
import { runReport } from './first-run.ts'

const COMMANDS = ['corpus', 'label', 'fingerprint', 'report'] as const
type Command = (typeof COMMANDS)[number]

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value)
}

export async function main(argv: readonly string[]): Promise<number> {
  // Only the FIRST token is read here, and read as a plain array access, not
  // through `parseArgs`'s `positionals` — `parseArgs` with no `options`
  // schema treats every flag as boolean (see `parseCliFlags`'s doc comment in
  // app/args.ts for the mechanism), which would fold a subcommand's OWN flag
  // values (`--source /some/path`) into `positionals` as stray entries and
  // corrupt the argv this hands to `runCorpus`. Command dispatch needs only
  // `argv[0]`; every flag belongs to the subcommand and must reach it intact.
  const [command, ...rest] = argv
  // Bare/unknown invocation returns EXIT_USAGE BEFORE the try block below —
  // no store is opened and nothing is awaited on this path. CI's "Built CLI
  // starts" step (.github/workflows/verify.yml) runs `node dist/cli/index.js`
  // with no arguments and asserts exit 2 exactly; this branch is what
  // guarantees that assertion never depends on store or filesystem state.
  if (command === undefined || !isCommand(command)) {
    process.stderr.write(`${usageText()}\n`)
    return EXIT_USAGE
  }

  try {
    switch (command) {
      case 'corpus':
        return await runCorpus(rest)
      case 'label':
        return await runLabel(rest)
      case 'fingerprint':
        return await runFingerprint(rest)
      case 'report':
        return await runReport(rest)
      default: {
        // `isCommand` has already narrowed `command` to `Command`, and every
        // member of `COMMANDS` has its own `case` above — so this is
        // unreachable, not a fallback. Typed as `never` so adding a fifth
        // command to `COMMANDS` without adding its `case` here is a compile
        // error, not a command that silently falls through to "not
        // implemented yet".
        const exhaustive: never = command
        throw new Error(`Unhandled command: ${String(exhaustive)}`)
      }
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`)
      return EXIT_USAGE
    }
    if (isFatalError(error)) {
      process.stderr.write(`${error.code}: ${error.message}\n`)
      return EXIT_FATAL
    }
    // Anything else is a bug, not a modeled failure: rethrow so Node prints
    // the stack. Collapsing it to `code: message` here would make an
    // unrecognised exception undiagnosable.
    throw error
  }
}

// Guarded so that importing `main` for a test does not run the CLI and set an
// exit code as a side effect of the import.
if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
