import { invariant } from '../domain/errors.ts'
import type { ScanRunId } from '../domain/ids.ts'
import type { Logger } from '../domain/logging.ts'
import type {
  CorpusFile,
  ScanEvent,
  ScanOptions,
  ScanSummary,
  SessionBundle,
} from '../domain/corpus.ts'

/**
 * The scan driver: pumps a `ScanEvent` stream into a sink, unit-testable with
 * no database and no filesystem.
 *
 * SEAM DESIGN, both halves injected:
 *
 * `deps.sink` is narrowed STRUCTURALLY to what this driver actually calls —
 * five `IngestApi` methods plus `pruneMissingFiles` (a `QueryApi` method) —
 * rather than taking a full `Store`. A full `Store` drags in `LabelApi`,
 * `RevisionStore`, and `close()`. `close()` is the one that matters: this
 * driver never owns the store's lifetime (Wave 4's CLI opens it, passes it
 * here, and closes it after), so a type that HAS `close()` makes "the driver
 * closes its own dependency out from under the caller" a representable bug —
 * something a future edit could do by accident and `tsc` would wave through.
 * Omitting `close` from `ScanSink` makes double-close a type error, not a
 * discipline.
 *
 * `deps.source` takes `ScanOptions` and returns `AsyncIterable<ScanEvent>`,
 * not `AsyncGenerator`. `scanCorpus`'s own doc comment (normalize.ts:936-943)
 * warns not to narrow ITS return type away from `AsyncGenerator`, because the
 * `done`-on-abort contract depends on generator `finally` semantics that
 * `AsyncIterable` cannot express. That warning is about the PRODUCER's
 * signature. This is a PARAMETER: `runScan` only ever consumes the stream
 * with `for await`, never calls `.throw()` or relies on `.return()` seeing a
 * value, so the weaker `AsyncIterable` is both sufficient and correct here —
 * `scanCorpus` satisfies it structurally, and a scripted test fake can supply
 * a plain `async function*` (or even a hand-built `[Symbol.asyncIterator]`)
 * without implementing `return`/`throw`, which is what makes the five
 * properties below testable without a real generator in the loop.
 */

/**
 * The `IngestApi` + `pruneMissingFiles` surface this driver calls, narrowed
 * from `Store`. See the module doc comment for why `close` is deliberately
 * absent rather than merely unused.
 */
export interface ScanSink {
  beginRun(meta: { readonly readerVersion: string; readonly argsJson: string }): ScanRunId
  /** Idempotency signal only — see the `shouldParse` call site below. Never gates parsing. */
  shouldParse(file: CorpusFile): boolean
  recordInventory(runId: ScanRunId, file: CorpusFile): void
  loadSession(runId: ScanRunId, bundle: SessionBundle): void
  finishRun(runId: ScanRunId, summary: ScanSummary): void
  /** Returns the number of rows removed, so the caller can log it. */
  pruneMissingFiles(presentPaths: ReadonlySet<string>): number
}

export interface ScanDeps {
  readonly sink: ScanSink
  readonly source: (options: ScanOptions) => AsyncIterable<ScanEvent>
  readonly readerVersion: string
  readonly argsJson: string
  readonly logger: Logger
}

/**
 * `prunedCount` and `unchangedCount` are currently RETURN-ONLY — this module
 * logs them (see the `logger.info` call at the end of `runScan`) but nothing
 * here prints them where a human doing `corpus scan` will see them. That is
 * Wave 4's obligation, not an oversight here: the CLI owns stdout (this
 * module never writes to it, per the logging contract below), so surfacing
 * these two counts on the scan's stdout summary line — not merely in a log
 * file — is on the CLI to wire up by reading them off this returned
 * `ScanResult`. Silently leaving them log-only would be measurement that
 * never reaches a human, the same failure `unchangedCount`'s own doc comment
 * below argues against.
 */
export interface ScanResult {
  readonly runId: ScanRunId
  readonly summary: ScanSummary
  readonly prunedCount: number
  /**
   * Count of `inventory` files whose size/mtime were unchanged since the
   * last scan — reported, never a gate. See the `shouldParse` call site.
   *
   * Same character as `BranchStats.abandonedPrompts` (store/types.ts): a
   * count whose only value is being SEEN. That means it belongs on the
   * scan's stdout summary line, not only in a debug log a human has to know
   * to go looking for — Wave 4 should render it alongside `prunedCount`,
   * not merely pass it to `logger.info` and consider the job done.
   */
  readonly unchangedCount: number
}

export async function runScan(deps: ScanDeps, options: ScanOptions): Promise<ScanResult> {
  const { sink, source, readerVersion, argsJson, logger } = deps

  const runId = sink.beginRun({ readerVersion, argsJson })
  logger.info('scan run started', { runId: Number(runId), readerVersion })

  // PROPERTY 1 (highest-consequence mistake available in this file — see the
  // task's filed reason, ADR-0004:73): built from `inventory` events ONLY,
  // never from `session` events. `inventory` fires for every file at every
  // depth, unconditionally; `session` fires only for PARSED files. Building
  // this set from `session` events would make it a strict subset of what is
  // actually on disk, and `pruneMissingFiles` below would then delete every
  // unparsed file as "missing" on every scan.
  //
  // This safety depends entirely on inventory staying unconditional. A future
  // flag that gated WHICH FILES GET INVENTORIED (a `--project` filter, say)
  // would make `presentPaths` a subset again and pruning would delete real
  // files — the same failure mode, from a different cause. `--since` does not
  // have this problem: it is documented (domain/corpus.ts) as gating PARSING,
  // not inventory, so it leaves this set's coverage untouched.
  const presentPaths = new Set<string>()
  let unchangedCount = 0
  let summary: ScanSummary | undefined

  // PROPERTY 3: no try/catch/finally anywhere in this function. `FatalError`
  // (an io-failure from `scanCorpus`, or an `invariant-violation` raised
  // below) propagates straight through this `for await` to the CLI's own
  // top-level handler. ADR-0004:146: "propagates uncaught to cli/main... No
  // other module catches it. Catching a FatalError to continue is always
  // wrong" — continuing would mean proceeding past data or state already
  // known to be broken. Do not add a catch here even to log; the CLI is the
  // one place designed to observe this.
  for await (const event of source(options)) {
    if (event.kind === 'inventory') {
      // PROPERTY 5 (resolution of ateam-cim.11): `sink.shouldParse` is called
      // HERE, on the raw `inventory` file, BEFORE `recordInventory` — order
      // matters, not just presence. `recordInventory`'s upsert OVERWRITES the
      // `size_bytes`/`mtime_ms` columns that `shouldParse` compares the
      // incoming file against; calling it after would compare a file's stats
      // to itself and report every file "changed" on every scan.
      //
      // NAME COLLISION, spelled out because it caused ateam-cim.11: this is
      // `IngestApi.shouldParse` (store/types.ts) — "has this file's size or
      // mtime changed since the last recorded scan?" — NOT the PRIVATE
      // `shouldParse` inside `corpus/normalize.ts`, which asks an unrelated
      // question (is this file's depth and `--since` cutoff eligible to be
      // parsed at all?). Same name, same `CorpusFile` parameter, different
      // question, different module. Do not conflate them or assume calling
      // one substitutes for the other.
      //
      // The count is REPORTED, never a gate on parsing: this driver always
      // hands every `session` event to `loadSession` regardless of what
      // `shouldParse` returned. ADR-0002 measures the full pipeline at ~5-7s
      // for 1.2GB, so skip-if-unchanged would save at most a few seconds
      // while leaving stale rows for every unchanged file whenever a
      // normalizer bug is fixed — a fix on Tuesday would only correct rows
      // for files that happened to change on Wednesday. Full
      // re-normalization every scan is the strongest reading of "make scans
      // idempotent." Seeing most files unchanged on a rescan is a healthy
      // signal; seeing zero unchanged is a bug signal nothing else in M0
      // would catch — same character as `BranchStats.abandonedPrompts`.
      if (!sink.shouldParse(event.file)) {
        unchangedCount += 1
      }
      sink.recordInventory(runId, event.file)
      presentPaths.add(event.file.path)
      // LogFields values must be primitive (logging.ts) — one record per
      // file rather than an accumulated per-depth object, deliberately, so
      // this never has to widen into a nested shape later.
      logger.debug('inventory', { path: event.file.path, depth: event.file.depth })
    } else if (event.kind === 'session') {
      sink.loadSession(runId, event.bundle)
      // Bundle-owned anomalies are already persisted BY `loadSession`, in the
      // same transaction (Wave 1, commit 0d29965). `recordAnomalies` exists
      // only for anomalies with no owning bundle — walk-level failures such
      // as `unexpected-depth`, which this driver never sees as `ScanAnomaly`
      // values, only as an aggregate count folded into `summary.anomalyCounts`
      // (normalize.ts's `scanCorpus` doc, "WALK ANOMALIES"). There is nothing
      // for this driver to hand `recordAnomalies`, by construction of what
      // `ScanEvent` carries — do NOT "restore" a call to it here.
      logger.debug('session loaded', {
        sessionId: event.bundle.sessionId,
        path: event.bundle.file.path,
      })
    } else {
      summary = event.summary
    }
  }

  // PROPERTY 4: `done` is SUPPRESSED on abort BY DESIGN — `scanCorpus`'s own
  // catch sets an `aborted` flag specifically so its `finally` does not yield
  // a summary describing a scan that did not happen (normalize.ts, the
  // comment beside `aborted = true`, which names this exact consumer). This
  // loop never `break`s, so the only way to fall through without `summary`
  // set is a `source` that completed without emitting `done` — a genuine
  // producer bug, not a reachable outcome of a real abort (an abort throws,
  // which PROPERTY 3 already sends straight to the caller, never reaching
  // this line at all).
  //
  // Written as `invariant(...)`, not `if (summary !== undefined) finishRun(...)`.
  // The `if` form is the wrong fix dressed as a guard: it would silently
  // commit a `finishRun`-less run — `scan_runs.finished_at` stays NULL with
  // no `FatalError` and no log line naming why, indistinguishable later from
  // an abort. `invariant` turns "reached the end with no summary" into a
  // loud, diagnosed `FatalError('invariant-violation')` instead.
  //
  // WARNING for a future maintainer: a `for await` that `break`s DISCARDS the
  // value a generator's `finally` yields on that `.return()` call (see
  // `scanCorpus`'s own doc comment on this exact point) — so introducing a
  // `break` above would make `summary` reliably `undefined` here and trip
  // this invariant on every scan. That is what this comment is for: if you
  // are here because the invariant fired, look for a `break`, not a race.
  invariant(summary !== undefined, 'runScan: event stream ended without a `done` event')

  // PROPERTY 2: `prune` and `finishRun` are called AFTER the loop, in that
  // order, and ONLY after the loop completes normally — never from inside
  // it, never from a catch. On an abort (PROPERTY 3's throw) this code is
  // simply never reached, which is what makes "prune on a partial scan"
  // structurally impossible rather than merely avoided by a flag or a
  // try/catch. `presentPaths` built from a partial event stream is a PARTIAL
  // set of what is actually on disk; pruning against it would permanently
  // delete rows for files that still exist, degrading the find-agreement
  // pruning exists to protect — and unlike the oscillation in PROPERTY 1,
  // this damage does not self-heal on the next scan, because the deleted
  // rows are gone, not merely stale.
  //
  // `finishRun` after `prune`, and both after the loop: an aborted scan
  // leaves `scan_runs.finished_at` NULL, which is a correct, honest,
  // readable record of "started, did not finish" rather than a completed row
  // with truncated data.
  const prunedCount = sink.pruneMissingFiles(presentPaths)
  sink.finishRun(runId, summary)

  logger.info('scan run finished', {
    runId: Number(runId),
    filesSeen: summary.filesSeen,
    filesParsed: summary.filesParsed,
    prunedCount,
    unchangedCount,
  })

  return { runId, summary, prunedCount, unchangedCount }
}
