import { expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  type Label,
  type LabelSetId,
  type SampleItem,
  type SampleSpec,
} from '../../src/domain/index.ts'
import type { LabelApi } from '../../src/store/types.ts'

/**
 * Executable semantics for `LabelApi`, run against every implementation.
 *
 * Two implementations of this interface exist by design and they are built by
 * different agents in the same wave: the SQLite store, and the in-memory fake
 * the label tooling tests against. Serializing those two agents behind a
 * thirty-line object would be a bad trade, so they run in parallel — but then
 * nothing stops them disagreeing about semantics the interface does not state,
 * and the disagreement surfaces at integration, which is the most expensive
 * possible moment.
 *
 * Doc comments cannot close that gap. "The store assigns the id" is satisfied
 * equally by a fake that assigns it and a fake that ignores the caller's — one
 * of which is wrong, and prose cannot fail. These assertions can.
 *
 * Call from inside a `describe` block, passing a factory that yields a fresh,
 * empty implementation each time:
 *
 *   describe('sqlite labels', () => {
 *     assertLabelApiContract(() => openStore({ path: ':memory:' }).labels)
 *   })
 */

/** A sample item with overridable fields, so tests state only what they mean. */
function item(position: number, overrides: Partial<SampleItem> = {}): SampleItem {
  const uuid = `00000000-0000-4000-8000-${String(position).padStart(12, '0')}`
  return {
    promptUuid: asRecordUuid(uuid),
    position,
    text: `prompt ${String(position)}`,
    promptSha256: `sha-${String(position)}`,
    ...overrides,
  }
}

function label(sampleItem: SampleItem, overrides: Partial<Label> = {}): Label {
  return {
    promptUuid: sampleItem.promptUuid,
    labeler: 'human',
    labeledAt: '2026-08-04T00:00:00.000Z',
    promptSha256: sampleItem.promptSha256,
    isFeedback: false,
    tier: null,
    crossProject: null,
    dimension: null,
    polarity: null,
    ...overrides,
  }
}

const SPEC: SampleSpec = { n: 3, seed: 42, strategy: 'uniform' }

/**
 * Registers the `LabelApi` contract as `it()` blocks in the calling suite.
 *
 * `makeLabels` must return a FRESH implementation per call — these assertions
 * assume an empty starting state and would otherwise leak between cases.
 */
export function assertLabelApiContract(makeLabels: () => LabelApi): void {
  it('assigns the label set id itself and ignores any id on the spec', () => {
    // Three sources could plausibly own this id — SampleSpec.id, this return
    // value, and the INTEGER PRIMARY KEY column. An implementation that
    // honours spec.id passes every single-sample test and collides on the
    // second draw, which is why it is asserted rather than described.
    const labels = makeLabels()
    const assigned = labels.createSample({ ...SPEC, id: asLabelSetId(999) }, [item(1)])
    expect(assigned).not.toBe(999)
  })

  it('assigns distinct ids to successive samples', () => {
    const labels = makeLabels()
    const first = labels.createSample(SPEC, [item(1)])
    const second = labels.createSample(SPEC, [item(1)])
    expect(first).not.toBe(second)
  })

  it('returns sample items ordered by position, whatever order they went in', () => {
    // A resumed labeling session must present prompts in the sequence it
    // started with. Insertion order is not that guarantee: the store may
    // return rows in index order, and the sampler may hand them over shuffled.
    const labels = makeLabels()
    const id = labels.createSample(SPEC, [item(3), item(1), item(2)])
    expect(labels.sampleItems(id).map((entry) => entry.position)).toEqual([1, 2, 3])
  })

  it('freezes the sampled text and hash rather than reading them live', () => {
    const labels = makeLabels()
    const frozen = item(1, { text: 'as drawn', promptSha256: 'hash-at-draw-time' })
    const id = labels.createSample(SPEC, [frozen])

    const [read] = labels.sampleItems(id)
    expect(read?.text).toBe('as drawn')
    expect(read?.promptSha256).toBe('hash-at-draw-time')
  })

  it('returns an empty list for an unknown label set rather than throwing', () => {
    const labels = makeLabels()
    expect(labels.sampleItems(asLabelSetId(4242))).toEqual([])
  })

  it('replaces rather than duplicates when the same key is labeled twice', () => {
    // The resumability guarantee. If this inserted instead of replacing, a
    // re-labeled prompt would end up with two contradictory rows and the
    // agreement statistics would silently count one prompt twice.
    const labels = makeLabels()
    const entry = item(1)
    const id = labels.createSample(SPEC, [entry])

    labels.upsertLabel(id, label(entry, { isFeedback: false }))
    labels.upsertLabel(id, label(entry, { isFeedback: true, notes: 'changed my mind' }))

    const rows = labels.labels(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.isFeedback).toBe(true)
  })

  it('keeps human and machine labels for the same prompt as separate rows', () => {
    // Anti-anchoring depends on this: the machine pass writes alongside the
    // human's ground truth and must never overwrite it.
    const labels = makeLabels()
    const entry = item(1)
    const id = labels.createSample(SPEC, [entry])

    labels.upsertLabel(id, label(entry, { labeler: 'human', isFeedback: true }))
    labels.upsertLabel(id, label(entry, { labeler: 'machine:claude-haiku-4-5', isFeedback: false }))

    expect(labels.labels(id)).toHaveLength(2)
    expect(labels.labels(id, 'human')).toHaveLength(1)
    expect(labels.labels(id, 'human')[0]?.isFeedback).toBe(true)
    expect(labels.labels(id, 'machine:claude-haiku-4-5')[0]?.isFeedback).toBe(false)
  })

  it('preserves the label hash verbatim, including when it disagrees with the item', () => {
    // `label report` hard-fails on a mismatch between these two hashes. An
    // implementation that recomputed the hash on write, or copied it from the
    // item, would make that check tautological — it would always pass, and the
    // misalignment it exists to catch would ship silently.
    const labels = makeLabels()
    const entry = item(1, { promptSha256: 'hash-at-draw-time' })
    const id = labels.createSample(SPEC, [entry])

    labels.upsertLabel(id, label(entry, { promptSha256: 'hash-at-label-time' }))

    expect(labels.labels(id)[0]?.promptSha256).toBe('hash-at-label-time')
    expect(labels.sampleItems(id)[0]?.promptSha256).toBe('hash-at-draw-time')
  })

  it('keeps label sets independent of one another', () => {
    const labels = makeLabels()
    const entry = item(1)
    const first = labels.createSample(SPEC, [entry])
    const second = labels.createSample(SPEC, [entry])

    labels.upsertLabel(first, label(entry, { isFeedback: true }))

    expect(labels.labels(first)).toHaveLength(1)
    expect(labels.labels(second)).toHaveLength(0)
  })

  it('returns no labels for a set that has none', () => {
    const labels = makeLabels()
    const id: LabelSetId = labels.createSample(SPEC, [item(1)])
    expect(labels.labels(id)).toEqual([])
  })
}
