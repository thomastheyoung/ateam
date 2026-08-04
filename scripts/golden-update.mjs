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
 * FORMAT: 2-space pretty-printed JSON, read back with `JSON.parse` and
 * compared with Vitest's `toEqual` (see tests/integration/golden-bundles.test.ts).
 * Deliberately NOT `canonicalJson` (src/domain/canonical.ts) — that emits no
 * whitespace at all, so a diff would be one unreviewable line, defeating the
 * stated reason goldens are committed files in the first place (spec, "holds
 * expected normalizer output as committed JSON... makes the change reviewable
 * in the diff"). `canonicalJson` exists for CoW byte-identity, a different
 * problem with a different correctness requirement. `toEqual` compares parsed
 * structures, so key order and incidental whitespace can never cause a false
 * failure — right for a review artifact, wrong for byte-identity hashing.
 *
 * WHAT GETS ELIDED, and why — `SessionBundle.file` is a `CorpusFile`
 * (domain/corpus.ts) with two fields that cannot survive into a committed
 * golden:
 *
 *   - `file.path` is filesystem-absolute (`resolve()`d against this script's
 *     own location). Rewritten to repo-root-relative, forward-slash, so the
 *     golden matches after a clone to any path and on Windows. The same
 *     rewrite applies to every `ScanAnomaly.file`, which also carries the
 *     absolute path `normalizeFile` was given.
 *   - `file.mtimeMs` is the filesystem's mtime for the fixture file, which
 *     changes on every checkout/clone/`touch` and has no relationship to the
 *     fixture's CONTENT. Included, it would make the second acceptance
 *     criterion ("running it a second time is a no-op") false on any machine
 *     whose filesystem timestamps drift by even a millisecond between runs.
 *     Dropped entirely rather than replaced with a placeholder, because a
 *     normalizer bug can never touch this field either way — nothing here is
 *     "protected" by keeping a fake value around.
 *
 * `sizeBytes` is kept: it is a function of the fixture's committed bytes, so
 * it is exactly as reproducible as the fixture itself.
 *
 * `ScanSummary.elapsedMs` does not appear here at all — this script serializes
 * per-file `SessionBundle`s, never a `ScanSummary` — but is called out because
 * it is the other obviously-nondeterministic field in this area of the domain
 * and the same reasoning (elide, don't fake) would apply if a future golden
 * ever covered a full scan summary.
 *
 * NAMING: existing schema-layer goldens (tests/integration/fixtures.test.ts)
 * use `<fixture-stem>.parsed.json`. Normalizer goldens use a DIFFERENT
 * suffix, `<fixture-stem>.bundle.json`, so the two families can never collide
 * even though they are both written to fixtures/golden/ from the same fixture
 * stems.
 *
 * COVERAGE: every `*.jsonl` found anywhere under fixtures/corpus/, including
 * fixtures/corpus/nested-depths/**. Excluding the nested-depths files would
 * need EXTRA filtering code on top of the recursive discovery this script
 * already does for the input-validation step below, to throw away fixtures
 * that are exactly as hand-built and normalizer-relevant as the flat ones —
 * they are the only fixtures that exercise depth-3/5 `isSidechain` and
 * `parentSessionId` derivation. There is no depth-1-only carve-out here: this
 * script goldens `normalizeFile`'s output for a file, and `normalizeFile`
 * does not know or care what depth its caller found the file at.
 *
 * CorpusFile CONSTRUCTION: nested-depths/ is a miniature `~/.claude/projects/`
 * tree (a `-home-fixture-proj` "project" directory containing a depth-1
 * session and its depth-3/5 subagent transcripts), built specifically so
 * `walkCorpus` can compute real depth/kind/parentSessionId for it exactly as
 * production does — see tests/integration/fixtures.test.ts's depth-3/depth-5
 * tests, which already walk it the same way. The 13 flat fixtures directly
 * under fixtures/corpus/ are NOT such a tree: walking fixtures/corpus/ itself
 * as a projects-root would treat each flat fixture's own filename as a
 * "project directory" and every flat fixture as depth 0 / kind "subagent" —
 * both wrong, and neither is what any flat fixture was authored to mean (each
 * models one standalone depth-1 session transcript, per fixtures.test.ts's
 * treatment of them). So this script walks nested-depths/ on its own to get
 * real depth/parentSessionId derivation, and synthesizes a depth-1
 * CorpusFile for each flat fixture directly.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { asProjectDir } from '../src/domain/ids.ts'
import { readFileBytes } from '../src/corpus/fs.ts'
import { normalizeFile } from '../src/corpus/normalize.ts'
import { walkCorpus } from '../src/corpus/walk.ts'

const ROOT = resolve(import.meta.dirname, '..')
const CORPUS_DIR = resolve(ROOT, 'fixtures', 'corpus')
const NESTED_DEPTHS_DIR = resolve(CORPUS_DIR, 'nested-depths')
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

/** Repo-root-relative, forward-slash path — see the module doc's WHAT GETS ELIDED. */
function repoRelative(absolutePath) {
  return relative(ROOT, absolutePath).split(sep).join('/')
}

/**
 * Strips the two machine/filesystem-dependent fields from a `CorpusFile`
 * (`path`, `mtimeMs`) and rewrites every `ScanAnomaly.file` the same way, so
 * the golden is reproducible across machines and across repeated runs on the
 * same machine. See the module doc comment for the full reasoning.
 */
function toGoldenBundle(bundle) {
  const { file, ...rest } = bundle
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to exclude it, see the doc comment above
  const { mtimeMs, path, ...fileRest } = file
  return {
    file: { ...fileRest, path: repoRelative(path) },
    ...rest,
    anomalies: rest.anomalies.map((anomaly) => ({
      ...anomaly,
      file: repoRelative(anomaly.file),
    })),
  }
}

/**
 * Builds the `CorpusFile` for one of the 13 flat fixtures. These model
 * standalone depth-1 session transcripts — see the module doc's CorpusFile
 * CONSTRUCTION section for why they are not walked the way nested-depths/ is.
 */
function flatCorpusFile(absolutePath) {
  const bytes = readFileBytes(absolutePath)
  return {
    path: absolutePath,
    projectDir: asProjectDir('fixtures-corpus'),
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: bytes.length,
    mtimeMs: 0, // elided in toGoldenBundle; the real value is irrelevant here
    bytes,
  }
}

/** Every `.jsonl` under nested-depths/, with real depth/kind/parentSessionId. */
function nestedDepthsCorpusFiles() {
  if (!existsSync(NESTED_DEPTHS_DIR)) return []
  const { files } = walkCorpus(NESTED_DEPTHS_DIR)
  return files.map((file) => ({ ...file, bytes: readFileBytes(file.path) }))
}

const flatFiles = readdirSync(CORPUS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
  .map((entry) => flatCorpusFile(resolve(CORPUS_DIR, entry.name)))

const corpusFiles = [...flatFiles, ...nestedDepthsCorpusFiles()]

// The recursive input count above and the files this script actually builds
// goldens for must agree exactly — otherwise a fixture could silently go
// ungoldened (or a stale golden could survive for a fixture that no longer
// exists) with nothing here to notice.
if (corpusFiles.length !== inputs.length) {
  process.stderr.write(
    `golden:update: found ${String(inputs.length)} .jsonl fixture(s) but built ` +
      `${String(corpusFiles.length)} CorpusFile(s) — flat-fixture and nested-depths ` +
      `discovery disagree with the recursive scan above.\n`,
  )
  process.exit(1)
}

mkdirSync(GOLDEN_DIR, { recursive: true })

let written = 0
let unchanged = 0

for (const corpusFile of corpusFiles) {
  const { bytes, ...file } = corpusFile
  const bundle = normalizeFile(file, bytes)
  const golden = toGoldenBundle(bundle)
  const stem = file.path
    .split(sep)
    .at(-1)
    .replace(/\.jsonl$/, '')
  const outPath = resolve(GOLDEN_DIR, `${stem}.bundle.json`)
  const contents = `${JSON.stringify(golden, null, 2)}\n`

  const existing = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null
  if (existing === contents) {
    unchanged += 1
    continue
  }
  writeFileSync(outPath, contents, 'utf8')
  written += 1
}

process.stderr.write(
  `golden:update: ${String(written)} golden(s) written, ${String(unchanged)} unchanged, ` +
    `${String(corpusFiles.length)} total\n`,
)
