import { extractText, promptSha256 } from '../corpus/text.ts'
import {
  HUMAN_PROMPT_SOURCES,
  type Prompt,
  type PromptSource,
  type SampleItem,
} from '../domain/index.ts'
import { FatalError } from '../domain/index.ts'
import { createRng, sampleWithoutReplacement } from './random.ts'
import { serializeSample, type SampleArtifact } from './sample.ts'

/**
 * `label spotcheck` — criterion 2's filter spot-check (ateam-59k.1).
 *
 * Criterion 2 (spec:421-429) asks for 50 filter-ACCEPTED and 50 filter-
 * REJECTED prompts, judged blind. `label sample` already draws the accepted
 * side (`SAMPLE_PROMPT_FILTER`, `label/sample.ts`). This module draws the
 * REJECTED side and merges both into one artifact.
 *
 * WHY NOT A THIRD, JUDGE, SUBCOMMAND. The design this module implements was
 * reviewed with a `judge` TUI in scope and the TUI was CUT. Three reasons,
 * recorded here because a future reader will otherwise reinvent it:
 *
 *  1. Judging is data entry with no gate-integrity role. Blindness is already
 *     STRUCTURAL, not enforced by a UI: `SampleItem` (the shared shape this
 *     module reuses unmodified) has no verdict field, so there is nothing for
 *     a judging surface to accidentally leak. A TUI's only job would be
 *     collecting 100 yes/no answers into a file — exactly what a text editor
 *     already does, with no code to write or maintain.
 *  2. R1 records are TOOL-RESULT bodies (see `rejectionReason`'s R1 case) and
 *     can be enormous — arbitrary JSON blobs, sometimes megabytes. A
 *     terminal UI has to page or truncate that; an editor already does,
 *     natively, and better.
 *  3. A second interactive loop reintroduces the exact defect class `label
 *     review` was fixed for (bd ateam-cim.39: partial answers persisted as
 *     ground truth on a Ctrl-C or crash mid-item). `draw`/`score`'s answers
 *     file has no partial-item state to corrupt — the operator edits it with
 *     an ordinary editor's own save discipline, and `score` simply refuses a
 *     stub with any remaining `null` (see `parseAnswers`) rather than trying
 *     to resume a half-finished session.
 *
 * SCOPE: R1-R4 only, from `prompts WHERE is_human = 0`. Schema-mismatch
 * anomalies (records rejected before the filter ever saw them) are OUT — see
 * `bd show ateam-59k.1`'s settled-design comment, point 1, for the full
 * argument: corpus verify check 3 already catches that failure mode
 * structurally, over 100% of the population, which is strictly stronger than
 * 50 hand judgments at criterion 2's zero-disagreement bar.
 */

/** One of the four ways a record can fail `humanPromptText` while `isHuman === false`. */
export type RejectionReason = 'R1' | 'R2' | 'R3' | 'R4'

export const REJECTION_REASONS: readonly RejectionReason[] = ['R1', 'R2', 'R3', 'R4']

/**
 * The fields `rejectionReason` reads — deliberately the same shape
 * `humanPromptText` (`corpus/text.ts`) takes, so the two functions are
 * provably answering the same question over the same inputs. Built from a
 * stored `Prompt` by `toFields` below, never queried fresh: criterion 2 is a
 * check on the STORED verdict, not a live re-derivation.
 */
export interface RejectionFields {
  readonly originKind: string | null
  readonly source: PromptSource
  readonly text: string
}

function toFields(prompt: Prompt): RejectionFields {
  return { originKind: prompt.originKind, source: prompt.source, text: prompt.text }
}

/**
 * `(sessionId, uuid)` joined for comparison — the same key `label/sample.ts`'s
 * private `sortKey` uses, reimplemented rather than imported since that
 * function is not exported. A plain-string join (not the NUL-separated one
 * `sample.ts` uses) is sufficient here: this key only orders two already-
 * drawn arrays before a merge/shuffle, never compared against a value that
 * crossed the store boundary with its own collation, so the pathological-
 * session-id edge case `sample.ts`'s `KEY_SEPARATOR` doc comment guards
 * against does not apply to this internal use.
 */
function sortKey(prompt: Prompt): string {
  return `${prompt.sessionId} ${prompt.uuid}`
}

function sortByKey(prompts: readonly Prompt[]): Prompt[] {
  return [...prompts].sort((a, b) => {
    const ka = sortKey(a)
    const kb = sortKey(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

/**
 * Classifies a REJECTED prompt (`isHuman === false`) into one of R1-R4.
 *
 * Derived directly from `humanPromptText`'s three-clause AND
 * (`corpus/text.ts:121-129`) by walking its short-circuit in order and naming
 * the exit each clause takes when it is the one that fails:
 *
 *   if (originKind !== 'human') return null            // clause 1
 *   if (source === undefined) return null               // clause 2 (dead on stored data — see below)
 *   if (!HUMAN_PROMPT_SOURCES.has(source)) return null   // clause 2, continued
 *   return extractText(content)                          // clause 3
 *
 * R1 origin-not-human (`text.ts:122`): `originKind !== 'human'` — either
 *   `null` (the field was absent) or any OTHER string (`'task-notification'`,
 *   etc). Both are the SAME clause and the SAME code path in
 *   `humanPromptText`, but they are tested separately (`bd memories
 *   nullable-field-mutation-blindspot`): a plausible mutant narrows the check
 *   to `originKind === null` alone, which a test using only the null
 *   inhabitant cannot catch, because both inhabitants agree on that one
 *   input.
 * R2 source-not-human (`text.ts:124-126`): `originKind === 'human'` AND the
 *   source is one of the two NON-human members of the closed 6-source union
 *   — `'system'` or `'unknown'`. (`'sdk'` also fails this clause but gets
 *   its own reason, R3, below — see that case for why.)
 * R3 sdk-human-origin (`text.ts:124-126`, the discriminating cell):
 *   `originKind === 'human' && source === 'sdk'`. Spec:352 and
 *   `text.ts:116-119`'s doc comment both name this exact cell — three real
 *   records in the corpus with `origin.kind: 'human'` and
 *   `promptSource: 'sdk'` — as the one an OR-instead-of-AND implementation,
 *   or one trusting `origin` alone, gets wrong. Split out from R2 for that
 *   reason: R2 and R3 fail the identical clause in `humanPromptText`, but
 *   merging them would let a stratified draw under-sample the one cell
 *   criterion 2 exists to probe, defeating the entire reason stratification
 *   is by REASON rather than by `projectDir` (see this module's top comment
 *   and `bd ateam-59k.1`'s point 2).
 * R4 empty-extracted-text (`text.ts:128`, via `extractText` at
 *   `text.ts:91-104`): passed BOTH hard clauses — `originKind === 'human'`
 *   and `source` one of `HUMAN_PROMPT_SOURCES` — and lost only because
 *   `extractText` returned `null` (empty string content, or an array with no
 *   text block).
 *
 * TOTALITY: these four reasons partition the ENTIRE `isHuman === false`
 * population with no gap and no overlap. `Prompt.source` is `PromptSource`,
 * never `undefined` — `toPromptSource` (`corpus/text.ts:146-149`) is TOTAL
 * over `string | undefined` and always returns a member of the closed
 * six-member union, and `prompts.prompt_source` is `NOT NULL`
 * (`0001_init.sql:117`) — so `humanPromptText`'s clause 2
 * (`source === undefined`) can never fire against STORED data. That is what
 * makes R1/R2/R3 exhaustive over `originKind x source` with no residual
 * "clause 2, source undefined" case this function would otherwise have
 * nowhere to route: every `originKind !== 'human'` prompt is R1, every
 * `originKind === 'human'` prompt has a `source` that is either
 * `HUMAN_PROMPT_SOURCES` (continues to R4) or one of the two non-human
 * members (`'system'` -> R2, `'unknown'` -> R2, `'sdk'` -> R3) — R2 union R3
 * covers PromptSource minus HUMAN_PROMPT_SOURCES exactly, by construction.
 * No fifth reason exists for a REJECTED record to fall into.
 *
 * THE ONE HOLE, and it throws rather than silently misclassifying:
 * `originKind === 'human' && HUMAN_PROMPT_SOURCES.has(source) &&
 * extractText(text) !== null` means `humanPromptText` would have returned
 * non-null — i.e. `isHuman` should have been `true`. Reaching this function
 * with `isHuman === false` on such a record means the store's `is_human`
 * column and a fresh call to `humanPromptText` DISAGREE, which is exactly the
 * "two columns disagree about extractText" invariant this module's `score`
 * path treats as a live criterion-2 finding when it recurs at score time --
 * see `scoreSpotcheck`'s doc comment (`app/spotcheck.ts`) for the rescan
 * case, which is the SAME disagreement observed after the fact rather than
 * thrown.
 *
 * Also throws if called with `isHuman === true` — this function's domain is
 * "explain a rejection", and a caller asking it to explain an ACCEPTANCE is a
 * bug in the caller, not a corpus surprise to route through R1-R4.
 */
export function rejectionReason(fields: RejectionFields, isHuman: boolean): RejectionReason {
  if (isHuman) {
    throw new FatalError(
      'invariant-violation',
      'rejectionReason called with isHuman === true — this function explains rejections only',
    )
  }

  if (fields.originKind !== 'human') return 'R1'

  if (fields.source === 'sdk') return 'R3'
  if (!HUMAN_PROMPT_SOURCES.has(fields.source)) return 'R2'

  // originKind === 'human' && source in HUMAN_PROMPT_SOURCES: humanPromptText
  // would return extractText(content) here. A non-null result means the
  // store's is_human = 0 and a fresh humanPromptText both-true would
  // disagree — the store said "not human" for a record this same function,
  // called fresh, says IS human text. That is our invariant, not corpus data.
  if (extractText(fields.text) !== null) {
    throw new FatalError(
      'invariant-violation',
      'rejected prompt has originKind human, a human source, and non-empty extracted text — ' +
        'is_human and humanPromptText disagree',
    )
  }
  return 'R4'
}

/**
 * A single spotcheck item, POSITIONALLY IDENTICAL to `SampleItem` — same
 * four keys, same order, reused via `serializeSample` UNMODIFIED. See this
 * module's top comment for why adding a fifth (verdict) field here would
 * break blindness structurally rather than merely making it easier to get
 * wrong.
 */
export type SpotcheckItem = SampleItem

/** The frozen artifact `label spotcheck draw` writes to `--out`. */
export interface SpotcheckArtifact {
  readonly seed: number
  readonly items: readonly SpotcheckItem[]
}

/**
 * `(seed + lane * 0x9e3779b9 + 1) >>> 0` — the exact lane-seeding formula
 * `stratifiedDraw` uses (`label/sample.ts:131`), reused rather than
 * reinvented so the two stratified draws in this codebase derive per-stratum
 * randomness identically.
 *
 * LANES ARE FIXED PER REASON (R1=0, R2=1, R3=2, R4=3, accepted=4), never per
 * non-empty-stratum INDEX. `bd ateam-59k.1`'s settled design calls this out
 * explicitly: if lanes were assigned by iterating only the non-empty strata
 * in order, an empty R2 in one corpus would shift R3 onto R2's lane and R4
 * onto R3's — so the SAME seed draws a DIFFERENT stream for R3 depending on
 * whether R2 happened to be empty that day, silently breaking criterion 3's
 * byte-identity guarantee the moment corpus contents shift a stratum from
 * empty to non-empty (or vice versa) between two runs.
 */
const LANE = { R1: 0, R2: 1, R3: 2, R4: 3, accepted: 4 } as const

function laneSeed(seed: number, lane: number): number {
  return (seed + lane * 0x9e3779b9 + 1) >>> 0
}

/**
 * Splits n into k equal-ish shares with any remainder going to the LARGEST
 * bucket, then water-fills any share whose bucket cannot supply it.
 *
 * DISPROPORTIONATE BY DESIGN — this is NOT `stratifiedDraw`'s largest-
 * remainder proportional allocator (`label/sample.ts:109-124`), and must
 * never become it. R1 dominates the rejected population (every tool-result
 * user record lands here), so proportional allocation collapses to ~48 R1
 * and ~0-2 from everything else — missing R3 (the near-miss cell
 * `rejectionReason`'s doc comment names) entirely at realistic corpus sizes.
 * `floor(n/k)` per non-empty reason, remainder to the largest, is what
 * guarantees every non-empty reason gets a floor share regardless of its
 * true frequency.
 *
 * THE DEFECT COUNT THIS PRODUCES MUST NEVER BE DIVIDED BY n TO GET A RATE.
 * This draw is disproportionate on purpose — criterion 2 (spec:427) asks for
 * a COUNT of disagreements, not a percentage, precisely because a
 * disproportionate stratified sample cannot support a rate estimate over the
 * true population.
 *
 * WATER-FILL: a bucket smaller than its allocated share hands its shortfall
 * to the next round, spread across every OTHER bucket that still has
 * capacity — proportional to remaining room, rounded up per bucket and
 * trimmed against actual capacity — so a total below `n` is reached only
 * when every bucket combined cannot supply `n`, never merely because one
 * small bucket under-filled its own share and the shortfall went unclaimed.
 *
 * `bucketSizes` and the returned allocation share an index correspondence;
 * empty buckets (`size === 0`) receive `0` and contribute nothing to any
 * round, so the whole scheme degrades gracefully from four-way to three-way
 * (or fewer) stratification without a caller having to special-case "this
 * reason never occurs in this corpus".
 */
export function allocateStrata(n: number, bucketSizes: readonly number[]): number[] {
  const k = bucketSizes.length
  const nonEmptyCount = bucketSizes.filter((size) => size > 0).length
  const allocation = new Array<number>(k).fill(0)
  if (n <= 0 || nonEmptyCount === 0) return allocation

  const base = Math.floor(n / nonEmptyCount)
  let remainder = n - base * nonEmptyCount

  // Base share per non-empty bucket, remainder to the LARGEST bucket(s) --
  // deterministic tie-break on bucket SIZE (every non-empty bucket gets the
  // identical integer base share, so there is no fractional remainder to
  // break ties on the way stratifiedDraw's largest-remainder rounding does),
  // then on index, so the result never depends on array order alone.
  const order = bucketSizes
    .map((size, index) => ({ index, size }))
    .filter((entry) => entry.size > 0)
    .sort((a, b) => b.size - a.size || a.index - b.index)

  for (const { index } of order) {
    allocation[index] = base
  }
  for (const { index } of order) {
    if (remainder <= 0) break
    allocation[index] = (allocation[index] ?? 0) + 1
    remainder -= 1
  }

  // Water-fill: repeatedly clamp every over-allocated bucket down to its
  // actual size and redistribute the shortfall across buckets with spare
  // capacity, largest-capacity-first, until nothing changes. Bounded by k
  // iterations — each pass either finishes or permanently exhausts at least
  // one bucket's capacity, so the loop cannot cycle.
  for (let pass = 0; pass < k; pass += 1) {
    let shortfall = 0
    for (let i = 0; i < k; i += 1) {
      const size = bucketSizes[i] ?? 0
      const alloc = allocation[i] ?? 0
      if (alloc > size) {
        shortfall += alloc - size
        allocation[i] = size
      }
    }
    if (shortfall <= 0) break

    const capacity = bucketSizes
      .map((size, index) => ({ index, room: size - (allocation[index] ?? 0) }))
      .filter((entry) => entry.room > 0)
      .sort((a, b) => b.room - a.room || a.index - b.index)

    if (capacity.length === 0) break // every bucket exhausted; total legitimately < n

    let remaining = shortfall
    for (const { index, room } of capacity) {
      if (remaining <= 0) break
      const grant = Math.min(room, Math.ceil(remaining / capacity.length))
      allocation[index] = (allocation[index] ?? 0) + grant
      remaining -= grant
    }
    // Any leftover after one proportional pass (rounding) goes to the single
    // largest-capacity bucket, which the outer `pass` loop's next iteration
    // re-validates against that bucket's actual size.
    if (remaining > 0) {
      const first = capacity[0]
      if (first !== undefined) allocation[first.index] = (allocation[first.index] ?? 0) + remaining
    }
  }

  return allocation
}

/**
 * Draws the REJECTED half: `nPerSide` prompts stratified by R1-R4.
 *
 * `rejected` must already be `is_human = 0` (the caller's job, mirroring
 * `drawSample`'s doc comment for the accepted side) — this function does not
 * query the store itself. Sorted by the SAME `(sessionId, uuid)` key
 * `sortForSampling` uses before any bucketing, for the identical reason that
 * function states: a deterministic per-bucket shuffle of a nondeterministic
 * bucket ORDER is still nondeterministic.
 */
function drawRejected(
  rejected: readonly Prompt[],
  nPerSide: number,
  seed: number,
): { readonly drawn: Prompt[]; readonly bucketSizes: Readonly<Record<RejectionReason, number>> } {
  const sorted = sortByKey(rejected)

  const buckets: Record<RejectionReason, Prompt[]> = { R1: [], R2: [], R3: [], R4: [] }
  for (const prompt of sorted) {
    const reason = rejectionReason(toFields(prompt), prompt.isHuman)
    buckets[reason].push(prompt)
  }

  const bucketSizes: Readonly<Record<RejectionReason, number>> = {
    R1: buckets.R1.length,
    R2: buckets.R2.length,
    R3: buckets.R3.length,
    R4: buckets.R4.length,
  }
  const allocation = allocateStrata(
    nPerSide,
    REJECTION_REASONS.map((reason) => bucketSizes[reason]),
  )

  const drawn: Prompt[] = []
  REJECTION_REASONS.forEach((reason, index) => {
    const take = allocation[index] ?? 0
    if (take <= 0) return
    const rng = createRng(laneSeed(seed, LANE[reason]))
    drawn.push(...sampleWithoutReplacement(buckets[reason], take, rng))
  })

  return { drawn, bucketSizes }
}

export interface SpotcheckDrawResult {
  readonly artifact: SpotcheckArtifact
  /** Per-reason population sizes BEFORE allocation — for the operator-facing warning on a short stratum. */
  readonly rejectedBucketSizes: Readonly<Record<RejectionReason, number>>
  readonly acceptedDrawn: number
  readonly rejectedDrawn: number
}

/**
 * Draws `nPerSide` accepted + `nPerSide` rejected prompts, merges, sorts
 * canonically, and shuffles ONCE.
 *
 * `accepted` and `rejected` are pre-filtered populations — `is_human = 1`
 * and `is_human = 0` respectively, both depth-1 and final-path-only --
 * supplied by the caller exactly as `drawSample`'s doc comment requires for
 * the parallel accepted-only draw. This function performs NO store query.
 *
 * SORT BEFORE SHUFFLE, same discipline as `drawSample`
 * (`label/sample.ts:158-159`): both halves are combined and re-sorted by
 * `(sessionId, uuid)` before the merged shuffle runs, so "forgot to shuffle"
 * degrades to an INTERLEAVED-but-still-partially-grouped order rather than a
 * fully verdict-ordered one (accepted first, rejected second) that would leak
 * the verdict through position alone.
 *
 * ONE shuffle over the MERGED hundred, using `seed` directly — not two
 * separate per-side shuffles concatenated, which would leave a detectable
 * boundary (e.g. positions 0-49 always drawn from one half) even after
 * shuffling each half internally.
 */
export function drawSpotcheck(
  accepted: readonly Prompt[],
  rejected: readonly Prompt[],
  nPerSide: number,
  seed: number,
): SpotcheckDrawResult {
  const acceptedSorted = sortByKey(accepted)
  const acceptedRng = createRng(laneSeed(seed, LANE.accepted))
  const acceptedDrawn = sampleWithoutReplacement(acceptedSorted, nPerSide, acceptedRng)

  const { drawn: rejectedDrawn, bucketSizes } = drawRejected(rejected, nPerSide, seed)

  const merged = sortByKey([...acceptedDrawn, ...rejectedDrawn])

  const shuffleRng = createRng(seed)
  const shuffled = sampleWithoutReplacement(merged, merged.length, shuffleRng)

  const items: SpotcheckItem[] = shuffled.map((prompt, index) => ({
    promptUuid: prompt.uuid,
    position: index,
    text: prompt.text,
    // Computed from the normalizer's stored text via the shared hasher, never
    // reimplemented — same discipline as drawSample (label/sample.ts:170-173).
    promptSha256: promptSha256(prompt.text),
  }))

  return {
    artifact: { seed, items },
    rejectedBucketSizes: bucketSizes,
    acceptedDrawn: acceptedDrawn.length,
    rejectedDrawn: rejectedDrawn.length,
  }
}

/**
 * Canonical JSON serialization of a spotcheck artifact — `serializeSample`
 * UNMODIFIED, over a `SampleArtifact`-shaped view of `SpotcheckArtifact`.
 *
 * `spec.strategy: 'stratified'` REUSES the existing `label_sets.strategy`
 * CHECK constraint value (`0001_init.sql:177`) rather than a new one: this
 * draw genuinely IS stratified, just on rejection reason instead of project,
 * and `bd ateam-59k.1`'s settled design (point 4) is explicit that a new
 * strategy name would be a schema-changing migration requiring ask-first
 * (spec:399) for an artifact that is never persisted to `label_sets` in the
 * first place (see this module's top comment, and `runSpotcheckDraw` in
 * `app/spotcheck.ts` for why NO `LabelApi` call is ever made). `spec.id` is
 * never set — there is no label set id, because there is no label set.
 *
 * `n` is `items.length` (`2 * nPerSide` on a full-population corpus), NOT
 * `nPerSide` — `serializeSample`'s `spec.n` documents "number of prompts to
 * draw" for `label sample`, and this artifact's `items` array is the MERGED
 * hundred, so `n` here means the same thing a reader of that field already
 * expects: how many items are in `items`.
 */
export function serializeSpotcheck(artifact: SpotcheckArtifact): string {
  const asSample: SampleArtifact = {
    spec: { n: artifact.items.length, seed: artifact.seed, strategy: 'stratified' },
    items: artifact.items,
  }
  return serializeSample(asSample)
}

// — Answers stub -------------------------------------------------------

/**
 * One item's judgment slot in the answers file: `true`/`false` once judged,
 * `null` while still blank. The stub `draw` writes has every item `null`;
 * `score` (`app/spotcheck.ts`) refuses to run against a file with any `null`
 * remaining, rather than silently scoring a partial judgment as though it
 * were complete.
 */
export interface AnswerEntry {
  readonly promptUuid: string
  readonly human: boolean | null
}

/** The answers artifact `draw` writes beside `--out`, and `score` reads back via `--answers`. */
export interface AnswersStub {
  readonly seed: number
  readonly answers: readonly AnswerEntry[]
}

/**
 * Builds the answers stub: the 100 `promptUuid`s in SHUFFLED (i.e. artifact)
 * order, each with `human: null`.
 *
 * SHUFFLED, not sorted, and not grouped by verdict — the answers file order
 * must match the artifact's `position` order exactly, or an operator
 * comparing the two side by side (which `bd ateam-59k.1`'s design assumes:
 * "the operator fills it in an editor") would be looking at a different item
 * in each file for the same line number. Taking `artifact.items` directly
 * (already in final position order) rather than re-deriving order here is
 * what guarantees that.
 */
export function buildAnswersStub(artifact: SpotcheckArtifact): AnswersStub {
  return {
    seed: artifact.seed,
    answers: artifact.items.map((item) => ({ promptUuid: item.promptUuid, human: null })),
  }
}

/**
 * Canonical JSON serialization of an answers stub/file. Same wire convention
 * as every other artifact in this codebase (`serializeSample`,
 * `serializeSampleMeta`): `JSON.stringify(..., null, 2)` plus a trailing
 * newline.
 */
export function serializeAnswers(answers: AnswersStub): string {
  return `${JSON.stringify(answers, null, 2)}\n`
}

/**
 * Parses an answers file — either the stub `draw` wrote, mid-edit, or fully
 * judged. Does NOT reject remaining `null`s itself: `score`
 * (`app/spotcheck.ts`) is the one place that decision belongs, because
 * "refuse a stub with any remaining null" is a SCORING precondition, not a
 * parsing one, and a future caller that only wants to inspect progress (e.g.
 * "how many are left") would have no way to ask this function for a partial
 * parse if it threw here instead.
 *
 * This IS our data — written by `serializeAnswers`, then hand-edited by the
 * operator, but never externally supplied — so a shape violation is fatal
 * (`FatalError('our-schema-violation')`), matching `parseSampleArtifact`'s
 * discipline for the identical reason.
 */
export function parseAnswers(raw: string): AnswersStub {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new FatalError('our-schema-violation', 'answers file is not valid JSON', { cause })
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new FatalError('our-schema-violation', 'answers file must be a JSON object')
  }

  const record = parsed as Record<string, unknown>
  const seed = record.seed
  const answers = record.answers

  if (typeof seed !== 'number' || !Array.isArray(answers)) {
    throw new FatalError('our-schema-violation', 'answers file missing seed or answers')
  }

  const parsedAnswers: AnswerEntry[] = answers.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      throw new FatalError(
        'our-schema-violation',
        `answers file entry ${String(index)} is not an object`,
      )
    }
    const entryRecord = raw as Record<string, unknown>
    const promptUuid = entryRecord.promptUuid
    const human = entryRecord.human

    if (typeof promptUuid !== 'string') {
      throw new FatalError(
        'our-schema-violation',
        `answers file entry ${String(index)} has a non-string promptUuid`,
      )
    }
    if (human !== null && typeof human !== 'boolean') {
      throw new FatalError(
        'our-schema-violation',
        `answers file entry ${String(index)} has a non-boolean, non-null human field`,
      )
    }

    return { promptUuid, human }
  })

  return { seed, answers: parsedAnswers }
}
