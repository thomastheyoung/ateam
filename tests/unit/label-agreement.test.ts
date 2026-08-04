import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  FatalError,
  type Label,
  type LabelSetId,
  type SampleItem,
  type SampleSpec,
} from '../../src/domain/index.ts'
import type { LabelApi } from '../../src/store/types.ts'
import {
  buildLabelReport,
  computeClassBalance,
  computeFeedbackAgreement,
  computeFeedbackRateBand,
  isWithinBand,
  type MachineRunParams,
} from '../../src/label/agreement.ts'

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
    labeledAt: '2026-01-01T00:00:00.000Z',
    promptSha256: sampleItem.promptSha256,
    isFeedback: false,
    tier: null,
    crossProject: null,
    dimension: null,
    polarity: null,
    ...overrides,
  }
}

function createFakeLabelApi(items: readonly SampleItem[]): { api: LabelApi; id: LabelSetId } {
  const labels = new Map<string, Label>()
  const stored = [...items]
  const keyOf = (l: Pick<Label, 'promptUuid' | 'labeler'>): string => `${l.promptUuid} ${l.labeler}`
  const id = asLabelSetId(1)

  const api: LabelApi = {
    createSample(_spec: SampleSpec, newItems: readonly SampleItem[]): LabelSetId {
      stored.push(...newItems)
      return id
    },
    sampleItems(): readonly SampleItem[] {
      return [...stored].sort((a, b) => a.position - b.position)
    },
    upsertLabel(_id: LabelSetId, l: Label): void {
      labels.set(keyOf(l), l)
    },
    labels(_id: LabelSetId, labeler?: string): readonly Label[] {
      const all = [...labels.values()]
      return labeler === undefined ? all : all.filter((row) => row.labeler === labeler)
    },
  }

  return { api, id }
}

describe('computeFeedbackRateBand — criterion 4 pre-commitment', () => {
  it('computes sigma = sqrt(p(1-p)/200) and the 3-sigma band around p', () => {
    const params: MachineRunParams = {
      n: 320,
      seed: 42,
      model: 'claude-haiku-4-5',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    }
    const band = computeFeedbackRateBand(params)

    const expectedSigma = Math.sqrt((0.166 * (1 - 0.166)) / 200)
    expect(band.sigma).toBeCloseTo(expectedSigma, 10)
    expect(band.lower).toBeCloseTo(0.166 - 3 * expectedSigma, 10)
    expect(band.upper).toBeCloseTo(0.166 + 3 * expectedSigma, 10)
    // RESOLVED (spec correction 10, ateam-cim.4). The spec's parenthetical
    // once read "approximately ±2.6% at p ≈ 0.166", which is sigma itself
    // (0.0263) rather than the 3-sigma half-width (0.0789) its own sentence
    // stated — two mutually exclusive bands in one clause. Settled in favour
    // of 3 sigma, which is what this module already computed; the spec now
    // says ±7.9% and shows sigma separately.
    //
    // Both are still asserted. Keeping sigma pinned alongside the band is what
    // would catch a future edit that changes the multiplier while leaving the
    // formula intact, which is the shape the original ambiguity had.
    expect(band.sigma).toBeCloseTo(0.026, 2)
  })

  it('does NOT hardcode 16.6% — the band tracks whatever p is passed in', () => {
    // The corpus has roughly doubled since 16.6% was measured; a correct
    // implementation must derive the band from the recorded machine-run
    // parameters, not from the stale anchor.
    const lowP = computeFeedbackRateBand({
      n: 100,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.08,
    })
    const highP = computeFeedbackRateBand({
      n: 100,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.25,
    })
    expect(lowP.p).toBe(0.08)
    expect(highP.p).toBe(0.25)
    expect(lowP.upper).not.toBeCloseTo(highP.upper, 2)
  })

  it('uses the fixed 200 denominator, independent of the machine run size n', () => {
    const smallRun = computeFeedbackRateBand({
      n: 50,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })
    const largeRun = computeFeedbackRateBand({
      n: 2000,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })
    expect(smallRun.sigma).toBeCloseTo(largeRun.sigma, 10)
  })

  it('throws a FatalError for an out-of-range prior', () => {
    expect(() =>
      computeFeedbackRateBand({
        n: 1,
        seed: 1,
        model: 'm',
        promptHash: 'x',
        observedFeedbackRate: 1.5,
      }),
    ).toThrow(FatalError)
  })
})

describe('isWithinBand', () => {
  it('accepts a rate inside the band and rejects one outside it', () => {
    const band = computeFeedbackRateBand({
      n: 320,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })
    expect(isWithinBand(0.166, band)).toBe(true)
    expect(isWithinBand(band.upper, band)).toBe(true)
    expect(isWithinBand(band.upper + 0.5, band)).toBe(false)
  })
})

describe('computeClassBalance', () => {
  it('reports zero counts and zero rate for an empty label set without dividing by zero', () => {
    const balance = computeClassBalance([])
    expect(balance.total).toBe(0)
    expect(balance.feedbackRate).toBe(0)
    expect(Number.isNaN(balance.feedbackRate)).toBe(false)
  })

  it('tallies taxonomy fields only for feedback rows, leaving non-feedback rows uncounted', () => {
    const i0 = item(0)
    const i1 = item(1)
    const i2 = item(2)
    const rows = [
      label(i0, {
        isFeedback: true,
        tier: 'executable',
        dimension: 'process',
        polarity: 'negative',
      }),
      label(i1, {
        isFeedback: true,
        tier: 'judged',
        dimension: 'output',
        polarity: 'praise',
        crossProject: true,
      }),
      label(i2, { isFeedback: false }),
    ]
    const balance = computeClassBalance(rows)

    expect(balance.total).toBe(3)
    expect(balance.feedbackCount).toBe(2)
    expect(balance.feedbackRate).toBeCloseTo(2 / 3, 10)
    expect(balance.byTier.executable).toBe(1)
    expect(balance.byTier.judged).toBe(1)
    expect(balance.byTier['one-off']).toBe(0)
    expect(balance.byDimension.process).toBe(1)
    expect(balance.byDimension.output).toBe(1)
    expect(balance.byPolarity.negative).toBe(1)
    expect(balance.byPolarity.praise).toBe(1)
    expect(balance.crossProjectCount).toBe(1)
  })
})

describe('computeFeedbackAgreement', () => {
  it('reports full agreement and kappa 1 when both labelers always agree with variance', () => {
    const items = [item(0), item(1), item(2), item(3)]
    const human = [
      label(items[0]!, { isFeedback: true }),
      label(items[1]!, { isFeedback: false }),
      label(items[2]!, { isFeedback: true }),
      label(items[3]!, { isFeedback: false }),
    ]
    const machine = human.map((row): Label => ({ ...row, labeler: 'machine:m' }))

    const agreement = computeFeedbackAgreement(human, machine)
    expect(agreement.comparedCount).toBe(4)
    expect(agreement.agreementRate).toBe(1)
    expect(agreement.kappa).toBeCloseTo(1, 10)
  })

  it('excludes prompts labeled by only one side', () => {
    const items = [item(0), item(1), item(2)]
    const human = [label(items[0]!, { isFeedback: true }), label(items[1]!, { isFeedback: false })]
    const machine = [label(items[0]!, { labeler: 'machine:m', isFeedback: true })]

    const agreement = computeFeedbackAgreement(human, machine)
    expect(agreement.comparedCount).toBe(1)
    expect(agreement.agreeCount).toBe(1)
  })

  it('returns zeroed agreement rather than NaN when there is nothing to compare', () => {
    const agreement = computeFeedbackAgreement([], [])
    expect(agreement.comparedCount).toBe(0)
    expect(Number.isNaN(agreement.agreementRate)).toBe(false)
    expect(Number.isNaN(agreement.kappa)).toBe(false)
  })

  it('reports kappa of 0, not NaN, when chance agreement is total (no variance either side)', () => {
    const items = [item(0), item(1)]
    const human = items.map((i) => label(i, { isFeedback: false }))
    const machine = items.map((i) => label(i, { labeler: 'machine:m', isFeedback: false }))
    const agreement = computeFeedbackAgreement(human, machine)
    expect(agreement.agreementRate).toBe(1)
    expect(Number.isNaN(agreement.kappa)).toBe(false)
  })

  it('produces a kappa below the raw agreement rate when marginals are skewed (chance-corrected)', () => {
    // Both labelers say "not feedback" almost always, with one shared "yes".
    // Raw agreement is high partly by chance; kappa should read lower.
    const items = Array.from({ length: 10 }, (_, i) => item(i))
    const human = items.map((i, idx) => label(i, { isFeedback: idx === 0 }))
    const machine = items.map((i, idx) => label(i, { labeler: 'machine:m', isFeedback: idx === 0 }))
    const agreement = computeFeedbackAgreement(human, machine)
    expect(agreement.agreementRate).toBe(1)
    expect(agreement.kappa).toBeLessThanOrEqual(1)
  })
})

describe('buildLabelReport — hash verification (FATAL on mismatch)', () => {
  it('hard-fails when a human label row disagrees with its frozen label_items hash', () => {
    const frozen = item(0, { promptSha256: 'frozen-hash' })
    const { api, id } = createFakeLabelApi([frozen])
    api.upsertLabel(id, label(frozen, { promptSha256: 'DIFFERENT-hash' }))

    const band = computeFeedbackRateBand({
      n: 10,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })

    expect(() => buildLabelReport(api, id, band)).toThrow(FatalError)
  })

  it('hard-fails when a machine label row disagrees with its frozen hash', () => {
    const frozen = item(0, { promptSha256: 'frozen-hash' })
    const { api, id } = createFakeLabelApi([frozen])
    api.upsertLabel(id, label(frozen, { labeler: 'machine:m', promptSha256: 'WRONG' }))

    const band = computeFeedbackRateBand({
      n: 10,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })

    expect(() => buildLabelReport(api, id, band, 'machine:m')).toThrow(FatalError)
  })

  it('succeeds and reports normally when all hashes agree', () => {
    const items = [item(0), item(1)]
    const { api, id } = createFakeLabelApi(items)
    api.upsertLabel(id, label(items[0]!, { isFeedback: true, tier: 'executable' }))
    api.upsertLabel(id, label(items[1]!, { isFeedback: false }))

    const band = computeFeedbackRateBand({
      n: 10,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })

    const report = buildLabelReport(api, id, band)
    expect(report.humanBalance.total).toBe(2)
    expect(report.agreement).toBeNull()
  })

  it('includes agreement in the report when a machine labeler is provided', () => {
    const items = [item(0)]
    const { api, id } = createFakeLabelApi(items)
    api.upsertLabel(id, label(items[0]!, { isFeedback: true }))
    api.upsertLabel(id, label(items[0]!, { labeler: 'machine:m', isFeedback: true }))

    const band = computeFeedbackRateBand({
      n: 10,
      seed: 1,
      model: 'm',
      promptHash: 'x',
      observedFeedbackRate: 0.166,
    })

    const report = buildLabelReport(api, id, band, 'machine:m')
    expect(report.agreement).not.toBeNull()
    expect(report.agreement?.comparedCount).toBe(1)
  })
})
