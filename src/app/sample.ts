import type { LabelSetId, SampleStrategy } from '../domain/index.ts'
import type { Logger } from '../domain/logging.ts'
import type { LabelApi, QueryApi } from '../store/types.ts'
import { drawSampleFromStore, serializeSample } from '../label/sample.ts'

/**
 * `label sample`'s use-case logic — the tested half of the command.
 *
 * `src/cli/**` is excluded from coverage (`vitest.config.ts`) and capped at
 * ~100 lines (spec correction 14's layering rule, restated in `app/args.ts`'s
 * module doc comment), so every decision `label sample` makes lives here, not
 * in `src/cli/label.ts`. This module does no I/O of its own — no
 * `node:fs`, no `process.stdout` — it returns the artifact's bytes and lets
 * the CLI write them, mirroring how `runScan` returns a `ScanResult` and lets
 * the CLI print it.
 */

export interface SampleDrawOptions {
  readonly n: number
  readonly seed: number
  readonly strategy: SampleStrategy
  /** Skip `LabelApi.createSample` — draw and serialize only, record nothing. */
  readonly noStore: boolean
}

export interface SampleDrawDeps {
  readonly query: QueryApi
  readonly labels: LabelApi
  readonly logger: Logger
}

/**
 * Why a draw was refused. One member today; a union rather than a bare
 * boolean so a second precondition lands as a new member with an exhaustive
 * `switch` at every consumer, instead of being folded into a `refused: true`
 * that says nothing about which precondition failed.
 */
export type SampleRefusalReason = 'partial-store'

/**
 * A refusal to draw at all — see `runSampleDraw`'s REFUSAL ruling.
 *
 * Carries NO `artifactJson` and NO `persist`, which is the point: the CLI
 * physically cannot write an artifact or create a label set off this value,
 * so "refused but wrote the file anyway" is unrepresentable rather than
 * merely avoided by an early `return` a future edit could reorder. Same
 * posture as `ScanSink` omitting `close()` (`app/scan.ts`) — the shape
 * enforces the rule, the comment only explains it.
 */
export interface SampleDrawRefused {
  readonly ok: false
  readonly reason: SampleRefusalReason
  /** Operator-facing, names the offending numbers and the remedy. */
  readonly detail: string
}

export interface SampleDrawResult {
  readonly ok: true
  /** The bytes `label sample` writes to `--out`. Never carries a store-assigned id. */
  readonly artifactJson: string
  readonly itemCount: number
  /**
   * The pool as measured AT DRAW TIME, for `SampleMeta.pool`.
   *
   * Returned from here rather than re-queried by the CLI on purpose: a second
   * `corpusStats()` call would be a second measurement of a store that may
   * have changed in between, and the meta file's whole claim is "this is what
   * the sample was drawn from" — not "this is what the store looked like
   * shortly afterwards".
   */
  readonly pool: SamplePoolProvenance
  /**
   * Records the drawn sample in `label_sets`/`label_items` and returns its id,
   * or `undefined` under `--no-store`.
   *
   * SEPARATE FROM THE DRAW, AND DELIBERATELY SO. The caller writes `--out`
   * BEFORE calling this, so a failed write (bad path, no permission, full
   * disk) leaves nothing recorded and nothing written, rather than a label set
   * committed to the store that the operator was never told the id of and has
   * no artifact for. Folding the persist into the draw would fix that order
   * here and take the choice away from the caller, which is the wrong place
   * to make it — this module does no I/O and cannot know whether the write
   * succeeded.
   */
  persist(): LabelSetId | undefined
}

/**
 * Draws a sample, optionally freezes it in the store, and returns the
 * serialized artifact plus what a human running `label sample` needs printed.
 *
 * BYTE-IDENTITY (criterion 3): the returned `artifactJson` is
 * `serializeSample` over the artifact `drawSampleFromStore` returns —
 * `spec.id` is never set on it, because `serializeSample` omits `spec.id`
 * only when absent (`label/sample.ts`'s doc comment), and `createSample`
 * assigns a NEW id on every call. Two `label sample --seed 42` runs would
 * otherwise write id 1 then id 2 into the artifact itself, and the file on
 * disk would stop being byte-identical across runs even though the DRAWN
 * items are. The label set id is reported on stdout only — by the CLI, from
 * the id `persist()` returns — never folded into the artifact bytes.
 *
 * The returned `persist` is a THUNK rather than an effect this function has
 * already performed: see `SampleDrawResult.persist`'s doc comment for why the
 * caller, not this module, decides whether the store write happens before or
 * after the artifact reaches disk.
 *
 * REFUSAL RULING — a partial store REFUSES here, where `corpus stats`
 * DEGRADES (`ateam-bk8`, the recurrence of `ateam-2y8`).
 *
 * The two commands make opposite calls on the same condition, deliberately.
 * `corpus stats` still prints its numbers under a banner because those counts
 * are what an operator debugging the crash actually needs, and a stats report
 * is transient — a wrong one costs a re-run. A SAMPLE IS NOT TRANSIENT. Its
 * only consumer is the ~200-prompt hand-labeling pass that `ateam-eiv` names
 * as M0's wall-clock long pole, and that pass is irreversible human effort:
 * once a person has read and labeled 200 prompts, discovering the pool was a
 * third of the corpus does not give the afternoon back. An artifact that
 * exists is an artifact that can be labeled by mistake, so the honest
 * behaviour is to not create it.
 *
 * MEASURED, on the store that filed `ateam-bk8`: a scan that died at 433 of
 * 2,863 files left a pool with human prompts from 10 projects, and the draw
 * landed in 9 — against 41 project directories on disk. Roughly
 * three-quarters of the corpus had ZERO probability of appearing, and the
 * command exited 0 printing a confident "drew 200 items, label set id 1".
 * Criterion 2 (zero disagreements over a stratified 50/50) and criterion 4
 * (class balance against a pre-committed band computed over the CURRENT
 * corpus) would both have been measuring the wrong population.
 *
 * `--no-store` DOES NOT BYPASS THIS, and that is not an oversight. `--no-store`
 * chooses not to record the draw; it does not assert the pool is sound, and
 * the artifact it writes to `--out` is exactly as labelable as a recorded
 * one. The refusal is about the POOL, not about where the result lands.
 */
export function runSampleDraw(
  deps: SampleDrawDeps,
  opts: SampleDrawOptions,
): SampleDrawResult | SampleDrawRefused {
  // BEFORE the draw, not after. Drawing first and discarding the result would
  // work today and would be one refactor away from leaking an artifact the
  // caller "helpfully" writes anyway; nothing should be constructed that a
  // caller could be tempted to use.
  const stats = deps.query.corpusStats()
  if (stats.unfinishedScanRuns > 0) {
    const runWord = stats.unfinishedScanRuns === 1 ? 'scan run' : 'scan runs'
    return {
      ok: false,
      reason: 'partial-store',
      detail:
        `${String(stats.unfinishedScanRuns)} ${runWord} started and never finished, so this store holds a ` +
        `truncated corpus (${String(stats.filesParsed)} of ${String(stats.filesSeen)} files parsed, ` +
        `${String(stats.projects)} projects). A sample drawn from it would bias the hand-labeling pass ` +
        'it feeds, and entire projects would have zero chance of appearing.',
    }
  }

  const artifact = drawSampleFromStore(deps.query, {
    n: opts.n,
    seed: opts.seed,
    strategy: opts.strategy,
  })

  // A population smaller than --n is legal — a fresh or small corpus is a
  // real state, not a bug — but it must never be silent. `drawSample` already
  // returns the whole (shuffled) population rather than throwing
  // (`label/random.ts`'s `sampleWithoutReplacement` doc comment); this is the
  // one place that turns "fewer items than requested" into something a human
  // running the command actually sees.
  if (artifact.items.length < opts.n) {
    deps.logger.warn('sample population smaller than requested', {
      requested: opts.n,
      drawn: artifact.items.length,
    })
  }

  return {
    ok: true,
    artifactJson: serializeSample(artifact),
    itemCount: artifact.items.length,
    pool: {
      filesSeen: stats.filesSeen,
      filesParsed: stats.filesParsed,
      projects: stats.projects,
      sessions: stats.sessions,
      humanPrompts: stats.humanPrompts,
      unfinishedScanRuns: stats.unfinishedScanRuns,
    },
    persist: () =>
      opts.noStore ? undefined : deps.labels.createSample(artifact.spec, artifact.items),
  }
}

/**
 * The sibling meta file `label sample` writes beside `--out` (ateam-cim.43).
 *
 * WHY A SEPARATE FILE, NOT A NEW `label/sample.ts` FORMAT: `label/sample.ts`
 * owns the criterion-3 byte-pinned artifact — `serializeSample`'s doc comment
 * pins `spec.id`'s absence as part of that byte identity, and
 * `label-cli.test.ts`'s `not.toContain('"id"')` assertion holds the artifact
 * to it. This module could not add the label set id to that format without
 * breaking the pin it exists to protect, so the id (and everything else an
 * operator needs to find this draw again later) lives in a second file next
 * to it instead. That also keeps `label/sample.ts` from acquiring a second
 * serialization format to maintain alongside the one criterion 3 already
 * pins.
 *
 * Field-by-field rationale:
 *
 *  - `dbPath`: label set ids are assigned PER DATABASE (`--db` is a flag,
 *    `LabelApi.createSample`'s doc comment), so "id 3" alone is ambiguous the
 *    moment more than one `.db` file exists. Mirrors `app/review.ts`'s guard
 *    error (`RunReviewSessionOptions.dbPath`'s doc comment), which already
 *    names both the id and the db path for the identical reason.
 *  - `artifactPath`: makes `label report --in` (ateam-cim.46) recoverable
 *    from the meta file rather than depending on an operator's memory of
 *    which `--out` went with which id.
 *  - `artifactSha256`: proves "the artifact file beside me is the one this
 *    meta describes." It CANNOT distinguish twin label sets — two
 *    same-seed draws are byte-identical by construction (criterion 3), so
 *    their `artifactSha256` values are identical too. `labelSetId` is the
 *    field that tells twins apart; `artifactSha256` only tells drift apart.
 *    Hashed with `promptSha256` (`corpus/text.ts`) — the same sha256 helper
 *    `machine-pass.ts`'s `sampleSha256` uses — over the RAW bytes the CLI
 *    actually wrote to `--out`, never a re-serialization of `spec`/`items`,
 *    which would agree by construction and stop detecting drift (the same
 *    failure mode `MachineRunProvenance.sampleSha256`'s doc comment warns
 *    against).
 *  - `schemaVersion: 1`: costs one line now and is unaddable later without a
 *    heuristic over old files with no version field at all. Same precedent as
 *    `FeedbackRateBandRecord.schemaVersion` (`app/machine-pass.ts:140`).
 *  - `pool`: WHAT POPULATION THIS SAMPLE REPRESENTS (`ateam-bk8`). Every
 *    other field above describes the DRAW — its parameters, its id, its
 *    bytes — and none of them describe what was drawn FROM. That gap is what
 *    made `ateam-bk8` undiagnosable from the artifact alone: a 200-item file
 *    from a third of the corpus is byte-shaped exactly like one from all of
 *    it, so establishing the defect meant remembering which store produced
 *    it and re-querying that store. Recording the pool makes a future
 *    artifact self-describing — `label report` and a human alike can see the
 *    population without access to the database that drew it, and a sample
 *    whose `projects` count is far below the corpus's is visible as suspect
 *    on its face. The draw itself now REFUSES on a partial store
 *    (`runSampleDraw`'s REFUSAL ruling), so this is the second line of
 *    defense, not the first: it covers biased pools the refusal does not
 *    model, such as a clean scan of a `--source` root that was itself
 *    incomplete.
 */
export interface SampleMeta {
  readonly schemaVersion: 1
  readonly labelSetId: LabelSetId
  readonly createdAt: string
  readonly dbPath: string
  readonly spec: { readonly n: number; readonly seed: number; readonly strategy: SampleStrategy }
  readonly artifactPath: string
  readonly artifactSha256: string
  readonly pool: SamplePoolProvenance
}

/**
 * The population a sample was drawn from, as the store reported it at draw
 * time. A SNAPSHOT, never a live view — the store keeps changing, and the
 * whole value of this record is that it says what was true when the items
 * were chosen.
 *
 * `unfinishedScanRuns` is recorded even though `runSampleDraw` now refuses to
 * draw when it is nonzero, and the redundancy is deliberate: it means an
 * artifact carries positive evidence that the guard was satisfied, rather
 * than the absence of evidence that it fired. An artifact written by an older
 * binary, or by a future `--force` path, is then distinguishable from one
 * written under the guard instead of merely being assumed clean.
 */
export interface SamplePoolProvenance {
  /** `CorpusStats.filesSeen`/`filesParsed` — the truncation signal in raw form. */
  readonly filesSeen: number
  readonly filesParsed: number
  /**
   * Distinct projects in the store. The number that made `ateam-bk8` legible:
   * 24 here against 41 project directories on disk said "this corpus is
   * missing whole projects" more directly than any file count did.
   */
  readonly projects: number
  readonly sessions: number
  /** The draw's actual denominator — human prompts are what a uniform draw samples. */
  readonly humanPrompts: number
  /** Zero for any store the guard admitted; see this interface's doc comment. */
  readonly unfinishedScanRuns: number
}

/**
 * Serializes a `SampleMeta`. PURE — no `new Date()`, no hashing, no I/O:
 * `createdAt` and `artifactSha256` are supplied by the caller, following the
 * `now?: () => string` injection pattern `ReviewDeps` uses
 * (`app/review.ts:44`) so this function stays deterministic and testable
 * without a clock or a filesystem.
 *
 * Same wire format as `serializeSample` (`label/sample.ts:225`) and
 * `machine-pass.ts`'s `bandJson`: `JSON.stringify(meta, null, 2)` plus a
 * trailing newline, so every artifact this codebase writes ends the same way.
 */
export function serializeSampleMeta(meta: SampleMeta): string {
  return `${JSON.stringify(meta, null, 2)}\n`
}
