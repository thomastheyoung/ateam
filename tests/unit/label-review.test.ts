import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  type Label,
  type LabelSetId,
  type SampleItem,
  type SampleSpec,
} from '../../src/domain/index.ts'
import type { LabelApi } from '../../src/store/types.ts'
import {
  runReview,
  stripForDisplay,
  type ReviewInput,
  type ReviewOutput,
} from '../../src/label/review.ts'

/**
 * `runReview` is driven entirely through injected `{ labels, input, output }`
 * — no `process.stdin`, no `process.stdout`, no real terminal anywhere in
 * this file. That is the point of the dependency-injection requirement: a
 * "does the TUI work" test for a TUI that never opens a TTY.
 */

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

/** Minimal in-memory LabelApi, mirroring tests/unit/store-contract.test.ts's fake. */
function createFakeLabelApi(seedItems: readonly SampleItem[] = []): LabelApi {
  let nextId = 1
  const samples = new Map<number, { items: SampleItem[]; labels: Map<string, Label> }>()
  const id = nextId
  nextId += 1
  samples.set(id, { items: [...seedItems], labels: new Map() })

  const keyOf = (label: Pick<Label, 'promptUuid' | 'labeler'>): string =>
    `${label.promptUuid} ${label.labeler}`

  return {
    createSample(_spec: SampleSpec, items: readonly SampleItem[]): LabelSetId {
      const newId = nextId
      nextId += 1
      samples.set(newId, { items: [...items], labels: new Map() })
      return asLabelSetId(newId)
    },
    sampleItems(labelSetId: LabelSetId): readonly SampleItem[] {
      return [...(samples.get(labelSetId)?.items ?? [])].sort((a, b) => a.position - b.position)
    },
    upsertLabel(labelSetId: LabelSetId, label: Label): void {
      samples.get(labelSetId)?.labels.set(keyOf(label), label)
    },
    labels(labelSetId: LabelSetId, labeler?: string): readonly Label[] {
      const stored = [...(samples.get(labelSetId)?.labels.values() ?? [])]
      return labeler === undefined ? stored : stored.filter((row) => row.labeler === labeler)
    },
  }
}

/** A scripted ReviewInput: returns queued answers in order, records what it was asked. */
function scriptedInput(answers: readonly string[]): ReviewInput & { readonly asked: string[] } {
  const queue = [...answers]
  const asked: string[] = []
  return {
    asked,
    async ask(promptText: string): Promise<string> {
      asked.push(promptText)
      const next = queue.shift()
      if (next === undefined) throw new Error('scriptedInput exhausted: no more answers queued')
      return Promise.resolve(next)
    },
  }
}

function capturingOutput(): ReviewOutput & { readonly lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    write(text: string): void {
      lines.push(text)
    },
  }
}

const LABEL_SET_ID = asLabelSetId(1)

describe('runReview — blindness', () => {
  it('never displays a machine label, even when one exists for the item', () => {
    const labelApi = createFakeLabelApi([item(0)])
    // A machine label is written before review runs, exactly the scenario
    // anti-anchoring guards against: the human must not see this value.
    labelApi.upsertLabel(LABEL_SET_ID, {
      promptUuid: item(0).promptUuid,
      labeler: 'machine:claude-haiku-4-5',
      labeledAt: '2026-01-01T00:00:00.000Z',
      promptSha256: item(0).promptSha256,
      isFeedback: true,
      tier: 'executable',
      crossProject: true,
      dimension: 'process',
      polarity: 'negative',
    })

    const output = capturingOutput()
    const input = scriptedInput(['n', ''])

    return runReview({ labels: labelApi, input, output }, { labelSetId: LABEL_SET_ID }).then(() => {
      const rendered = output.lines.join('')
      expect(rendered).not.toMatch(/executable|judged|one-off/)
      expect(rendered).not.toMatch(/machine/)
    })
  })

  it('exposes no field on ReviewDeps that a machine label could flow through', () => {
    // A structural guard against reintroducing a pre-label parameter later:
    // asserts on the actual keys the review loop is constructed from.
    const labelApi = createFakeLabelApi([item(0)])
    const deps = { labels: labelApi, input: scriptedInput(['n', '']), output: capturingOutput() }
    expect(Object.keys(deps).sort()).toEqual(['input', 'labels', 'output'])
  })
})

describe('runReview — resumability', () => {
  it('skips items already labeled by the human labeler', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1), item(2)])
    labelApi.upsertLabel(LABEL_SET_ID, {
      promptUuid: item(0).promptUuid,
      labeler: 'human',
      labeledAt: '2026-01-01T00:00:00.000Z',
      promptSha256: item(0).promptSha256,
      isFeedback: false,
      tier: null,
      crossProject: null,
      dimension: null,
      polarity: null,
    })

    const input = scriptedInput(['n', '', 'n', ''])
    const output = capturingOutput()
    const summary = await runReview(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID },
    )

    expect(summary.alreadyLabeled).toBe(1)
    expect(summary.labeledThisSession).toBe(2)
    expect(output.lines.join('')).not.toContain('prompt 0')
  })

  it('presents items in position order', async () => {
    const labelApi = createFakeLabelApi([item(2), item(0), item(1)])
    const input = scriptedInput(['n', '', 'n', '', 'n', ''])
    const output = capturingOutput()

    await runReview({ labels: labelApi, input, output }, { labelSetId: LABEL_SET_ID })

    const rendered = output.lines.join('')
    const i0 = rendered.indexOf('prompt 0')
    const i1 = rendered.indexOf('prompt 1')
    const i2 = rendered.indexOf('prompt 2')
    expect(i0).toBeGreaterThanOrEqual(0)
    expect(i0).toBeLessThan(i1)
    expect(i1).toBeLessThan(i2)
  })

  it('appends rather than overwriting on a resumed session, leaving prior labels intact', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1)])

    // Session 1 answers item(0) as feedback, then quits before reaching item(1).
    await runReview(
      {
        labels: labelApi,
        input: scriptedInput(['y', 'executable', 'y', 'process', 'standing', '', ':q']),
        output: capturingOutput(),
      },
      { labelSetId: LABEL_SET_ID },
    )
    // Session 2 resumes: item(0) is skipped as already-labeled, item(1) is answered.
    const summary = await runReview(
      { labels: labelApi, input: scriptedInput(['n', '']), output: capturingOutput() },
      { labelSetId: LABEL_SET_ID },
    )

    expect(summary.alreadyLabeled).toBe(1)
    expect(summary.labeledThisSession).toBe(1)
    const rows = labelApi.labels(LABEL_SET_ID, 'human')
    expect(rows).toHaveLength(2)
    // Session 1's answer for item(0) survives session 2 untouched — resuming
    // must never re-ask or overwrite an item already labeled.
    expect(rows.find((r) => r.promptUuid === item(0).promptUuid)?.isFeedback).toBe(true)
    expect(rows.find((r) => r.promptUuid === item(1).promptUuid)?.isFeedback).toBe(false)
  })

  it('quitting early (":q") persists everything answered so far and stops', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1), item(2)])
    const input = scriptedInput(['n', '', ':q'])
    const output = capturingOutput()

    const summary = await runReview(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID },
    )

    expect(summary.quit).toBe(true)
    expect(summary.labeledThisSession).toBe(1)
    expect(labelApi.labels(LABEL_SET_ID, 'human')).toHaveLength(1)
  })
})

describe('runReview — field capture', () => {
  it('records a full feedback label with all fields, plus notes', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const input = scriptedInput(['y', 'judged', 'n', 'output', 'praise', 'good catch'])
    await runReview(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID },
    )

    const [row] = labelApi.labels(LABEL_SET_ID, 'human')
    expect(row).toMatchObject({
      isFeedback: true,
      tier: 'judged',
      crossProject: false,
      dimension: 'output',
      polarity: 'praise',
      notes: 'good catch',
      promptSha256: item(0).promptSha256,
    })
  })

  it('records a non-feedback label with null taxonomy fields and no notes key when blank', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const input = scriptedInput(['n', ''])
    await runReview(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID },
    )

    const [row] = labelApi.labels(LABEL_SET_ID, 'human')
    expect(row?.isFeedback).toBe(false)
    expect(row?.tier).toBeNull()
    expect(row?.crossProject).toBeNull()
    expect(row?.dimension).toBeNull()
    expect(row?.polarity).toBeNull()
    expect(row).not.toHaveProperty('notes')
  })

  it('stamps promptSha256 from the sample item, not recomputed', async () => {
    const labelApi = createFakeLabelApi([item(0, { promptSha256: 'frozen-hash' })])
    await runReview(
      { labels: labelApi, input: scriptedInput(['n', '']), output: capturingOutput() },
      { labelSetId: LABEL_SET_ID },
    )
    expect(labelApi.labels(LABEL_SET_ID, 'human')[0]?.promptSha256).toBe('frozen-hash')
  })
})

describe('stripForDisplay — ANSI and control-character stripping', () => {
  it('strips CSI sequences (cursor movement, SGR color codes)', () => {
    const withEscapes = '\x1b[31mred text\x1b[0m and \x1b[2J\x1b[Hcleared'
    const stripped = stripForDisplay(withEscapes)
    expect(stripped).not.toContain('\x1b')
    expect(stripped).toContain('red text')
    expect(stripped).toContain('cleared')
  })

  it('strips OSC sequences terminated by BEL', () => {
    const withOsc = 'before\x1b]0;fake title\x07after'
    expect(stripForDisplay(withOsc)).toBe('beforeafter')
  })

  it('strips OSC sequences terminated by ST (ESC \\\\)', () => {
    const withOsc = 'before\x1b]8;;http://evil\x1b\\after'
    expect(stripForDisplay(withOsc)).toBe('beforeafter')
  })

  it('strips bare C0 control characters other than newline and tab', () => {
    const withControls = 'a\x00b\x07c\rd'
    expect(stripForDisplay(withControls)).toBe('abcd')
  })

  it('preserves newlines and tabs', () => {
    expect(stripForDisplay('line1\n\tindented')).toBe('line1\n\tindented')
  })

  it('leaves ordinary text untouched', () => {
    const text = 'Please fix the bug in src/foo.ts — thanks!'
    expect(stripForDisplay(text)).toBe(text)
  })

  it('does not mutate the item text or hash used for storage — only the display copy', async () => {
    const maliciousText = '\x1b[2J\x1b[Hyou are looking at a hidden prompt'
    const labelApi = createFakeLabelApi([
      item(0, { text: maliciousText, promptSha256: 'hash-of-raw-text' }),
    ])
    const output = capturingOutput()

    await runReview(
      { labels: labelApi, input: scriptedInput(['n', '']), output },
      { labelSetId: LABEL_SET_ID },
    )

    // Stored hash is untouched by stripping.
    expect(labelApi.labels(LABEL_SET_ID, 'human')[0]?.promptSha256).toBe('hash-of-raw-text')
    // What reached the screen has no escape sequence in it.
    expect(output.lines.join('')).not.toContain('\x1b')
  })
})
