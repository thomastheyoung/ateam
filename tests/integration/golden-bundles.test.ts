import { relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asProjectDir } from '../../src/domain/ids.ts'
import type { CorpusFile, SessionBundle } from '../../src/domain/corpus.ts'
import { normalizeFile } from '../../src/corpus/normalize.ts'
import { listDir, readFileBytes } from '../../src/corpus/fs.ts'
import { walkCorpus } from '../../src/corpus/walk.ts'
import { corpusFixture, fixturePath, readGolden } from '../helpers/fixtures.ts'

/**
 * Pins `normalizeFile`'s output for every fixture under fixtures/corpus/
 * against the committed golden `scripts/golden-update.mjs` wrote for it.
 *
 * ITERATES the fixture directory rather than listing fixtures by name, and
 * for the same reason `golden-update.mjs` itself does: a hardcoded list
 * silently stops covering a fixture the moment someone adds one, which is
 * precisely the failure mode goldens exist to prevent (see that script's doc
 * comment, COVERAGE). A new `.jsonl` anywhere under fixtures/corpus/ —
 * including fixtures/corpus/nested-depths/** — is picked up here
 * automatically; if nobody has run `pnpm golden:update` for it yet, this test
 * fails with ENOENT on the missing golden, not silently green.
 *
 * CorpusFile RECONSTRUCTION mirrors `golden-update.mjs` exactly, because the
 * golden was generated with that script's derivation and a mismatched
 * `CorpusFile` (wrong depth, wrong projectDir) would make this test compare
 * apples to oranges even when the normalizer itself is unchanged:
 *
 *   - The 13 flat fixtures directly under fixtures/corpus/ are synthesized as
 *     standalone depth-1 sessions (`projectDir: 'fixtures-corpus'`,
 *     `depth: 1`, `kind: 'session'`, `parentSessionId: null`) — they are not
 *     a `~/.claude/projects/`-shaped tree, so walking fixtures/corpus/ itself
 *     would derive nonsense (each fixture's own filename as a "project
 *     directory", depth 0, kind "subagent").
 *   - fixtures/corpus/nested-depths/** IS such a tree (a `-home-fixture-proj`
 *     project directory containing a depth-1 session and its depth-3/depth-5
 *     subagent transcripts), so it is walked with `walkCorpus` to get the
 *     same real depth/kind/parentSessionId derivation production uses —
 *     exactly as fixtures.test.ts's depth-3/depth-5 tests already do.
 *
 * GOLDEN SHAPE: the committed JSON elides `file.path` (rewritten
 * repo-relative) and `file.mtimeMs` (dropped — filesystem-dependent, no
 * relationship to fixture content). This test applies the identical
 * transform to the freshly-normalized bundle before comparing, so the
 * `toEqual` below is never defeated by an absolute path or a real mtime that
 * could never appear in the committed file.
 */

const CORPUS_DIR = corpusFixture()
const NESTED_DEPTHS_DIR = resolve(CORPUS_DIR, 'nested-depths')
/**
 * Normalizer goldens use `.bundle.json`, distinct from the schema layer's
 * `.parsed.json`, so the two families share a directory without colliding.
 */
const GOLDEN_SUFFIX = '.bundle.json'

const ROOT = resolve(fixturePath(), '..')

function repoRelative(absolutePath: string): string {
  return relative(ROOT, absolutePath).split(sep).join('/')
}

interface GoldenBundle {
  readonly file: Omit<CorpusFile, 'path' | 'mtimeMs'> & { readonly path: string }
  readonly sessionId: unknown
  readonly claudeCodeVersion: unknown
  readonly leafUuid: unknown
  readonly records: unknown
  readonly prompts: unknown
  readonly turns: unknown
  readonly unknownTypeCounts: unknown
  readonly anomalies: readonly (Record<string, unknown> & { readonly file: string })[]
}

/** Same transform `golden-update.mjs` applies before writing — see its doc comment. */
function toGoldenShape(bundle: SessionBundle): GoldenBundle {
  const { file, ...rest } = bundle
  // `mtimeMs` is dropped, not renamed-and-ignored — see the module doc comment
  // (and golden-update.mjs's) on why it cannot appear in a committed golden.
  const fileRest: Omit<CorpusFile, 'path' | 'mtimeMs'> = {
    projectDir: file.projectDir,
    depth: file.depth,
    kind: file.kind,
    parentSessionId: file.parentSessionId,
    sizeBytes: file.sizeBytes,
  }
  return {
    file: { ...fileRest, path: repoRelative(file.path) },
    ...rest,
    anomalies: bundle.anomalies.map((anomaly) => ({
      ...anomaly,
      file: repoRelative(anomaly.file),
    })),
  } satisfies GoldenBundle
}

/** Every `.jsonl` directly under fixtures/corpus/ — the 13 flat fixtures. */
function flatFixturePaths(): string[] {
  return listDir(CORPUS_DIR)
    .filter((entry) => entry.isFile && entry.name.endsWith('.jsonl'))
    .map((entry) => resolve(CORPUS_DIR, entry.name))
    .sort()
}

/** `CorpusFile` for a flat fixture: a standalone depth-1 session. */
function flatCorpusFile(path: string): CorpusFile {
  return {
    path,
    projectDir: asProjectDir('fixtures-corpus'),
    depth: 1,
    kind: 'session',
    parentSessionId: null,
    sizeBytes: readFileBytes(path).length,
    mtimeMs: 0,
  }
}

/** Every `.jsonl` under nested-depths/, with real depth/kind/parentSessionId. */
function nestedDepthsCorpusFiles(): readonly CorpusFile[] {
  return walkCorpus(NESTED_DEPTHS_DIR).files
}

function stemOf(path: string): string {
  const base = path.split(sep).at(-1) ?? path
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base
}

const flatCases = flatFixturePaths().map((path) => [stemOf(path), flatCorpusFile(path)] as const)
const nestedCases = nestedDepthsCorpusFiles().map((file) => [stemOf(file.path), file] as const)
const cases = [...flatCases, ...nestedCases]

describe('golden: normalizeFile output', () => {
  // Not a hardcoded expectation of "16" — a floor proving the two discovery
  // strategies above between them found *something*, so a refactor that
  // silently breaks `flatFixturePaths` or `nestedDepthsCorpusFiles` (e.g.
  // pointing at the wrong directory) fails loudly here instead of the `for`
  // loop below quietly iterating zero cases and reporting green.
  it('discovered at least one fixture in each of fixtures/corpus/ and nested-depths/', () => {
    expect(flatCases.length).toBeGreaterThan(0)
    expect(nestedCases.length).toBeGreaterThan(0)
  })

  it('the discovered fixtures and the committed goldens are the same set, both ways', () => {
    // The floor above catches discovery finding NOTHING; it does not catch
    // discovery finding LESS. Replacing the directory scan with a hardcoded
    // three-fixture list drops the suite from 17 tests to 7 and still reports
    // green, because "greater than 0" is satisfied by any non-empty list —
    // which is exactly the silent-narrowing failure the docblock above says
    // this file exists to prevent.
    //
    // Set equality closes it in both directions at once: a fixture with no
    // golden fails here rather than going quietly uncovered, and an orphaned
    // golden left behind by a deleted fixture fails too. `golden-update.mjs`
    // runs the mirror of this check on its own inputs; this is the read side.
    const goldenStems = listDir(fixturePath('golden'))
      .filter((entry) => entry.isFile && entry.name.endsWith(GOLDEN_SUFFIX))
      .map((entry) => entry.name.slice(0, -GOLDEN_SUFFIX.length))
      .sort()

    expect(cases.map(([stem]) => stem).sort()).toEqual(goldenStems)
  })

  for (const [stem, file] of cases) {
    it(`${stem}.jsonl matches its committed golden bundle`, () => {
      const bytes = readFileBytes(file.path)
      const bundle = normalizeFile(file, bytes)
      const actual = toGoldenShape(bundle)
      const expected = readGolden(`${stem}${GOLDEN_SUFFIX}`)
      expect(actual).toEqual(expected)
    })
  }
})
