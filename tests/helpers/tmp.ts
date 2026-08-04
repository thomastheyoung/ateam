import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
