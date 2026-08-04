import { Readable } from 'node:stream'
import { basename, join, relative, sep } from 'node:path'
import {
  asProjectDir,
  asSessionId,
  DEFAULT_CONCURRENCY,
  FatalError,
  type CorpusDepth,
  type CorpusFile,
  type ScanAnomaly,
} from '../domain/index.ts'
import { listDir, statFile } from './fs.ts'

/**
 * Depth-aware filesystem traversal over `~/.claude/projects/`.
 *
 * Depth is measured in path segments below the root:
 *
 *   depth 1  <root>/<project>/<session>.jsonl                    top-level session
 *   depth 3  <root>/<project>/<session>/subagents/agent-*.jsonl  subagent transcript
 *   depth 5  <root>/<project>/<session>/subagents/agent-X/subagents/agent-Y.jsonl  nested
 *
 * `CorpusDepth` is `number`, not the union `1 | 3 | 5` — see domain/corpus.ts.
 * This walker never rejects a depth it does not recognise; it reports
 * `unexpected-depth` and keeps going. ADR-0004 records that a `CHECK`
 * constraint on depth was removed from the store for exactly this reason, and
 * the walker is where that policy actually gets enforced: reject here and the
 * constraint would have been redundant scaffolding.
 *
 * Every `.jsonl` file at every depth is discovered and reported, always —
 * `walkCorpus` does not gate on `--full`. Success criterion 1 compares
 * `corpus stats` to an independent `find`, which sees all ~2,500 files, so
 * discovery cannot skip the deep ones even when parsing will. The `--full`
 * gate belongs to the caller that decides whether to *parse* a file, not to
 * this module.
 */

export interface WalkResult {
  readonly files: readonly CorpusFile[]
  readonly anomalies: readonly ScanAnomaly[]
}

/**
 * Walks `root` and returns every `.jsonl` file found, with depth, kind, and
 * parent-session linkage derived from its path, plus any anomalies observed
 * along the way (currently just `unexpected-depth`).
 *
 * Traversal itself is synchronous directory-by-directory recursion — cheap
 * relative to the parsing this module deliberately does not do — so there is
 * no need to run it through the bounded-concurrency helper below; that helper
 * is for `mapWithConcurrency`, which runs the caller's per-file work (parsing,
 * hashing, whatever `--full` requires).
 */
export function walkCorpus(root: string): WalkResult {
  const files: CorpusFile[] = []
  const anomalies: ScanAnomaly[] = []

  function recurse(dir: string): void {
    let entries
    try {
      entries = listDir(dir)
    } catch (error) {
      // Two different failures arrive here and they belong in opposite zones,
      // so the errno decides rather than a blanket catch.
      //
      // ENOENT/ENOTDIR: the directory vanished between a parent listing it and
      // this call opening it — Claude Code mutating its own corpus while we
      // read. That is corpus data being surprising, so it is skipped silently
      // and the caller sees it as never having existed.
      //
      // Anything else (EACCES, EIO, EMFILE under concurrency) is OUR side
      // failing, and swallowing it is worse than it looks: criterion 1 gates
      // M0 on `corpus stats` agreeing with an independent `find` within 1%.
      // `find` warns and keeps going, so an unreadable subtree still lands in
      // its count while vanishing from ours — a silent undercount whose only
      // symptom is a mismatch with no cause attached, and whose tempting fix
      // is loosening the tolerance the spec warns against.
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      throw new FatalError('io-failure', `cannot list directory: ${dir}`, { cause: error })
    }

    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory) {
        recurse(path)
        continue
      }
      if (!entry.isFile || !entry.name.endsWith('.jsonl')) continue

      const depth = pathDepth(root, path)
      if (!KNOWN_DEPTH_SET.has(depth)) {
        anomalies.push({
          kind: 'unexpected-depth',
          file: path,
          line: null,
          field: 'depth',
          detail: `expected depth in {1,3,5}, got ${String(depth)}`,
        })
      }

      const stats = statFile(path)
      files.push({
        path,
        projectDir: deriveProjectDir(root, path),
        depth,
        kind: depth === 1 ? 'session' : 'subagent',
        parentSessionId: deriveParentSessionId(root, path, depth),
        sizeBytes: stats.sizeBytes,
        mtimeMs: stats.mtimeMs,
      })
    }
  }

  recurse(root)
  return { files, anomalies }
}

const KNOWN_DEPTH_SET = new Set<number>([1, 3, 5])

/**
 * Path segments between the PROJECT directory and `path`, inclusive of the
 * file itself — one level shallower than segments below `root`.
 *
 * The spec's depth table is explicit that `<project>/<session>.jsonl` is
 * depth 1, not depth 2: `<project>/` is the addressing scheme (which app
 * instance), not nesting within a conversation. So depth counts from the
 * project directory downward, and the project segment itself is excluded.
 */
function pathDepth(root: string, path: string): CorpusDepth {
  const rel = relative(root, path)
  return Math.max(rel.split(sep).length - 1, 0)
}

/** The first path segment below root is always the encoded project directory. */
function deriveProjectDir(root: string, path: string) {
  const rel = relative(root, path)
  const [project] = rel.split(sep)
  return asProjectDir(project ?? '')
}

/**
 * The session a subagent transcript belongs to, derived from its path.
 *
 * At depth 1 a file *is* the session, so there is no separate parent —
 * `sessionId` there is the file's own basename (`normalize.ts`'s job, since
 * this module does not parse). At depth 3 and 5 the owning session is the
 * directory two segments up: `<project>/<session>/subagents/agent-*.jsonl`.
 * For an unexpected depth (anything but 1, 3, 5) the same "two segments up
 * from the file" rule is applied on a best-effort basis rather than giving up
 * — a deeper nesting is still `<...>/<session-ish>/subagents/...` by every
 * observed pattern, and a wrong-but-present value is more diagnosable than a
 * silently dropped one.
 */
function deriveParentSessionId(root: string, path: string, depth: CorpusDepth) {
  if (depth <= 1) return null

  const rel = relative(root, path)
  const segments = rel.split(sep)
  // segments: [project, session, 'subagents', 'agent-*.jsonl', ...]
  const sessionSegment = segments[1]
  return sessionSegment !== undefined ? asSessionId(sessionSegment) : null
}

/** The session id a depth-1 file itself represents: its basename without extension. */
export function sessionIdFromFile(path: string) {
  return asSessionId(basename(path, '.jsonl'))
}

/**
 * Runs `fn` over `items` with bounded concurrency, using Node 24's
 * `Readable.from(...).map()` stream helper rather than a hand-rolled queue,
 * `worker_threads`, or a `p-limit` dependency — the spec requires exactly
 * this and no new dependency. `DEFAULT_CONCURRENCY` (8) is domain-pinned as
 * the measured point of diminishing returns for this I/O-bound workload.
 *
 * Errors from `fn` propagate as a rejected promise. Per the module's error
 * strategy, `fn` itself must not throw for corpus data problems — those
 * become `ScanAnomaly` values the caller collects — so a rejection here means
 * a genuine I/O failure, which the caller wraps as `FatalError('io-failure')`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  concurrency: number = DEFAULT_CONCURRENCY,
): Promise<R[]> {
  const results: R[] = []

  // Typed at the stream rather than cast per item. `Readable.map` yields
  // `any`, so a per-item `as R` would launder that silently and keep doing so
  // after the callback's return type changed; annotating the iterable makes
  // any future mismatch a compile error instead.
  const stream: AsyncIterable<R> = Readable.from(items).map(async (item: T) => fn(item), {
    concurrency,
  }) as AsyncIterable<R>

  for await (const result of stream) {
    results.push(result)
  }
  return results
}
