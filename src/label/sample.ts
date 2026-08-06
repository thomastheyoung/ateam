import { promptSha256 } from '../corpus/text.ts'
import type { Prompt, SampleItem, SampleSpec, SampleStrategy } from '../domain/index.ts'
import { asLabelSetId, FatalError } from '../domain/index.ts'
import type { PromptFilter, QueryApi } from '../store/types.ts'
import { createRng, sampleWithoutReplacement, shuffle } from './random.ts'

/**
 * `label sample` — draws the reproducible evaluation set.
 *
 * Success criterion 3 is a BYTE-IDENTITY claim: `label sample --seed 42` twice
 * must produce identical output, across runs and across machines. Three
 * things are pinned to make that true, and only the third is this module's:
 *
 *  1. The generator and shuffle algorithm — `label/random.ts`.
 *  2. Nothing else feeds randomness in. `Math.random` never appears here.
 *  3. THE INPUT ORDER. `QueryApi.prompts()` documents `(session_id, uuid)`
 *     ascending as part of its contract, and this module sorts by the same
 *     key again before shuffling anyway. The redundancy is deliberate: it
 *     costs O(n log n) on roughly a thousand rows, and it removes the entire
 *     class of bug where a future query-plan change silently breaks a
 *     byte-identity guarantee that no test on the store method would notice.
 *     A deterministic shuffle of a nondeterministic list is still
 *     nondeterministic.
 */

/** The frozen artifact `label sample` writes to disk. Never a live query. */
export interface SampleArtifact {
  readonly spec: SampleSpec
  readonly items: readonly SampleItem[]
}

/**
 * Joins the two sort fields into one comparable key.
 *
 * NUL, not a space or a hyphen, because it sorts below every character that
 * can appear in a session id — so a joined-key comparison can never disagree
 * with SQLite's `(session_id, uuid)` tuple ordering. With a space (0x20), a
 * session id containing any character below 0x20 would order differently in
 * the two systems, and the sample would stop being reproducible against the
 * store it was drawn from.
 *
 * Written as an escape rather than a literal byte: a raw NUL in the source
 * makes the whole file binary to ripgrep and grep, so every search for the
 * symbols in it silently returns nothing.
 */
const KEY_SEPARATOR = '\u0000'

function sortKey(prompt: Prompt): string {
  // Values are opaque uuid/session-id strings, so plain string comparison IS
  // the ordering the store contract promises — no locale-aware compare, which
  // could disagree with SQLite's byte-wise TEXT collation and reintroduce the
  // nondeterminism this sort exists to remove.
  return `${prompt.sessionId}${KEY_SEPARATOR}${prompt.uuid}`
}

/**
 * Stable-sorts prompts by `(sessionId, uuid)`.
 *
 * `Array.prototype.sort` has been a stable sort in every engine targeted here
 * since ES2019, so this is `[...prompts].sort(...)` rather than a hand-rolled
 * merge sort — but the stability requirement is stated explicitly because a
 * non-stable sort over already-sorted input is exactly the kind of bug that
 * passes every test on a small fixture and disagrees with itself once the
 * corpus is large enough for the sort to reorder equal keys differently.
 */
function sortForSampling(prompts: readonly Prompt[]): Prompt[] {
  return [...prompts].sort((a, b) => {
    const ka = sortKey(a)
    const kb = sortKey(b)
    if (ka < kb) return -1
    if (ka > kb) return 1
    return 0
  })
}

/**
 * Splits a sorted population into strata for `strategy: 'stratified'`.
 *
 * Stratifies on `isFeedback`-adjacent proxy? No — M0 has no machine labels at
 * draw time in the uniform case, and the spec leaves the stratification key
 * to the sampler rather than pinning one. The only signal available at draw
 * time, with no LLM call and no live store re-query, is `crossProject`-style
 * project grouping — but the spec's open question (idea doc: "stratify to
 * over-sample likely-feedback prompts") requires a feedback prior, which does
 * not exist until the machine pass runs. So stratified sampling here
 * stratifies by PROJECT, ensuring no single project can dominate a small
 * sample — a defensible, spec-compatible reading that needs no external
 * signal. Anything richer (feedback-likelihood stratification) is a machine
 * pass concern layered on top, not a change to how items are physically drawn.
 */
function stratifiedDraw(sorted: readonly Prompt[], n: number, seed: number): Prompt[] {
  const byProject = new Map<string, Prompt[]>()
  for (const prompt of sorted) {
    const bucket = byProject.get(prompt.projectDir)
    if (bucket === undefined) {
      byProject.set(prompt.projectDir, [prompt])
    } else {
      bucket.push(prompt)
    }
  }

  // Deterministic bucket order: the map was built by iterating `sorted`, which
  // is itself already deterministic, so insertion order here is stable across
  // runs without a further sort.
  const buckets = [...byProject.values()]
  const total = sorted.length
  const drawn: Prompt[] = []

  // Proportional allocation with largest-remainder rounding, so bucket shares
  // sum to exactly n rather than drifting from independent per-bucket floors.
  const shares = buckets.map((bucket) => (bucket.length / total) * n)
  const floors = shares.map((share) => Math.floor(share))
  let remaining = n - floors.reduce((sum, floor) => sum + floor, 0)

  const remainders = shares
    .map((share, index) => ({ index, frac: share - Math.floor(share) }))
    .sort((a, b) => b.frac - a.frac)

  const allocation = [...floors]
  for (const { index } of remainders) {
    if (remaining <= 0) break
    allocation[index] = (allocation[index] ?? 0) + 1
    remaining -= 1
  }

  // One rng per bucket, derived from the base seed and the bucket's position
  // in the deterministic bucket order — so drawing is reproducible without
  // sharing a single rng stream across buckets (which would make each
  // bucket's draw depend on every other bucket's size, a fragile coupling).
  buckets.forEach((bucket, index) => {
    const bucketSeed = (seed + index * 0x9e3779b9 + 1) >>> 0
    const take = allocation[index] ?? 0
    const rng = createRng(bucketSeed)
    drawn.push(...sampleWithoutReplacement(bucket, take, rng))
  })

  // Buckets were drawn independently; re-sort the combined draw by the same
  // key so `position` in the final artifact is deterministic and readable,
  // not an artifact of map iteration order.
  return sortForSampling(drawn)
}

function uniformDraw(sorted: readonly Prompt[], n: number, seed: number): Prompt[] {
  const rng = createRng(seed)
  return shuffle(sorted, rng).slice(0, Math.max(0, n))
}

/**
 * Draws a reproducible sample of final-path human prompts.
 *
 * `prompts` must already be filtered to `is_human = 1 AND on_final_path = 1`
 * — this function does not query the store itself, so a caller cannot forget
 * the filter silently: the filter is applied at the `QueryApi.prompts()` call
 * site, not buried here. Abandoned-branch prompts are text the author rewound
 * and replaced; labeling them would score M1's classifier against retracted
 * input, so they must never reach this function to begin with.
 */
export function drawSample(prompts: readonly Prompt[], spec: SampleSpec): SampleArtifact {
  const sorted = sortForSampling(prompts)

  const drawn: Prompt[] =
    spec.strategy === 'stratified'
      ? stratifiedDraw(sorted, spec.n, spec.seed)
      : uniformDraw(sorted, spec.n, spec.seed)

  const items: SampleItem[] = drawn.map((prompt, index) => ({
    promptUuid: prompt.uuid,
    position: index,
    text: prompt.text,
    // Computed from the normalizer's stored text via the shared hasher, never
    // reimplemented — a disagreement here fails every label row's checksum
    // with no error message ever.
    promptSha256: promptSha256(prompt.text),
  }))

  return { spec, items }
}

/**
 * Filter to hand `QueryApi.prompts()` for a draw. Not applied by this module
 * — kept here so the one true reading of "final-path human prompts only" has
 * a single named home rather than being reconstructed at each call site.
 *
 * `depth1Only: true` is not optional polish. Spec:264 restricts prompt
 * extraction to depth 1, and under `--full` — which spec:266 mandates for
 * M0's report — depth-3/5 subagent transcripts DO get parsed into `prompts`.
 * `human: 'only'`/`finalPathOnly` alone cannot exclude them: a depth-3/5
 * record can carry `promptSource: "typed"`, `origin.kind: "human"`, and
 * string content indistinguishable from a real human prompt by every field
 * those two clauses read (see `fixtures/corpus/nested-depths/.../agent-
 * outer.jsonl`'s TRIPWIRE-SUBAGENT-PROMPT record, and `verify-
 * independent.ts`'s identical depth check on the independent path). The
 * sample's population must match check 2's depth-1 denominator — a sample
 * drawn from a wider population than the rate it is meant to evaluate would
 * silently include prompts no human-prompt-rate check ever counted.
 *
 * `satisfies PromptFilter`, not a bare `as const`: without it, a typo'd key
 * (`humanOnly` surviving from the pre-rename shape, say) compiles silently at
 * this definition site and `prompts()` (`db.ts`) just ignores the field it
 * does not recognise — unfiltering the whole table with no error anywhere.
 * `satisfies` keeps the literal's exact type (so downstream `as const`
 * narrowing still holds) while checking it against the interface.
 */
export const SAMPLE_PROMPT_FILTER = {
  human: 'only',
  finalPathOnly: true,
  depth1Only: true,
} as const satisfies PromptFilter

/**
 * Draws directly from a store's `QueryApi`. Thin wrapper over `drawSample`
 * that pins the filter — the one place `SAMPLE_PROMPT_FILTER` is actually
 * used — so a future call site cannot draw from an unfiltered `prompts()` by
 * mistake.
 */
export function drawSampleFromStore(query: QueryApi, spec: SampleSpec): SampleArtifact {
  const prompts = query.prompts(SAMPLE_PROMPT_FILTER)
  return drawSample(prompts, spec)
}

/**
 * Canonical JSON serialization of a sample artifact.
 *
 * Key order is fixed by construction — object literals below list fields in
 * one order, and `JSON.stringify` walks own-enumerable keys in insertion
 * order for string keys, which is what makes two draws with the same seed
 * produce byte-identical bytes rather than merely deep-equal objects. `spec`
 * is re-derived into a fixed key order too: `SampleSpec.id` is caller
 * metadata that may or may not be present, and its presence/absence must not
 * perturb the byte stream, so it is only included when set.
 */
export function serializeSample(artifact: SampleArtifact): string {
  const specOut: Record<string, unknown> =
    artifact.spec.id === undefined
      ? { n: artifact.spec.n, seed: artifact.spec.seed, strategy: artifact.spec.strategy }
      : {
          id: artifact.spec.id,
          n: artifact.spec.n,
          seed: artifact.spec.seed,
          strategy: artifact.spec.strategy,
        }

  const itemsOut = artifact.items.map((item) => ({
    promptUuid: item.promptUuid,
    position: item.position,
    text: item.text,
    promptSha256: item.promptSha256,
  }))

  return `${JSON.stringify({ spec: specOut, items: itemsOut }, null, 2)}\n`
}

function parseStrategy(value: unknown): SampleStrategy {
  if (value === 'uniform' || value === 'stratified') return value
  throw new FatalError(
    'our-schema-violation',
    `sample artifact: unrecognised strategy ${String(value)}`,
  )
}

/**
 * Parses a serialized sample artifact back into structured form.
 *
 * This is OUR data — written by `serializeSample`, never hand-edited — so a
 * shape violation is fatal rather than a reported anomaly. `PromptBatch` for
 * the classifier is built from the result of this function, never from a
 * live store query, which is what keeps "the set of prompts sent is explicit
 * and reviewable" a property of the file on disk rather than a convention.
 */
export function parseSampleArtifact(raw: string): SampleArtifact {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new FatalError('our-schema-violation', 'sample artifact is not valid JSON', { cause })
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new FatalError('our-schema-violation', 'sample artifact must be a JSON object')
  }

  const record = parsed as Record<string, unknown>
  const spec = record.spec
  const items = record.items

  if (spec === null || typeof spec !== 'object' || !Array.isArray(items)) {
    throw new FatalError('our-schema-violation', 'sample artifact missing spec or items')
  }

  const specRecord = spec as Record<string, unknown>
  const n = specRecord.n
  const seed = specRecord.seed
  const strategy = parseStrategy(specRecord.strategy)
  const id = specRecord.id

  if (typeof n !== 'number' || typeof seed !== 'number') {
    throw new FatalError('our-schema-violation', 'sample artifact spec: n and seed must be numbers')
  }
  if (id !== undefined && typeof id !== 'number') {
    throw new FatalError(
      'our-schema-violation',
      'sample artifact spec: id must be a number when present',
    )
  }

  const parsedSpec: SampleSpec =
    id === undefined ? { n, seed, strategy } : { id: asLabelSetId(id), n, seed, strategy }

  const parsedItems: SampleItem[] = items.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      throw new FatalError(
        'our-schema-violation',
        `sample artifact item ${String(index)} is not an object`,
      )
    }
    const itemRecord = raw as Record<string, unknown>
    const promptUuid = itemRecord.promptUuid
    const position = itemRecord.position
    const text = itemRecord.text
    const hash = itemRecord.promptSha256

    if (
      typeof promptUuid !== 'string' ||
      typeof position !== 'number' ||
      typeof text !== 'string' ||
      typeof hash !== 'string'
    ) {
      throw new FatalError(
        'our-schema-violation',
        `sample artifact item ${String(index)} has the wrong shape`,
      )
    }

    return {
      promptUuid: promptUuid as SampleItem['promptUuid'],
      position,
      text,
      promptSha256: hash,
    }
  })

  return { spec: parsedSpec, items: parsedItems }
}
