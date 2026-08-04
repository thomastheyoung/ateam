#!/usr/bin/env node
/**
 * Migration numbering check.
 *
 * Migrations are forward-only and numbered. With five agents working in
 * parallel, two branches can each add `0002_*.sql` and both merge cleanly —
 * git sees different filenames, so there is no conflict to resolve. The result
 * applies in a different order depending on who ran what first, which is the
 * kind of divergence that surfaces as an unreproducible bug weeks later.
 *
 * So: numbers must be unique, contiguous from 0001, and each file matches
 * `NNNN_snake_case.sql`.
 */

import { readdirSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const MIGRATIONS_DIR = resolve(import.meta.dirname, '..', 'src', 'store', 'migrations')
const NAME = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/

if (!existsSync(MIGRATIONS_DIR)) {
  process.stderr.write('check-migrations: no migrations directory yet\n')
  process.exit(0)
}

const files = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()

const problems = []
const seen = new Map()

for (const file of files) {
  const match = NAME.exec(file)
  if (match === null) {
    problems.push(`${file}: expected NNNN_snake_case.sql`)
    continue
  }

  const number = match[1]
  if (number === undefined) continue

  const previous = seen.get(number)
  if (previous !== undefined) {
    problems.push(
      `${file}: number ${number} already used by ${previous} — two branches added the same migration number, and git merged both without a conflict`,
    )
    continue
  }
  seen.set(number, file)
}

const numbers = [...seen.keys()].map(Number).sort((a, b) => a - b)
numbers.forEach((value, index) => {
  const expected = index + 1
  if (value !== expected) {
    problems.push(
      `numbering gap: expected ${String(expected).padStart(4, '0')}, found ${String(value).padStart(4, '0')}`,
    )
  }
})

if (problems.length > 0) {
  process.stderr.write('\nmigration numbering:\n\n')
  for (const problem of problems) process.stderr.write(`  - ${problem}\n`)
  process.stderr.write(`\nDirectory: ${join('src', 'store', 'migrations')}\n\n`)
  process.exit(1)
}

process.stderr.write(`check-migrations: ${String(files.length)} migration(s) OK\n`)
