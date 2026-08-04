#!/usr/bin/env node
/**
 * Copies non-TypeScript build assets into dist/.
 *
 * `tsc --build` emits only what it compiles. Migrations are .sql, so they are
 * invisible to it — and package.json `bin` points at dist/cli/index.js, which
 * means the shipped binary would start, open its database, look for its own
 * schema, and not find it.
 *
 * The failure is invisible to every existing gate: `pnpm ateam` runs from
 * src/ via --experimental-strip-types and works fine, and CI builds the binary
 * but never executes it. So this ran green for as long as nobody shipped.
 *
 * Fails loudly on an empty source directory rather than copying nothing and
 * exiting 0 — a silent no-op here reproduces exactly the bug it exists to fix.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

/** Each entry is copied from src/<from> to dist/<from>, non-recursively. */
const ASSETS = [{ from: join('store', 'migrations'), extension: '.sql' }]

let copied = 0

for (const { from, extension } of ASSETS) {
  const source = join(ROOT, 'src', from)
  const target = join(ROOT, 'dist', from)

  if (!existsSync(source)) {
    process.stderr.write(`copy-assets: missing source directory src/${from}\n`)
    process.exit(1)
  }

  const files = readdirSync(source).filter((name) => name.endsWith(extension))
  if (files.length === 0) {
    process.stderr.write(`copy-assets: no ${extension} files in src/${from}\n`)
    process.exit(1)
  }

  mkdirSync(target, { recursive: true })
  for (const file of files) {
    copyFileSync(join(source, file), join(target, file))
    copied += 1
  }
}

process.stderr.write(`copy-assets: ${String(copied)} file(s) copied to dist/\n`)
