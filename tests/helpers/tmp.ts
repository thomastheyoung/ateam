import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
