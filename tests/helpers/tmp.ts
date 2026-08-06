import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach } from 'vitest'

/**
 * Temp directories and temp SQLite paths for integration tests.
 *
 * This module exists so that `node:fs` stays restricted everywhere else,
 * including in tests. The blanket exemption it replaces was the one place a
 * test could have pointed a writable `fs` at the real corpus with no lint
 * friction — which matters given that the isolation guard had already been
 * bypassed once by import-time capture.
 *
 * Everything created here is registered for automatic teardown, so a test that
 * forgets to clean up cannot leave a stray database behind.
 */

const pendingCleanup = new Set<string>()

afterEach(() => {
  for (const path of pendingCleanup) {
    rmSync(path, { recursive: true, force: true })
  }
  pendingCleanup.clear()
})

/** A fresh temp directory, removed after the current test. */
export function makeTempDir(label = 'ateam'): string {
  const dir = mkdtempSync(join(tmpdir(), `${label}-`))
  pendingCleanup.add(dir)
  return dir
}

/**
 * A path for a temp SQLite database. The file is not created — better-sqlite3
 * creates it — but its directory is cleaned up, which also removes the `-wal`
 * and `-shm` sidecars WAL mode leaves behind.
 */
export function makeTempDbPath(label = 'store'): string {
  return join(makeTempDir(`ateam-${label}`), 'ateam.db')
}

/**
 * Writes a file inside a fresh temp directory and returns its path. Parent
 * directories are created, so `relativePath` may be nested — which is what
 * tests exercising path-shaped rules need.
 */
export function writeTempFile(relativePath: string, contents: string, label = 'file'): string {
  const path = join(makeTempDir(`ateam-${label}`), relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, 'utf8')
  return path
}

/**
 * Appends to an existing temp file, growing it in place.
 *
 * Exists for the pinned-scan tests (`ScanOptions.manifest`): the case that
 * matters there is a session transcript that GROWS between two scans while
 * keeping its path, which is what a live Claude Code session does and what
 * path-only pinning fails to hold still. Overwriting via `writeTempFileIn`
 * cannot express it — the file must keep its earlier bytes and gain more.
 */
export function appendTempFile(path: string, contents: string): void {
  appendFileSync(path, contents, 'utf8')
}

/**
 * Writes a file under an EXISTING temp root, for tests that build one
 * multi-file directory tree with `writeTempFile` (walker fixtures, nested
 * project/session/subagent layouts). `writeTempFile` alone cannot do this —
 * it mints a fresh temp directory per call — so a test needing several files
 * under one shared root would otherwise reach for `node:fs` directly, which
 * eslint restricts outside this file. `root` is expected to already be
 * registered for cleanup (e.g. via `makeTempDir`).
 *
 * `contents` accepts a `Buffer` as well as a `string`, because a corpus
 * reader's own tests need to write bytes that are not valid UTF-8 text (a
 * `string` argument cannot represent those — JS strings are UTF-16 code
 * points, so round-tripping arbitrary bytes through one is lossy).
 */
export function writeTempFileIn(
  root: string,
  relativePath: string,
  contents: string | Buffer = '',
): string {
  const path = join(root, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  return path
}

/**
 * Creates a directory at an EXACT path, for tests that need a path collision
 * rather than an ordinary fixture file — e.g. forcing `writeFileSync` to fail
 * with `EISDIR` by pre-creating a directory where a file write is expected.
 * `writeTempFileIn`/`writeTempFile` always create a FILE; neither can express
 * "this path exists, and it is a directory," which is the one thing a
 * meta-write-failure test (ateam-cim.43) needs that is isolated to a single
 * path rather than an entire directory's permissions (`withUnreadableDir`
 * denies a whole directory, which would take an adjacent sibling write down
 * with it).
 */
export function makeDirAt(path: string): string {
  mkdirSync(path, { recursive: true })
  return path
}

/**
 * Reads a file a test itself wrote under a temp root — e.g. a CLI's `--out`
 * artifact. Routed through this module for the same reason every other
 * temp-tree helper here is: `node:fs` stays restricted in ordinary test
 * files, and this is the one file allowed to import it.
 */
export function readTempFile(path: string): string {
  return readFileSync(path, 'utf8')
}

/**
 * Deletes a single file under a temp root, for tests that simulate a corpus
 * file vanishing between two scans (e.g. `pruneMissingFiles` coverage). Not a
 * teardown helper — `pendingCleanup` already removes the whole tree
 * afterward; this is for a test that needs the file gone mid-test.
 *
 * Restricted to `tmpdir()`, deliberately — this module's own doc comment
 * exists so "a test could have pointed a writable fs at the real corpus" is
 * not possible with no lint friction. An unchecked `path` argument reopens
 * that hole narrowly: nothing stops a test (accidentally or otherwise) from
 * passing a real-corpus path to a function that deletes what it is given.
 */
export function removeTempFile(path: string): void {
  if (!path.startsWith(tmpdir())) {
    throw new Error(`removeTempFile: refusing to delete a path outside tmpdir(): ${path}`)
  }
  rmSync(path)
}

/**
 * Runs `body` with `dir` made unreadable, restoring its mode afterwards.
 *
 * For the one test that has to distinguish "this directory vanished" from
 * "we are not allowed to read it" — the walker treats the first as corpus
 * data and the second as a fatal I/O failure, and the difference is a silent
 * undercount of the corpus if it gets them the wrong way round.
 *
 * Returns false without running `body` when the mode change does not actually
 * deny access, which is what happens under a root user or on a filesystem
 * that ignores permission bits. Asserting there would test the environment
 * rather than the code.
 */
export function withUnreadableDir(dir: string, body: () => void): boolean {
  chmodSync(dir, 0o000)
  try {
    try {
      readdirSync(dir)
      return false // still readable: nothing to test
    } catch {
      body()
      return true
    }
  } finally {
    chmodSync(dir, 0o755)
  }
}
