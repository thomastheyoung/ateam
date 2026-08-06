import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  FatalError,
  silentLogger,
  type Label,
  type LabelSetId,
  type MachineLabel,
  type PromptBatch,
  type SampleItem,
} from '../../src/domain/index.ts'
import type { Logger } from '../../src/domain/logging.ts'
import type { LabelApi } from '../../src/store/types.ts'
import { promptSha256 } from '../../src/corpus/text.ts'
import { serializeSample } from '../../src/label/sample.ts'
import { computeFeedbackRateBand } from '../../src/label/agreement.ts'
import type {
  ClassificationFailure,
  Classifier,
  ClassifyOptions,
  ClassifyResult,
  LlmCostSummary,
} from '../../src/llm/types.ts'
import type { RunnerReport } from '../../src/llm/runner.ts'
import {
  parseFeedbackRateBandRecord,
  runMachinePass,
  type FeedbackRateBandRecord,
  type MachinePassOptions,
} from '../../src/app/machine-pass.ts'

/**
 * `runMachinePass` is the tested half of `label machine-pass` — see
 * `app/machine-pass.ts`'s doc comment for why the decisions live here rather
 * than in `cli/label.ts`, which coverage never reaches.
 *
 * Every fake classifier below follows the house idiom (`app-sample.test.ts`):
 * a method the test should not reach throws `new Error('not expected')`,
 * rather than returning a default that would let a broken call site pass
 * silently.
 */

const ZERO_USAGE = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 }

/**
 * Builds n sample items with real, mutually-consistent hashes — the shape
 * both the artifact and the frozen label set must agree on.
 *
 * `uuidPrefix` exists so a test can build two sets that share NOTHING —
 * neither uuids nor text/hashes — to model a genuinely unrelated draw (the
 * "--in sample-a.json --label-set 2" mistake). The default prefix is shared
 * across calls, so two `sampleItems(n, text)` calls with different `text`
 * but the SAME default `uuidPrefix` produce IDENTICAL uuids and differ only
 * in text/hash — useful for isolating the hash guard from the uuid guard.
 */
function sampleItems(n: number, textPrefix = 'prompt text for', uuidPrefix = 'uuid'): SampleItem[] {
  return Array.from({ length: n }, (_, i) => {
    const uuid = `${uuidPrefix}-${String(i).padStart(4, '0')}`
    const text = `${textPrefix} ${uuid}`
    return {
      promptUuid: asRecordUuid(uuid),
      position: i,
      text,
      promptSha256: promptSha256(text),
    }
  })
}

function artifactBytes(
  items: readonly SampleItem[],
  spec = { n: items.length, seed: 1, strategy: 'uniform' as const },
) {
  return serializeSample({ spec, items })
}

/** Records classify() calls; throws on classify or runnerReport if the test does not expect them. */
function explodingClassifier(): Classifier & { readonly runnerReport?: () => RunnerReport } {
  return {
    classify: () => {
      throw new Error('not expected: classify() must not be called')
    },
    costSummary: () => {
      throw new Error('not expected: costSummary() must not be called')
    },
  }
}

/** A classifier that labels every item `isFeedback: false` and records call count/args. */
function fakeClassifier(options?: {
  readonly labelsFor?: (batch: PromptBatch) => readonly MachineLabel[]
  readonly failuresFor?: (batch: PromptBatch) => readonly ClassificationFailure[]
  readonly runnerReport?: RunnerReport
  readonly throwOn?: () => never
}): {
  readonly classifier: Classifier & { readonly runnerReport?: () => RunnerReport }
  readonly calls: { batch: PromptBatch; options: ClassifyOptions }[]
} {
  const calls: { batch: PromptBatch; options: ClassifyOptions }[] = []
  const cost: LlmCostSummary = { requests: 0, usage: ZERO_USAGE, byModel: {}, cacheHit: false }

  const classifier: Classifier & { readonly runnerReport?: () => RunnerReport } = {
    classify(batch: PromptBatch, opts: ClassifyOptions): Promise<ClassifyResult> {
      calls.push({ batch, options: opts })
      if (options?.throwOn !== undefined) options.throwOn()
      const labels = options?.labelsFor?.(batch) ?? []
      const failures = options?.failuresFor?.(batch) ?? []
      return Promise.resolve({ labels, failures, cost })
    },
    costSummary: () => cost,
    ...(options?.runnerReport !== undefined && { runnerReport: () => options.runnerReport! }),
  }

  return { classifier, calls }
}

/** A logger that records warn() calls without printing anything — mirrors app-sample.test.ts's recordingLogger(). */
function recordingLogger(): {
  readonly logger: Logger
  readonly warnings: { message: string; fields: Record<string, unknown> }[]
} {
  const warnings: { message: string; fields: Record<string, unknown> }[] = []
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields?: Record<string, unknown>) => {
      warnings.push({ message, fields: fields ?? {} })
    },
    error: () => undefined,
    child: () => logger,
  }
  return { logger, warnings }
}

function fakeLabels(frozen: readonly SampleItem[]): LabelApi {
  return {
    createSample: () => {
      throw new Error('not expected')
    },
    sampleItems: () => frozen,
    upsertLabel: () => {
      throw new Error('not expected')
    },
    labels: (): readonly Label[] => {
      throw new Error('not expected')
    },
  }
}

const LOGGER: Logger = silentLogger
const LABEL_SET_ID: LabelSetId = asLabelSetId(1)

function baseOptions(overrides?: Partial<MachinePassOptions>): MachinePassOptions {
  return {
    sampleBytes: artifactBytes(sampleItems(3)),
    sourcePath: 'data/samples/s.json',
    labelSetId: LABEL_SET_ID,
    runnerId: 'classifier-bulk',
    transport: 'claude-cli',
    modelRequested: 'claude-haiku-4-5',
    dryRun: false,
    ...overrides,
  }
}

describe('runMachinePass — dry-run spawns nothing', () => {
  it('calls the classifier zero times and reports count/path/hash/model/cost without touching LabelApi', async () => {
    const items = sampleItems(4)
    const bytes = artifactBytes(items)
    const { classifier, calls } = fakeClassifier()
    const explodingLabelsApi: LabelApi = {
      createSample: () => {
        throw new Error('not expected: LabelApi must not be touched on --dry-run')
      },
      sampleItems: () => {
        throw new Error('not expected: LabelApi must not be touched on --dry-run')
      },
      upsertLabel: () => {
        throw new Error('not expected')
      },
      labels: () => {
        throw new Error('not expected')
      },
    }

    const result = await runMachinePass(
      { classifier, labels: explodingLabelsApi, logger: LOGGER },
      baseOptions({ sampleBytes: bytes, dryRun: true }),
    )

    expect(calls).toHaveLength(0)
    expect(result.mode).toBe('dry-run')
    if (result.mode !== 'dry-run') throw new Error('unreachable')
    expect(result.itemCount).toBe(4)
    expect(result.sourcePath).toBe('data/samples/s.json')
    expect(result.sampleSha256).toBe(promptSha256(bytes))
    expect(result.model).toBe('claude-haiku-4-5')
    // 4 items * $0.0076/item, the MEASURED (not the earlier $0.0172-derived) rate.
    expect(result.estimatedCostUsd).toBeCloseTo(4 * 0.0076, 10)
  })

  it('the dry-run cost estimate is proportional to item count, not a flat number', async () => {
    const labels = fakeLabels([])

    const small = await runMachinePass(
      { classifier: explodingClassifier(), labels, logger: LOGGER },
      baseOptions({ sampleBytes: artifactBytes(sampleItems(1)), dryRun: true }),
    )
    const large = await runMachinePass(
      { classifier: explodingClassifier(), labels, logger: LOGGER },
      baseOptions({ sampleBytes: artifactBytes(sampleItems(10)), dryRun: true }),
    )

    if (small.mode !== 'dry-run' || large.mode !== 'dry-run') throw new Error('unreachable')
    expect(large.estimatedCostUsd).toBeCloseTo(small.estimatedCostUsd * 10, 10)
  })
})

describe('runMachinePass — the (promptUuid, promptSha256) cross-check is mandatory', () => {
  it('FATALs when --in has more items than the label set (also catchable by the per-item match check)', async () => {
    const frozen = sampleItems(2)
    const bytes = artifactBytes(sampleItems(3))
    const labels = fakeLabels(frozen)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(FatalError)
  })

  it('FATALs when --in has FEWER items than the label set — every parsed item matches fine, but the length guard is the ONLY check that can catch this', async () => {
    // Every item that IS in --in has a perfectly matching frozen row, so the
    // per-item loop below (missing-uuid / hash-mismatch) would find nothing
    // wrong and pass silently. Only the length comparison notices that the
    // label set carries MORE reviewed prompts than this file accounts for —
    // e.g. --in is a stale or truncated copy of the real sample.
    const frozen = sampleItems(3)
    const bytes = artifactBytes(frozen.slice(0, 2))
    const labels = fakeLabels(frozen)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(FatalError)
  })

  it('FATALs, with a message naming the ABSENT uuid, when a promptUuid in --in has no matching row in the label set', async () => {
    const frozen = sampleItems(3)
    // Same length, and item 1's promptSha256 is left EQUAL to a real frozen
    // hash (item 0's) — only its uuid is renamed to one the frozen set does
    // not have.
    //
    // WHY THE MESSAGE, NOT JUST `instanceof FatalError`, IS ASSERTED: if the
    // uuid guard (`frozenHash === undefined`) is deleted, `frozenHash` (typed
    // `string | undefined`) still flows into the NEXT check as `undefined`,
    // and `undefined !== item.promptSha256` is unconditionally true — so the
    // HASH guard's throw fires instead, also a `FatalError`, with a DIFFERENT
    // message (one that names "promptSha256 mismatch" and prints
    // `frozenHash` as the literal string "undefined"). A bare
    // `.rejects.toThrow(FatalError)` cannot tell these two throws apart —
    // that is exactly how the uuid guard was deletable with 19/19 green.
    // Asserting the uuid guard's own wording is what makes this test fail
    // when ONLY that guard is removed.
    const mismatched = frozen.map((item, i) =>
      i === 1
        ? {
            ...item,
            promptUuid: asRecordUuid('uuid-does-not-exist'),
            promptSha256: frozen[0]!.promptSha256,
          }
        : item,
    )
    const bytes = artifactBytes(mismatched)
    const labels = fakeLabels(frozen)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(/uuid-does-not-exist from --in has no matching row/)
  })

  it('FATALs when the SAME promptUuid carries a DIFFERENT promptSha256 (drifted text)', async () => {
    const frozen = sampleItems(3)
    // Same uuids, but item 0's text (and thus its hash) has drifted from what
    // the label set recorded at draw time.
    const drifted = frozen.map((item, i) =>
      i === 0
        ? {
            ...item,
            text: 'a completely different prompt',
            promptSha256: promptSha256('a completely different prompt'),
          }
        : item,
    )
    const bytes = artifactBytes(drifted)
    const labels = fakeLabels(frozen)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(FatalError)
  })

  it('does NOT fatal, and calls the classifier, when --in and --label-set fully agree', async () => {
    const items = sampleItems(3)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier, calls } = fakeClassifier()

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    expect(calls).toHaveLength(1)
    expect(result.mode).toBe('live')
  })

  it('FATALs when the label set itself carries duplicate promptUuid rows — a corrupt frozen set, not an --in problem', async () => {
    // A `Map` built from `frozenItems` SILENTLY COLLAPSES two rows sharing a
    // uuid into one entry — this guard is the only thing that notices, and
    // without it a corrupt label set (two `label_items` rows for the same
    // prompt, e.g. a botched migration) could pass the length check (if --in
    // also happens to have a duplicate) or simply cross-check against
    // whichever of the two frozen rows the Map happened to keep, silently
    // dropping the other. Neither the length guard nor the per-item loop can
    // detect this on their own — it is a property of `frozenItems` itself.
    const distinctFrozen = sampleItems(2)
    const corruptFrozen = [...distinctFrozen, distinctFrozen[0]!] // uuid-0000 appears twice
    const bytes = artifactBytes(distinctFrozen)
    const labels = fakeLabels(corruptFrozen)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(/duplicate promptUuid entries/)
  })

  it('a --label-set for a genuinely unrelated draw (--label-set 2 mistake) still fatals, on the UUID guard specifically', async () => {
    // Simulates "--in sample-a.json --label-set 2": the label set is a
    // real, well-formed 3-item set, just not the one --in was drawn from.
    // Differs in BOTH uuid and text/hash — an earlier version of this test
    // varied only `textPrefix`, which `sampleItems`' default `uuidPrefix`
    // leaves IDENTICAL across both calls (both produce uuid-0000..0002), so
    // the missing-uuid branch was never reached at all and only the hash
    // check fired. `uuidPrefix` makes the two draws disjoint in uuid space
    // too, which is what an actually-unrelated `label_sets` row would be.
    const inFile = sampleItems(3, 'sample A prompt', 'sample-a-uuid')
    const otherLabelSet = sampleItems(3, 'sample B prompt', 'sample-b-uuid')
    const bytes = artifactBytes(inFile)
    const labels = fakeLabels(otherLabelSet)

    await expect(
      runMachinePass(
        { classifier: explodingClassifier(), labels, logger: LOGGER },
        baseOptions({ sampleBytes: bytes }),
      ),
    ).rejects.toThrow(/sample-a-uuid-0000 from --in has no matching row/)
  })
})

describe('runMachinePass — band derived values recompute from p', () => {
  it('sigma/lower/upper match computeFeedbackRateBand applied to the SAME observed rate, always against the 200 denominator', async () => {
    const items = sampleItems(4)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    // 1 of 4 items is feedback => p = 0.25
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item, i) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: i === 0,
          tier: i === 0 ? 'one-off' : null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.9,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    expect(result.observedFeedbackRate).toBeCloseTo(0.25, 10)

    const expected = computeFeedbackRateBand({
      observedFeedbackRate: 0.25,
      n: 4,
      seed: 1,
      model: 'claude-haiku-4-5',
      promptHash: 'irrelevant-to-the-math',
    })
    expect(result.band.p).toBeCloseTo(expected.p, 10)
    expect(result.band.sigma).toBeCloseTo(expected.sigma, 10)
    expect(result.band.lower).toBeCloseTo(expected.lower, 10)
    expect(result.band.upper).toBeCloseTo(expected.upper, 10)
    // The 200 denominator is spec-fixed, not derived from this run's n=4 —
    // this is the value a hand-rolled sigma = sqrt(p(1-p)/4) would NOT match.
    const wrongSigma = Math.sqrt((0.25 * 0.75) / 4)
    expect(result.band.sigma).not.toBeCloseTo(wrongSigma, 6)
  })

  it('bandJson round-trips to the same band as the returned value (what actually gets committed)', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )
    if (result.mode !== 'live') throw new Error('unreachable')

    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.band).toEqual(result.band)
    expect(parsed.provenance.classifiedCount).toBe(result.classifiedCount)
  })
})

describe('runMachinePass — classifiedCount is the denominator, not n', () => {
  it('when some items fail, classifiedCount (labels.length) differs from n, and the band is computed over classifiedCount, not n', async () => {
    const items = sampleItems(4)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)

    // 3 of 4 items succeed (all isFeedback: true), 1 fails outright.
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.slice(0, 3).map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: true,
          tier: 'one-off',
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.8,
        })),
      failuresFor: (batch) => {
        const last = batch.items[3]
        if (last === undefined) return []
        return [{ itemId: last.id, reason: 'parse-failure', detail: 'boom' }]
      },
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    expect(result.classifiedCount).toBe(3)
    expect(result.classifiedCount).not.toBe(4) // n
    expect(result.failures).toHaveLength(1)

    // p = 3/3 = 1 (all 3 SUCCESSFUL classifications said isFeedback: true),
    // not 3/4 — proving the rate is computed over classifiedCount, not n.
    expect(result.observedFeedbackRate).toBeCloseTo(1, 10)

    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.provenance.n).toBe(4)
    expect(parsed.provenance.classifiedCount).toBe(3)
  })
})

describe('runMachinePass — warns via deps.logger on a reduced denominator (live path only)', () => {
  it('warns exactly once, naming n/classifiedCount/failureCount, when any item failed', async () => {
    const items = sampleItems(4)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { logger, warnings } = recordingLogger()
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.slice(0, 3).map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: true,
          tier: 'one-off',
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.8,
        })),
      failuresFor: (batch) => {
        const last = batch.items[3]
        if (last === undefined) return []
        return [{ itemId: last.id, reason: 'parse-failure', detail: 'boom' }]
      },
    })

    const result = await runMachinePass(
      { classifier, labels, logger },
      baseOptions({ sampleBytes: bytes }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.fields).toMatchObject({ n: 4, classifiedCount: 3, failureCount: 1 })
  })

  it('does NOT warn when every item succeeds', async () => {
    const items = sampleItems(3)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { logger, warnings } = recordingLogger()
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
    })

    await runMachinePass({ classifier, labels, logger }, baseOptions({ sampleBytes: bytes }))

    expect(warnings).toHaveLength(0)
  })
})

describe('runMachinePass — modelRequested/modelCanonical divergence survives into the record', () => {
  it('a RunnerReport with modelCanonical != modelRequested is NOT normalized away', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const runnerReport: RunnerReport = {
      runnerId: 'classifier-bulk',
      transport: 'claude-cli',
      modelRequested: 'claude-haiku-4-5',
      modelCanonical: 'claude-haiku-4-5-20251001', // the runtime's own, different, confirmed id
      usage: ZERO_USAGE,
      costUsd: 0.05,
    }
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
      runnerReport,
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes, modelRequested: 'claude-haiku-4-5' }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.provenance.runner.modelRequested).toBe('claude-haiku-4-5')
    expect(parsed.provenance.runner.modelCanonical).toBe('claude-haiku-4-5-20251001')
    expect(parsed.provenance.runner.modelCanonical).not.toBe(
      parsed.provenance.runner.modelRequested,
    )
  })

  it('when the classifier carries no runnerReport(), modelCanonical is null (indeterminate), never guessed from modelRequested', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
      // no runnerReport supplied
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes, modelRequested: 'claude-haiku-4-5' }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.provenance.runner.modelRequested).toBe('claude-haiku-4-5')
    expect(parsed.provenance.runner.modelCanonical).toBeNull()
  })

  it('the fallback RunnerReport (no runnerReport() on the classifier) takes transport from options.transport, not a hardcoded "claude-cli"', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
      // no runnerReport supplied — exercises defaultRunnerReport's fallback
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes, transport: 'codex-cli' }),
    )

    if (result.mode !== 'live') throw new Error('unreachable')
    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    // A hardcoded 'claude-cli' fallback would report this wrong for ANY
    // other transport passed as a bare Classifier — this pins that it does
    // not, using a transport ('codex-cli') that is not this suite's default.
    expect(parsed.provenance.runner.transport).toBe('codex-cli')
  })
})

describe('runMachinePass — the "partial" arm has no band field', () => {
  it('when classify() throws FatalError(llm-exhausted), the result is mode "partial" with no "band" key at all', async () => {
    const items = sampleItems(4)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      throwOn: () => {
        throw new FatalError('llm-exhausted', 'failure budget exceeded')
      },
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    expect(result.mode).toBe('partial')
    // Not merely "band is undefined" — the KEY must be absent, proving the
    // union (not an optional field on one shared shape) is what shipped.
    expect(Object.prototype.hasOwnProperty.call(result, 'band')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(result, 'bandJson')).toBe(false)
    if (result.mode !== 'partial') throw new Error('unreachable')
    // DISCRIMINATES from `artifact.items.length` (n=4): classify() throws
    // BEFORE returning any labels, per this module's own doc comment on why
    // 'partial' cannot recover per-item data through the frozen Classifier
    // interface — so 0, not n, is the only honest classifiedCount here. A
    // mutant substituting `artifact.items.length` would still read as a
    // plausible number (4) unless this specific value is pinned.
    expect(result.classifiedCount).toBe(0)
    expect(result.failures).toEqual([])
  })

  it('classifiedCount is 0, not n, even when n is different from 4 — pins the value, not just "not equal to something"', async () => {
    const items = sampleItems(7)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      throwOn: () => {
        throw new FatalError('llm-exhausted', 'failure budget exceeded')
      },
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    if (result.mode !== 'partial') throw new Error('unreachable')
    expect(result.classifiedCount).toBe(0)
    expect(result.classifiedCount).not.toBe(7) // n
  })

  it('the "partial" arm carries the REAL accumulated cost from costSummary(), not a fabricated zero', async () => {
    // cli-classifier.ts records usage/cost for every settled item BEFORE
    // checking the failure budget, so costSummary() reflects genuine spend
    // even though classify() itself throws past the budget and discards its
    // local labels/failures arrays. A 'partial' result that silently
    // reported a zeroed-out cost here would misrepresent money already
    // spent as money never spent — exactly the "fabricated recovery" this
    // module's own doc comment (on runMachinePass, "WHAT PRODUCES 'partial'
    // HERE") argues against.
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const realSpendSoFar: LlmCostSummary = {
      requests: 5,
      usage: { input: 1000, output: 200, cacheCreation: 50, cacheRead: 900 },
      byModel: { 'claude-haiku-4-5-20251001': 5 },
      cacheHit: true,
    }
    const classifier: Classifier & { readonly runnerReport?: () => RunnerReport } = {
      classify: () => {
        throw new FatalError('llm-exhausted', 'failure budget exceeded')
      },
      costSummary: () => realSpendSoFar,
    }

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    if (result.mode !== 'partial') throw new Error('unreachable')
    expect(result.cost).toEqual(realSpendSoFar)
    expect(result.cost.requests).toBe(5)
    expect(result.cost.requests).not.toBe(0)
  })

  it('a non-budget error from classify() propagates and is NOT swallowed into "partial"', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      throwOn: () => {
        throw new Error('subprocess exploded unexpectedly')
      },
    })

    await expect(
      runMachinePass({ classifier, labels, logger: LOGGER }, baseOptions({ sampleBytes: bytes })),
    ).rejects.toThrow('subprocess exploded unexpectedly')
  })

  it('a "live" result, by construction, DOES carry a band', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )

    expect(result.mode).toBe('live')
    expect(Object.prototype.hasOwnProperty.call(result, 'band')).toBe(true)
  })
})

describe('runMachinePass — machine-run.json carries confidence and full provenance', () => {
  it("machineRunJson includes each label's confidence, and provenance matches the band record's", async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item, i) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: i === 0,
          tier: i === 0 ? 'judged' : null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: i === 0 ? 0.93 : 0.12,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )
    if (result.mode !== 'live') throw new Error('unreachable')

    const runRecord = JSON.parse(result.machineRunJson) as {
      labels: readonly { confidence: number }[]
      provenance: { classifiedCount: number; labelSetId: number }
    }
    expect(runRecord.labels.map((l) => l.confidence).sort()).toEqual([0.12, 0.93])
    expect(runRecord.provenance.classifiedCount).toBe(2)
    expect(runRecord.provenance.labelSetId).toBe(LABEL_SET_ID)
  })
})

describe('runMachinePass — sampleSha256 hashes the raw bytes, never a re-serialization', () => {
  it('two byte-identical --in files produce the same sampleSha256; a re-serialization would not necessarily agree', async () => {
    const items = sampleItems(2)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER },
      baseOptions({ sampleBytes: bytes }),
    )
    if (result.mode !== 'live') throw new Error('unreachable')

    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.provenance.sampleSha256).toBe(promptSha256(bytes))
  })
})

describe('runMachinePass — now() is injected for deterministic runAt', () => {
  it('uses deps.now() verbatim when supplied', async () => {
    const items = sampleItems(1)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: false,
          tier: null,
          crossProject: null,
          dimension: null,
          polarity: null,
          confidence: 0.5,
        })),
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER, now: () => '2020-01-01T00:00:00.000Z' },
      baseOptions({ sampleBytes: bytes }),
    )
    if (result.mode !== 'live') throw new Error('unreachable')

    const parsed = JSON.parse(result.bandJson) as FeedbackRateBandRecord
    expect(parsed.provenance.runAt).toBe('2020-01-01T00:00:00.000Z')
  })
})

/**
 * `parseFeedbackRateBandRecord` — the read half of what `runMachinePass`
 * writes. Round-trips a REAL `bandJson` produced by `runMachinePass` itself
 * (with a stub classifier, per this suite's house idiom), rather than a
 * hand-built literal, so the parser is tested against exactly what the
 * serializer actually emits — a hand-built fixture could silently drift from
 * the real shape and let both sides agree by construction.
 */
describe('parseFeedbackRateBandRecord — round-trips runMachinePass output', () => {
  async function liveBandJson(): Promise<string> {
    const items = sampleItems(5)
    const bytes = artifactBytes(items)
    const labels = fakeLabels(items)
    const { classifier } = fakeClassifier({
      labelsFor: (batch) =>
        batch.items.slice(0, 2).map((item) => ({
          promptUuid: asRecordUuid(item.id),
          isFeedback: true,
          tier: 'judged',
          crossProject: false,
          dimension: 'output',
          polarity: 'negative',
          confidence: 0.9,
        })),
      runnerReport: {
        runnerId: 'classifier-bulk',
        transport: 'claude-cli',
        modelRequested: 'claude-haiku-4-5',
        modelCanonical: 'claude-haiku-4-5-20260101',
        usage: { input: 100, output: 20, cacheCreation: 0, cacheRead: 0 },
        costUsd: 0.05,
      },
    })

    const result = await runMachinePass(
      { classifier, labels, logger: LOGGER, now: () => '2026-01-01T00:00:00.000Z' },
      baseOptions({ sampleBytes: bytes }),
    )
    if (result.mode !== 'live') throw new Error('unreachable')
    return result.bandJson
  }

  it('parses a real bandJson back into a structurally-equal record, with labelSetId branded', async () => {
    const bandJson = await liveBandJson()
    const parsed = parseFeedbackRateBandRecord(bandJson)
    const rawParsed = JSON.parse(bandJson) as FeedbackRateBandRecord

    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.band).toEqual(rawParsed.band)
    expect(parsed.provenance.labelSetId).toBe(LABEL_SET_ID)
    expect(parsed.provenance.sampleSha256).toBe(rawParsed.provenance.sampleSha256)
    expect(parsed.provenance.runner.modelCanonical).toBe('claude-haiku-4-5-20260101')
    expect(parsed.provenance.runner.costUsd).toBe(0.05)
  })

  it('throws FatalError("our-schema-violation") on invalid JSON', () => {
    expect(() => parseFeedbackRateBandRecord('{not json')).toThrow(FatalError)
    try {
      parseFeedbackRateBandRecord('{not json')
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      expect((error as FatalError).code).toBe('our-schema-violation')
    }
  })

  /**
   * Seven+ malformed shapes, each asserting BOTH the FatalError code AND an
   * issue path in the message — per this task's requirement that every
   * assertion names the mutation it kills (bd memories on tests that cannot
   * fail). A bare `.toThrow(FatalError)` alone cannot distinguish "rejected
   * for the right reason" from "rejected for any reason", so each case names
   * the specific field a mutant could corrupt.
   */
  const validBase = {
    schemaVersion: 1,
    band: { p: 0.2, sigma: 0.01, lower: 0.17, upper: 0.23 },
    provenance: {
      n: 5,
      classifiedCount: 5,
      seed: 1,
      strategy: 'uniform',
      runner: {
        runnerId: 'classifier-bulk',
        transport: 'claude-cli',
        modelRequested: 'm',
        modelCanonical: null,
        usage: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
        costUsd: null,
      },
      promptHash: 'x',
      labelSetId: 1,
      sampleSha256: 'y',
      runAt: '2026-01-01T00:00:00.000Z',
    },
  }

  function expectSchemaViolation(raw: unknown, expectedPathFragment: string): void {
    try {
      parseFeedbackRateBandRecord(JSON.stringify(raw))
      throw new Error(`unreachable: expected a FatalError for ${expectedPathFragment}`)
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      const fatal = error as FatalError
      expect(fatal.code).toBe('our-schema-violation')
      expect(fatal.message).toContain(expectedPathFragment)
    }
  }

  it('rejects schemaVersion !== 1 (mutant: version bump silently accepted)', () => {
    expectSchemaViolation({ ...validBase, schemaVersion: 2 }, 'schemaVersion')
  })

  it('rejects band.p outside [0, 1] (mutant: bound check dropped)', () => {
    expectSchemaViolation({ ...validBase, band: { ...validBase.band, p: 1.5 } }, 'band.p')
  })

  it('rejects band.sigma as a string (mutant: type check dropped)', () => {
    expectSchemaViolation(
      { ...validBase, band: { ...validBase.band, sigma: 'not-a-number' } },
      'band.sigma',
    )
  })

  it('rejects a missing band.upper entirely (mutant: field silently optional)', () => {
    const rest = { p: validBase.band.p, sigma: validBase.band.sigma, lower: validBase.band.lower }
    expectSchemaViolation({ ...validBase, band: rest }, 'band.upper')
  })

  it('rejects provenance.strategy outside the enum (mutant: enum widened to string)', () => {
    expectSchemaViolation(
      { ...validBase, provenance: { ...validBase.provenance, strategy: 'random' } },
      'provenance.strategy',
    )
  })

  it('rejects provenance.runner.transport outside the enum (mutant: nested enum widened)', () => {
    expectSchemaViolation(
      {
        ...validBase,
        provenance: {
          ...validBase.provenance,
          runner: { ...validBase.provenance.runner, transport: 'ssh' },
        },
      },
      'provenance.runner.transport',
    )
  })

  it('rejects provenance.runner.usage.input as a string (mutant: nested numeric field unchecked, three levels deep)', () => {
    expectSchemaViolation(
      {
        ...validBase,
        provenance: {
          ...validBase.provenance,
          runner: {
            ...validBase.provenance.runner,
            usage: { ...validBase.provenance.runner.usage, input: 'lots' },
          },
        },
      },
      'provenance.runner.usage.input',
    )
  })

  it('rejects provenance.labelSetId as a string (mutant: brand applied without validating the underlying type)', () => {
    expectSchemaViolation(
      { ...validBase, provenance: { ...validBase.provenance, labelSetId: 'one' } },
      'provenance.labelSetId',
    )
  })

  it('accepts modelCanonical/costUsd as null (the honest "not told" case, never rejected as missing)', () => {
    const parsed = parseFeedbackRateBandRecord(JSON.stringify(validBase))
    expect(parsed.provenance.runner.modelCanonical).toBeNull()
    expect(parsed.provenance.runner.costUsd).toBeNull()
  })
})
