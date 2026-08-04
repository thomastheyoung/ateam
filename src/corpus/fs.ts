import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'

/**
 * The single filesystem choke point for the corpus reader.
 *
 * `eslint.config.js` restricts `node:fs` (and its dynamic-import and
 * `createRequire` escape hatches) everywhere else in `src/`, so this file is
 * the only place that restriction is lifted. That is not incidental — it is
 * the entire mechanism behind "treat ~/.claude/projects as strictly
 * read-only". A module that never imports `node:fs` cannot write, move, or
 * delete anything, by construction rather than by discipline. Do not add
 * exemptions elsewhere; route the new call through here instead.
 *
 * The interface below is deliberately narrow: directory entries, file stats,
 * and read-only byte access. Nothing here can open a file for writing. The
 * rest of the codebase does not need to know `node:fs` exists.
 */

export interface DirEntry {
  readonly name: string
  readonly isDirectory: boolean
  readonly isFile: boolean
}

/** Lists one directory's immediate children. Not recursive — `walk.ts` owns recursion. */
export function listDir(path: string): readonly DirEntry[] {
  return readdirSync(path, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
    isFile: entry.isFile(),
  }))
}

export interface FileStats {
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export function statFile(path: string): FileStats {
  const stats = statSync(path)
  return { sizeBytes: stats.size, mtimeMs: stats.mtimeMs }
}

/**
 * Reads an entire file's bytes.
 *
 * Opens with flag `'r'` — read-only at the syscall level — rather than the
 * higher-level `readFileSync(path)` shorthand, so the read-only intent is
 * explicit at the one call site that can touch corpus bytes, not merely true
 * by omission of a write call elsewhere.
 */
export function readFileBytes(path: string): Buffer {
  const fd = openSync(path, 'r')
  try {
    const { sizeBytes } = statFile(path)
    const buffer = Buffer.alloc(sizeBytes)
    let offset = 0
    // A single readSync is not guaranteed to fill the buffer (rare on local
    // disks, routine on network filesystems), so loop until done or EOF.
    while (offset < sizeBytes) {
      const bytesRead = readSync(fd, buffer, offset, sizeBytes - offset, null)
      if (bytesRead === 0) break // EOF before stat's reported size; file shrank concurrently.
      offset += bytesRead
    }
    return offset === sizeBytes ? buffer : buffer.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}
