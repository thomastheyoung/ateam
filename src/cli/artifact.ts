import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * The single filesystem choke point for WRITING command output.
 *
 * The deliberate counterpart to `src/corpus/fs.ts`: that module reads and
 * never writes, so granting `label sample` the ability to write a file was
 * never a reason to widen the module that reads `~/.claude/projects`. The
 * corpus read-only guarantee is untouched by this file's existence.
 *
 * BE PRECISE ABOUT WHAT IS AND IS NOT ENFORCED, because the difference is
 * exactly the sort of thing a charter comment is tempted to overstate.
 * MECHANICAL, checked by eslint:
 *   - every other file under `src/` (including the rest of `src/cli/`) still
 *     cannot import `node:fs` at all — the exemption is one file wide;
 *   - `src/app/**` cannot import THIS module either, so no covered module can
 *     acquire a filesystem dependency by calling through it. I/O stays in
 *     `src/cli/`, where the layering puts it.
 * CONVENTIONAL, and therefore a review obligation rather than a guarantee:
 *   - that this file imports only write primitives. The override is a blanket
 *     `no-restricted-imports: off`, the same strength `corpus/fs.ts` has, so
 *     adding `readFileSync` here would lint clean. Nothing stops it but this
 *     paragraph and the reviewer reading it. Keep this module write-only.
 */

/**
 * Writes `contents` to `path`, creating any missing parent directories first.
 *
 * `mkdirSync(..., { recursive: true })` runs unconditionally rather than
 * only on ENOENT: `data/` (the default `--db` directory, and a plausible
 * `--out` target) will not exist on a fresh checkout, and checking first
 * would be a second filesystem round-trip to save nothing — `mkdirSync` with
 * `recursive: true` is already a no-op when the directory exists.
 */
export function writeArtifactFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, 'utf8')
}
