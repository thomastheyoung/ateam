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
 * Reads a file's bytes, optionally capped at `maxBytes`.
 *
 * Opens with flag `'r'` — read-only at the syscall level — rather than the
 * higher-level `readFileSync(path)` shorthand, so the read-only intent is
 * explicit at the one call site that can touch corpus bytes, not merely true
 * by omission of a write call elsewhere.
 *
 * `maxBytes` EXISTS FOR THE PINNED SCAN (`ScanOptions.manifest`), and the cap
 * is what makes criterion 3b measurable on a machine in use. Session files are
 * append-only JSONL, so a file that grows between two scans is read at two
 * different lengths and the counts derived from it disagree — which is a
 * corpus that moved, not a scanner that is nondeterministic. Capping at the
 * length observed when the manifest was written makes both reads return the
 * same bytes.
 *
 * Reading a PREFIX is safe here in a way it would not be for an arbitrary
 * format: a prefix of an append-only JSONL file is a valid earlier state of
 * that same session, and `splitLines` already tolerates a trailing partial
 * line (`fixtures/corpus/no-trailing-newline.jsonl` exists for exactly that).
 * Truncation mid-line drops that line, which is correct — it was not complete
 * at the moment the manifest was taken.
 */
export function readFileBytes(path: string, maxBytes?: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const actual = statFile(path).sizeBytes
    // `Math.min`, not `maxBytes` outright: a file that SHRANK (a session
    // deleted and recreated) would otherwise be over-allocated.
    //
    // DEFENSIVE, NOT NECESSARY, and said plainly so nobody re-derives it: the
    // short-read loop below already breaks at EOF and the return trims to
    // `offset`, so dropping this `Math.min` yields the same BYTES with a
    // larger allocation. A mutation run confirmed no test can distinguish the
    // two, because there is no behavioural difference to detect. It stays for
    // the allocation, not for correctness.
    const sizeBytes = maxBytes === undefined ? actual : Math.min(actual, maxBytes)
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
