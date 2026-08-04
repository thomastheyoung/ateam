#!/usr/bin/env node
/**
 * Regenerates fixtures/golden/ from fixtures/corpus/.
 *
 * The input directory is HARDCODED and takes no argument. That is the point of
 * the script, not an omission: a `--source` flag would let someone regenerate
 * goldens from ~/.claude/projects, committing the author's real prompts into a
 * public repo as "expected output". The privacy guard exempts fixtures/ from
 * its corpus-data rules precisely because fixtures are supposed to be
 * hand-authored, so that path has no second line of defence.
 *
 * Goldens are committed JSON files rather than inline snapshots so that a
 * normalizer change which alters output must alter a golden in the same
 * commit — which makes the change reviewable in the diff instead of being
 * absorbed by a snapshot rewrite nobody reads.
 *
 * The normalizer arrives in Phase 2. Until then this script validates its
 * inputs and refuses to produce a vacuous result; it does not yet write.
 */

import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const CORPUS_DIR = resolve(ROOT, 'fixtures', 'corpus')
const GOLDEN_DIR = resolve(ROOT, 'fixtures', 'golden')

if (process.argv.length > 2) {
  process.stderr.write(
    'golden:update takes no arguments — the input is fixtures/corpus/ by design.\n' +
      'A configurable source would allow regenerating goldens from the real corpus.\n',
  )
  process.exit(2)
}

if (!existsSync(CORPUS_DIR)) {
  process.stderr.write('golden:update: fixtures/corpus/ does not exist\n')
  process.exit(1)
}

const inputs = readdirSync(CORPUS_DIR, { recursive: true }).filter(
  (name) => typeof name === 'string' && name.endsWith('.jsonl'),
)

// An empty input set must be an error, never a quiet success. Writing zero
// goldens would make "every golden matches" true by vacuity, and the suite
// would report green while asserting nothing at all.
if (inputs.length === 0) {
  process.stderr.write('golden:update: no .jsonl fixtures found in fixtures/corpus/\n')
  process.exit(1)
}

process.stderr.write(`golden:update: ${String(inputs.length)} fixture(s) found\n`)
process.stderr.write(
  `golden:update: the normalizer lands in Phase 2 (ateam-ktc); nothing written to ${GOLDEN_DIR}\n`,
)
