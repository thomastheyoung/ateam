// Namespace import, not named bindings. A named import captures the function
// reference at load time, so it would bypass the runtime corpus guard in
// tests/setup.ts, which patches the properties on the fs namespace. Resolving
// `fs.readFileSync` at call time is what keeps the guard in the path.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

/**
 * Resolves paths under `fixtures/`, which the spec calls the real deliverable
 * of M0.
 *
 * This module exists so five parallel agents do not each invent their own base
 * path. Resolution is anchored to this file's own location rather than
 * `process.cwd()`, so it holds regardless of where the test runner is invoked
 * from.
 *
 * `node:fs` is imported here and restricted everywhere else — see
 * `tests/helpers/tmp.ts` for the same reasoning.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES_ROOT = resolve(HERE, '..', '..', 'fixtures')

/** Absolute path to a file or directory under `fixtures/`. */
export function fixturePath(...segments: readonly string[]): string {
  return join(FIXTURES_ROOT, ...segments)
}

/** Absolute path under `fixtures/corpus/`, the hand-built JSONL edge cases. */
export function corpusFixture(...segments: readonly string[]): string {
  return fixturePath('corpus', ...segments)
}

/**
 * Reads a file from `src/`, for tests that exercise a non-TypeScript artifact
 * — currently only `store/migrations/0001_init.sql`. Separate from
 * `readFixture` so that
 * helper's paths stay confined to `fixtures/`.
 */
export function readSourceFile(...segments: readonly string[]): string {
  return fs.readFileSync(resolve(HERE, '..', '..', 'src', ...segments), 'utf8')
}

/**
 * Existence check, for tests that assert something is *absent* — notably the
 * isolation test proving the real corpus is invisible under the sandboxed HOME.
 * Routed through this module so `node:fs` stays restricted in ordinary tests.
 */
export function pathExists(path: string): boolean {
  return fs.existsSync(path)
}

/**
 * Deliberately attempts to read a path, so the isolation test can prove the
 * runtime corpus guard fires. This is the only function in the test suite that
 * is *supposed* to be blocked — if it ever returns instead of throwing when
 * pointed at the real corpus, the guard has regressed.
 */
export function attemptRead(path: string): string {
  return fs.readFileSync(path, 'utf8')
}

/** Reads a fixture as UTF-8. Byte-exact: no trimming, no line-ending rewriting. */
export function readFixture(...segments: readonly string[]): string {
  return fs.readFileSync(fixturePath(...segments), 'utf8')
}

/**
 * Parses a golden file — committed expected normalizer output.
 *
 * Returns `unknown` deliberately. A `<T>` here would be an unchecked cast
 * dressed as a type: goldens are read from disk and nothing validates that the
 * file matches the shape a caller claims. Callers narrow it themselves, ideally
 * by parsing with the same schema the production code uses.
 */
export function readGolden(name: string): unknown {
  return JSON.parse(readFixture('golden', name))
}
