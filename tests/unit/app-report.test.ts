import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  FatalError,
  type Label,
  type LabelSetId,
  type SampleItem,
} from '../../src/domain/index.ts'
import type { LabelApi } from '../../src/store/types.ts'
import {
  computeFeedbackRateBand,
  type ClassBalance,
  type LabelReport,
} from '../../src/label/agreement.ts'
import { serializeSample } from '../../src/label/sample.ts'
import { promptSha256 } from '../../src/corpus/text.ts'
import type { FeedbackRateBandRecord } from '../../src/app/machine-pass.ts'
import {
  checkArithmeticDrift,
  checkBandPrecedence,
  reportExitCode,
  renderLabelReport,
  runLabelReport,
  type BandCommitTimestamp,
  type LabelReportOutcome,
} from '../../src/app/report.ts'

/**
 * `runLabelReport`/`checkBandPrecedence`/`checkArithmeticDrift`/
 * `renderLabelReport` — the tested half of `label report`. Mirrors
 * `label-agreement.test.ts` and `app-machine-pass.test.ts`'s fixture idioms:
 * a fake `LabelApi` whose unused methods throw, real hashes via
 * `promptSha256`, and every assertion named for the mutation it kills (bd
 * memories: "checks that cannot fail" / "mutating the subject is not
 * enough").
 */

const LABEL_SET_ID: LabelSetId = asLabelSetId(1)

function item(position: number, overrides: Partial<SampleItem> = {}): SampleItem {
  const uuid = `00000000-0000-4000-8000-${String(position).padStart(12, '0')}`
  const text = overrides.text ?? `prompt ${String(position)}`
  return {
    promptUuid: asRecordUuid(uuid),
    position,
    text,
    promptSha256: promptSha256(text),
    ...overrides,
  }
}

function label(sampleItem: SampleItem, overrides: Partial<Label> = {}): Label {
  return {
    promptUuid: sampleItem.promptUuid,
    labeler: 'human',
    labeledAt: '2026-01-02T00:00:00.000Z',
    promptSha256: sampleItem.promptSha256,
    isFeedback: false,
    tier: null,
    crossProject: null,
    dimension: null,
    polarity: null,
    ...overrides,
  }
}

/** A fake LabelApi over in-memory state. `createSample` always throws — `label report` never calls it. */
function fakeLabelApi(items: readonly SampleItem[], labels: readonly Label[]): LabelApi {
  return {
    createSample: () => {
      throw new Error('not expected: label report never calls createSample')
    },
    sampleItems: () => items,
    upsertLabel: () => {
      throw new Error('not expected: label report never calls upsertLabel')
    },
    labels: (_id: LabelSetId, labeler?: string) =>
      labeler === undefined ? labels : labels.filter((row) => row.labeler === labeler),
  }
}

const KNOWN = (at: string): BandCommitTimestamp => ({ status: 'known', at })
const UNAVAILABLE = (reason: string): BandCommitTimestamp => ({ status: 'unavailable', reason })

/**
 * Builds a genuine `FeedbackRateBandRecord` whose sigma/lower/upper are
 * computed from `p` by the SAME function Check 2 recomputes with — the
 * "control" fixture every drift test perturbs away from.
 */
function validRecord(overrides?: {
  readonly p?: number
  readonly labelSetId?: LabelSetId
  readonly sampleSha256?: string
  readonly n?: number
  readonly modelRequested?: string
}): FeedbackRateBandRecord {
  const p = overrides?.p ?? 0.2
  const band = computeFeedbackRateBand({
    observedFeedbackRate: p,
    n: 5,
    seed: 1,
    model: 'm',
    promptHash: 'h',
  })
  return {
    schemaVersion: 1,
    band,
    provenance: {
      n: overrides?.n ?? 5,
      classifiedCount: 5,
      seed: 1,
      strategy: 'uniform',
      runner: {
        runnerId: 'classifier-bulk',
        transport: 'claude-cli',
        modelRequested: overrides?.modelRequested ?? 'claude-haiku-4-5',
        modelCanonical: null,
        usage: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
        costUsd: null,
      },
      promptHash: 'h',
      labelSetId: overrides?.labelSetId ?? LABEL_SET_ID,
      sampleSha256: overrides?.sampleSha256 ?? 'sha-of-sample',
      runAt: '2026-01-01T00:00:00.000Z',
    },
  }
}

function bandJsonOf(record: FeedbackRateBandRecord): string {
  return JSON.stringify(record)
}

describe('checkArithmeticDrift', () => {
  it('control: an unmodified band recomputes identically -> no drift', () => {
    const record = validRecord()
    expect(checkArithmeticDrift(record.band)).toBeNull()
  })

  it('nudging upper by 1e-12 is caught (kills any epsilon-based comparison)', () => {
    const record = validRecord()
    const drift = checkArithmeticDrift({ ...record.band, upper: record.band.upper + 1e-12 })
    expect(drift).not.toBeNull()
    expect(drift?.field).toBe('upper')
  })

  it('nudging sigma by 1e-12 is caught independently of upper/lower', () => {
    const record = validRecord()
    const drift = checkArithmeticDrift({ ...record.band, sigma: record.band.sigma + 1e-12 })
    expect(drift).not.toBeNull()
    expect(drift?.field).toBe('sigma')
  })

  it('nudging lower by 1e-12 is caught independently of sigma/upper', () => {
    const record = validRecord()
    const drift = checkArithmeticDrift({ ...record.band, lower: record.band.lower - 1e-12 })
    expect(drift).not.toBeNull()
    expect(drift?.field).toBe('lower')
  })

  it('sigma/lower/upper computed from a DIFFERENT p than the stored p is caught (kills the vacuous "recompute from stored sigma" mutant)', () => {
    const stored = computeFeedbackRateBand({
      observedFeedbackRate: 0.2,
      n: 5,
      seed: 1,
      model: 'm',
      promptHash: 'h',
    })
    const wrongDerivation = computeFeedbackRateBand({
      observedFeedbackRate: 0.5,
      n: 5,
      seed: 1,
      model: 'm',
      promptHash: 'h',
    })
    // p claims 0.2, but sigma/lower/upper actually came from p=0.5.
    const tampered = {
      p: stored.p,
      sigma: wrongDerivation.sigma,
      lower: wrongDerivation.lower,
      upper: wrongDerivation.upper,
    }
    const drift = checkArithmeticDrift(tampered)
    expect(drift).not.toBeNull()
    // sigma is the first field checked after p, so it fires first.
    expect(drift?.field).toBe('sigma')
  })
})

describe('checkBandPrecedence', () => {
  it('ok: commit strictly predates the earliest label', () => {
    const result = checkBandPrecedence(KNOWN('2026-01-01T00:00:00.000Z'), [
      '2026-01-02T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
    ])
    expect(result.status).toBe('ok')
  })

  it('commit EQUAL to the earliest labeledAt -> violated (kills `<` -> `<=`)', () => {
    const at = '2026-01-02T00:00:00.000Z'
    const result = checkBandPrecedence(KNOWN(at), [at])
    expect(result.status).toBe('violated')
  })

  it('finds the true minimum even when the earliest row sits in the middle, unsorted (kills Math.min -> first-row or Math.max)', () => {
    const commit = KNOWN('2026-01-01T12:00:00.000Z')
    const rows = [
      '2026-01-05T00:00:00.000Z', // first in array, NOT earliest
      '2026-01-01T00:00:00.000Z', // actual earliest — predates commit -> should be 'violated'
      '2026-01-04T00:00:00.000Z',
    ]
    const result = checkBandPrecedence(commit, rows)
    // The true minimum (Jan 1 00:00) is BEFORE the commit (Jan 1 12:00), so
    // precedence is violated. A `Math.max` mutant would compare against Jan 5
    // and wrongly report 'ok'; a first-row mutant would compare against Jan 5
    // too and also wrongly report 'ok'.
    expect(result.status).toBe('violated')
    if (result.status !== 'violated') throw new Error('unreachable')
    expect(result.earliestLabeledAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('offset-vs-Zulu: commit 09:00+02:00 (=07:00Z) precedes label 08:00Z -> ok (kills lexicographic compare)', () => {
    // Lexicographically, "2026-01-01T09:00:00+02:00" > "2026-01-01T08:00:00.000Z"
    // (the digit '9' > '0'), which a string compare would read as "commit is
    // LATER" and wrongly report 'violated'. By epoch, 09:00+02:00 is 07:00Z,
    // strictly BEFORE 08:00Z, so the correct answer is 'ok'.
    const result = checkBandPrecedence(KNOWN('2026-01-01T09:00:00+02:00'), [
      '2026-01-01T08:00:00.000Z',
    ])
    expect(result.status).toBe('ok')
  })

  it('unavailable commit timestamp -> indeterminate', () => {
    const result = checkBandPrecedence(UNAVAILABLE('git status failed'), [
      '2026-01-01T00:00:00.000Z',
    ])
    expect(result.status).toBe('indeterminate')
    if (result.status !== 'indeterminate') throw new Error('unreachable')
    expect(result.reason).toBe('git status failed')
  })

  it('zero human rows -> indeterminate, never ok', () => {
    const result = checkBandPrecedence(KNOWN('2026-01-01T00:00:00.000Z'), [])
    expect(result.status).toBe('indeterminate')
  })

  it('unparseable known commit timestamp -> indeterminate (git gave junk)', () => {
    const result = checkBandPrecedence(KNOWN('not-a-date'), ['2026-01-01T00:00:00.000Z'])
    expect(result.status).toBe('indeterminate')
  })

  it('unparseable labeledAt -> FatalError (our data broken, not git uncertainty)', () => {
    expect(() => checkBandPrecedence(KNOWN('2026-01-01T00:00:00.000Z'), ['not-a-date'])).toThrow(
      FatalError,
    )
  })
})

describe('runLabelReport — Check 1: band absent', () => {
  it('FatalError("io-failure") citing "criterion 4 step 3" by name', () => {
    const labels = fakeLabelApi([], [])
    try {
      runLabelReport(
        { labels, bandCommitTimestamp: UNAVAILABLE('n/a') },
        { labelSetId: LABEL_SET_ID, bandJson: null, sampleBytes: undefined },
      )
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      const fatal = error as FatalError
      expect(fatal.code).toBe('io-failure')
      expect(fatal.message).toContain('criterion 4 step 3')
    }
  })
})

describe('runLabelReport — Check 2: arithmetic drift surfaces as FatalError', () => {
  it('FatalError("invariant-violation") naming the field, stored, and recomputed values', () => {
    const record = validRecord()
    const tampered = { ...record, band: { ...record.band, upper: record.band.upper + 1e-12 } }
    const labels = fakeLabelApi([], [])
    try {
      runLabelReport(
        { labels, bandCommitTimestamp: UNAVAILABLE('n/a') },
        { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(tampered), sampleBytes: undefined },
      )
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      const fatal = error as FatalError
      expect(fatal.code).toBe('invariant-violation')
      expect(fatal.message).toContain('upper')
      expect(fatal.message).toContain(String(tampered.band.upper))
      expect(fatal.message).toContain(String(record.band.upper))
    }
  })
})

describe('runLabelReport — Check 3: sample identity', () => {
  it('labelSetId mismatch -> FatalError("invariant-violation") naming both ids', () => {
    const record = validRecord({ labelSetId: asLabelSetId(2) })
    const labels = fakeLabelApi([], [])
    try {
      runLabelReport(
        { labels, bandCommitTimestamp: UNAVAILABLE('n/a') },
        { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: undefined },
      )
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(FatalError)
      const fatal = error as FatalError
      expect(fatal.code).toBe('invariant-violation')
      expect(fatal.message).toContain('2')
      expect(fatal.message).toContain('1')
    }
  })

  it('--in altered by WHITESPACE ONLY is caught (kills a mutant that re-serializes before hashing)', () => {
    const items = [item(0), item(1)]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    // Same JSON content, but with a trailing newline appended — the RAW bytes
    // differ from `bytes`, even though JSON.parse(altered) and JSON.parse(bytes)
    // are structurally identical (JSON.parse tolerates trailing whitespace).
    const alteredBytes = `${bytes}\n`

    // The committed record's sampleSha256 is deliberately set to what a
    // RE-SERIALIZING mutant would compute for `alteredBytes` — i.e.
    // promptSha256(JSON.stringify(JSON.parse(alteredBytes))) — NOT to
    // promptSha256(bytes) or promptSha256(alteredBytes). This is the one
    // value a re-serializing mutant would "agree with by construction": it
    // canonicalizes alteredBytes away and compares against exactly this. The
    // REAL implementation (hashing raw bytes verbatim) must NOT match it,
    // because neither promptSha256(bytes) nor promptSha256(alteredBytes)
    // equals the canonicalized hash — proving the real check is sensitive to
    // whitespace the mutant would silently normalize away.
    const canonicalizedHash = promptSha256(JSON.stringify(JSON.parse(alteredBytes) as unknown))
    const record = validRecord({ sampleSha256: canonicalizedHash })
    const labels = fakeLabelApi(items, [])

    expect(() =>
      runLabelReport(
        { labels, bandCommitTimestamp: UNAVAILABLE('n/a') },
        { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: alteredBytes },
      ),
    ).toThrow(FatalError)
  })

  it('--in absent -> indeterminate verdict, exit 3 (never a silent skip)', () => {
    const items = [item(0), item(1)]
    const record = validRecord()
    const labels = fakeLabelApi(items, [
      label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
    ])

    const outcome = runLabelReport(
      { labels, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: undefined },
    )

    expect(outcome.verdict).toBe('sample-not-verified')
    expect(reportExitCode(outcome)).toBe(3)
  })

  it('--in present, matching -> sample identity does not block a further verdict', () => {
    const items = [item(0), item(1)]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    // p chosen so the band is wide enough to contain rate 0 (both items false).
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labels = fakeLabelApi(items, [
      label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
    ])

    const outcome = runLabelReport(
      { labels, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).not.toBe('sample-not-verified')
  })

  it('--in absent AND precedence violated -> precedence-violated wins, and the text says so', () => {
    // THE COMPOSITION BUG THIS PINS. Every individual check was correct and
    // every per-check mutation was caught, yet with `sample-not-verified`
    // ordered FIRST the whole rendered report read:
    //
    //   SAMPLE NOT VERIFIED: --in was not supplied — the committed
    //   sampleSha256 could not be verified against the actual sample bytes
    //
    // and the words "precedence" and "VIOLATED" appeared NOWHERE, nor did
    // either timestamp. Since `--in` is OPTIONAL by design, that is the
    // EXPECTED invocation across a multi-day labeling task — so the most
    // likely real run of this gate silently withheld the one determinate
    // failure it exists to surface, in favour of a "could not look" notice
    // about an unrelated check.
    //
    // Kills: reordering `sample-not-verified` above `precedence-violated`
    // again. A verdict-only assertion would NOT be enough here — the text
    // assertions below are what prove the operator actually SEES it, since
    // the JSON arm carried `precedence` correctly the whole time and only
    // the human-facing rendering dropped it.
    const items = [item(0), item(1)]
    const record = validRecord()
    const labels = fakeLabelApi(items, [
      label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
    ])

    const outcome = runLabelReport(
      // Band committed AFTER the earliest hand label: a genuine violation.
      { labels, bandCommitTimestamp: KNOWN('2026-01-07T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: undefined },
    )

    expect(outcome.verdict).toBe('precedence-violated')
    expect(reportExitCode(outcome)).toBe(3)

    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('VIOLATED')
    expect(text).toContain('2026-01-07T00:00:00.000Z')
    expect(text).toContain('2026-01-05T00:00:00.000Z')
  })
})

describe('runLabelReport — Check 4 composition with exit codes', () => {
  // isFeedback true/false split evenly -> observed human rate exactly 0.5,
  // matching validRecord's default p=0.5 band center — the shared fixture
  // for every "within-band" case in this describe block.
  function twoLabeledItems(): { items: SampleItem[]; labels: Label[] } {
    const items = [item(0), item(1)]
    const labels = [
      label(items[0]!, { isFeedback: true, labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { isFeedback: false, labeledAt: '2026-01-06T00:00:00.000Z' }),
    ]
    return { items, labels }
  }

  it('exit 3: out of band', () => {
    const { items, labels: humanLabels } = twoLabeledItems()
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    // p=0.01 -> a very tight band that a 0/2 observed rate (0) may or may not
    // land in; force out-of-band by centering p far from 0.
    const record = validRecord({ p: 0.9, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('out-of-band')
    expect(reportExitCode(outcome)).toBe(3)
  })

  it('exit 3: precedence violated', () => {
    const { items, labels: humanLabels } = twoLabeledItems()
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    // Commit AFTER the earliest label -> violated.
    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2026-01-10T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('precedence-violated')
    expect(reportExitCode(outcome)).toBe(3)
  })

  it('exit 3: precedence indeterminate', () => {
    const { items, labels: humanLabels } = twoLabeledItems()
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: UNAVAILABLE('git unavailable in sandbox') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('precedence-indeterminate')
    expect(reportExitCode(outcome)).toBe(3)
  })

  it('exit 0: within band, precedence ok, sample verified, not partial', () => {
    const { items, labels: humanLabels } = twoLabeledItems()
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('ok')
    expect(reportExitCode(outcome)).toBe(0)
  })
})

describe('runLabelReport — Hazard B: partial sets suppress the verdict', () => {
  it('humanBalance.total < provenance.n -> partial verdict, exit 3, no within-band claim', () => {
    // provenance.n = 200, but only 2 human rows exist — a severe partial set.
    const { items, labels: humanLabels } = (() => {
      const items = [item(0), item(1)]
      const labels = [
        label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
        label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
      ]
      return { items, labels }
    })()
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 200, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('partial')
    expect(reportExitCode(outcome)).toBe(3)
  })
})

describe('runLabelReport — BYPASS COMPOSITION: a self-centered band cannot mask an out-of-band rate', () => {
  it('band centered at p=0.166 (matching the human rate) would ALWAYS contain that rate if buildLabelReport were fed a recomputed band; the committed band must be used instead', () => {
    // Two items, human rate = 1/2 = 0.5. The STORED band is centered at
    // p=0.166 (the machine prior), so the human rate of 0.5 is far outside
    // it. If runLabelReport fed buildLabelReport a RECOMPUTED band (one
    // centered on the human rate itself) instead of the stored one, the rate
    // would trivially fall inside its own band and this would wrongly read
    // 'ok'.
    const items = [item(0), item(1)]
    const humanLabels = [
      label(items[0]!, { isFeedback: true, labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { isFeedback: false, labeledAt: '2026-01-06T00:00:00.000Z' }),
    ]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.166, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)

    const outcome = runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )

    expect(outcome.verdict).toBe('out-of-band')
    if (outcome.verdict === 'out-of-band' || outcome.verdict === 'ok') {
      expect(outcome.report.withinBand).toBe(false)
    }
  })
})

describe('renderLabelReport — text suppression and JSON completeness', () => {
  function okOutcome(): LabelReportOutcome {
    const items = [item(0), item(1)]
    const humanLabels = [
      label(items[0]!, { isFeedback: true, labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { isFeedback: false, labeledAt: '2026-01-06T00:00:00.000Z' }),
    ]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)
    return runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )
  }

  function violatedOutcome(): LabelReportOutcome {
    const items = [item(0), item(1)]
    const humanLabels = [
      label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
    ]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 2, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)
    return runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2026-01-10T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )
  }

  function partialOutcome(): LabelReportOutcome {
    const items = [item(0), item(1)]
    const humanLabels = [
      label(items[0]!, { labeledAt: '2026-01-05T00:00:00.000Z' }),
      label(items[1]!, { labeledAt: '2026-01-06T00:00:00.000Z' }),
    ]
    const spec = { n: items.length, seed: 1, strategy: 'uniform' as const }
    const bytes = serializeSample({ spec, items })
    const record = validRecord({ p: 0.5, n: 200, sampleSha256: promptSha256(bytes) })
    const labelApi = fakeLabelApi(items, humanLabels)
    return runLabelReport(
      { labels: labelApi, bandCommitTimestamp: KNOWN('2025-12-31T00:00:00.000Z') },
      { labelSetId: LABEL_SET_ID, bandJson: bandJsonOf(record), sampleBytes: bytes },
    )
  }

  it('violated text contains VIOLATED and both timestamps, and does NOT contain "within band" or a percentage verdict', () => {
    const outcome = violatedOutcome()
    expect(outcome.verdict).toBe('precedence-violated')
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('VIOLATED')
    if (outcome.verdict === 'precedence-violated') {
      expect(text).toContain(outcome.precedence.commitAt)
      expect(text).toContain(outcome.precedence.earliestLabeledAt)
    }
    expect(text.toLowerCase()).not.toContain('within band')
    expect(text).not.toMatch(/WITHIN BAND|OUT OF BAND/)
  })

  it('partial text says PARTIAL and suppresses the within-band/out-of-band verdict', () => {
    const outcome = partialOutcome()
    expect(outcome.verdict).toBe('partial')
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('PARTIAL')
    expect(text).not.toMatch(/WITHIN BAND|OUT OF BAND/)
  })

  it('JSON carries everything even when the outcome is precedence-violated', () => {
    const outcome = violatedOutcome()
    const json = JSON.parse(renderLabelReport(outcome, 'json')) as Record<string, unknown>
    expect(json.verdict).toBe('precedence-violated')
    expect(json.report).toBeDefined()
    expect(json.precedence).toBeDefined()
  })

  it('two renders of one outcome are byte-identical', () => {
    const outcome = okOutcome()
    expect(renderLabelReport(outcome, 'text')).toBe(renderLabelReport(outcome, 'text'))
    expect(renderLabelReport(outcome, 'json')).toBe(renderLabelReport(outcome, 'json'))
  })

  it('renders "no machine rows in the store" rather than "kappa 0.00" when agreement.comparedCount is 0', () => {
    const outcome = okOutcome()
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('no machine rows in the store')
    expect(text).not.toContain('kappa 0.00')
  })

  const ZERO_BALANCE: ClassBalance = {
    total: 0,
    feedbackCount: 0,
    feedbackRate: 0,
    byTier: { executable: 0, judged: 0, 'one-off': 0 },
    byDimension: { process: 0, output: 0 },
    byPolarity: { standing: 0, negative: 0, praise: 0 },
    crossProjectCount: 0,
  }
  const BAND = { p: 0.5, sigma: 0.11, lower: 0.17, upper: 0.83 }

  it('renders "no machine pass has been recorded" when agreement is null (buildLabelReport\'s no-machineLabeler case)', () => {
    const report: LabelReport = {
      humanBalance: ZERO_BALANCE,
      band: BAND,
      withinBand: true,
      agreement: null,
    }
    const outcome: LabelReportOutcome = {
      verdict: 'ok',
      labelSetId: asLabelSetId(7),
      report,
      precedence: {
        status: 'ok',
        commitAt: '2026-01-01T00:00:00.000Z',
        earliestLabeledAt: '2026-01-02T00:00:00.000Z',
      },
      partial: false,
    }
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('no machine pass has been recorded')
  })

  it('renders compared count, agreement rate and kappa when comparedCount > 0', () => {
    // THE ONLY PATH THAT EVER FORMATS A KAPPA, and it is unreachable from any
    // PRODUCTION call today: runMachinePass never upserts machine label rows
    // (ateam-06m owns that backfill), so every real run takes the
    // comparedCount === 0 branch above. That makes this branch easy to leave
    // unexercised and dangerous to leave unexercised — it goes live the day
    // ateam-06m lands, and it formats three numbers a human will read as a
    // verdict on how well the classifier agreed with the ground truth.
    //
    // Kills: a swapped agreementRate/kappa pair, a kappa rendered through
    // fmtPercent (0.712 would print as "71.20%", a plausible-looking number
    // that is not what kappa means), and a comparedCount that renders the
    // human total instead of the compared total. Distinct values are chosen
    // for all three so any transposition changes the output.
    const report: LabelReport = {
      humanBalance: ZERO_BALANCE,
      band: BAND,
      withinBand: true,
      agreement: { comparedCount: 183, agreeCount: 167, agreementRate: 0.9126, kappa: 0.712 },
    }
    const outcome: LabelReportOutcome = {
      verdict: 'ok',
      labelSetId: asLabelSetId(7),
      report,
      precedence: {
        status: 'ok',
        commitAt: '2026-01-01T00:00:00.000Z',
        earliestLabeledAt: '2026-01-02T00:00:00.000Z',
      },
      partial: false,
    }
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('183 compared')
    expect(text).toContain('91.26% agreement')
    expect(text).toContain('kappa 0.712')
    // kappa is NOT a percentage: pin that it never renders as one.
    expect(text).not.toContain('71.20%')
  })

  it('renders OUT OF BAND text with the observed rate and band bounds', () => {
    const report: LabelReport = {
      humanBalance: ZERO_BALANCE,
      band: BAND,
      withinBand: false,
      agreement: null,
    }
    const outcome: LabelReportOutcome = {
      verdict: 'out-of-band',
      labelSetId: asLabelSetId(7),
      report,
      precedence: {
        status: 'ok',
        commitAt: '2026-01-01T00:00:00.000Z',
        earliestLabeledAt: '2026-01-02T00:00:00.000Z',
      },
      partial: false,
    }
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('OUT OF BAND')
    expect(text).not.toContain('WITHIN BAND')
  })

  it('renders PRECEDENCE INDETERMINATE text with the reason', () => {
    const report: LabelReport = {
      humanBalance: ZERO_BALANCE,
      band: BAND,
      withinBand: true,
      agreement: null,
    }
    const outcome: LabelReportOutcome = {
      verdict: 'precedence-indeterminate',
      labelSetId: asLabelSetId(7),
      report,
      precedence: { status: 'indeterminate', reason: 'git unavailable' },
    }
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('PRECEDENCE INDETERMINATE')
    expect(text).toContain('git unavailable')
    expect(text).not.toMatch(/WITHIN BAND|OUT OF BAND/)
  })

  it('renders SAMPLE NOT VERIFIED text with the reason', () => {
    const report: LabelReport = {
      humanBalance: ZERO_BALANCE,
      band: BAND,
      withinBand: true,
      agreement: null,
    }
    const outcome: LabelReportOutcome = {
      verdict: 'sample-not-verified',
      labelSetId: asLabelSetId(7),
      report,
      precedence: { status: 'indeterminate', reason: 'no human rows' },
      reason: '--in was not supplied',
    }
    const text = renderLabelReport(outcome, 'text')
    expect(text).toContain('SAMPLE NOT VERIFIED')
    expect(text).toContain('--in was not supplied')
  })
})
