#!/usr/bin/env node
/**
 * ateam CLI entry point.
 *
 * Deliberately thin: subcommands map 1:1 onto module calls, and this file
 * carries wiring only. If anything here grows past ~100 lines, logic has
 * leaked out of a module and should go back.
 */
import { parseArgs } from 'node:util'

const COMMANDS = ['corpus', 'label', 'fingerprint', 'report'] as const
type Command = (typeof COMMANDS)[number]

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value)
}

export function main(argv: readonly string[]): number {
  const { positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
  })

  const [command] = positionals
  if (command === undefined || !isCommand(command)) {
    process.stderr.write(`usage: ateam <${COMMANDS.join('|')}> ...\n`)
    return 2
  }

  process.stderr.write(`ateam: '${command}' is not implemented yet\n`)
  return 1
}

// Guarded so that importing `main` for a test does not run the CLI and set an
// exit code as a side effect of the import.
if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2))
}
