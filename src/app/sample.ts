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
