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

export interface SampleDrawResult {
  /** The bytes `label sample` writes to `--out`. Never carries a store-assigned id. */
  readonly artifactJson: string
  readonly itemCount: number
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
 */
export function runSampleDraw(deps: SampleDrawDeps, opts: SampleDrawOptions): SampleDrawResult {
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
    artifactJson: serializeSample(artifact),
    itemCount: artifact.items.length,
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
 */
export interface SampleMeta {
  readonly schemaVersion: 1
  readonly labelSetId: LabelSetId
  readonly createdAt: string
  readonly dbPath: string
  readonly spec: { readonly n: number; readonly seed: number; readonly strategy: SampleStrategy }
  readonly artifactPath: string
  readonly artifactSha256: string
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
