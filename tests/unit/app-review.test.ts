import { describe, expect, it } from 'vitest'
import {
  asLabelSetId,
  asRecordUuid,
  type Label,
  type LabelSetId,
  type SampleItem,
} from '../../src/domain/index.ts'
import type { LabelApi } from '../../src/store/types.ts'
import type { ReviewInput, ReviewOutput } from '../../src/label/review.ts'
import { runReviewSession } from '../../src/app/review.ts'
import { ReviewAborted } from '../../src/app/review-io.ts'
import { UsageError } from '../../src/app/usage.ts'

/**
 * `runReviewSession` is driven entirely through injected deps, mirroring
 * `tests/unit/label-review.test.ts`'s discipline — no real store, no real
 * terminal. The fakes below are defined locally rather than imported from
 * that file, per this task's instructions (no precedent for cross-test-file
 * imports in this codebase).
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

/** Minimal in-memory LabelApi for a single fixed label set, seeded with items. */
function createFakeLabelApi(seedItems: readonly SampleItem[] = []): LabelApi & {
  readonly rowsWritten: Label[]
} {
  const items = [...seedItems]
  const rows = new Map<string, Label>()
  const rowsWritten: Label[] = []

  const keyOf = (label: Pick<Label, 'promptUuid' | 'labeler'>): string =>
    `${label.promptUuid} ${label.labeler}`

  return {
    rowsWritten,
    createSample(): LabelSetId {
      throw new Error('not expected')
    },
    sampleItems(): readonly SampleItem[] {
      return [...items].sort((a, b) => a.position - b.position)
    },
    upsertLabel(_labelSetId: LabelSetId, label: Label): void {
      rows.set(keyOf(label), label)
      rowsWritten.push(label)
    },
    labels(_labelSetId: LabelSetId, labeler?: string): readonly Label[] {
      const stored = [...rows.values()]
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

/**
 * A scripted ReviewInput that throws `ReviewAborted` (as `translateAskError`
 * would) on the Nth call to `ask`, simulating EOF at a specific prompt.
 * Answers before that point are served normally.
 */
function abortingInput(
  answers: readonly string[],
  abortAtCallNumber: number,
): ReviewInput & { readonly asked: string[] } {
  const queue = [...answers]
  const asked: string[] = []
  let callCount = 0
  return {
    asked,
    async ask(promptText: string): Promise<string> {
      callCount += 1
      asked.push(promptText)
      if (callCount === abortAtCallNumber) {
        throw new ReviewAborted()
      }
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
const DB_PATH = 'data/ateam.db'

describe('runReviewSession — the D1 regression: EOF at the tier prompt persists nothing', () => {
  it('leaves the item unlabeled and re-presentable when input aborts at the second ask (tier prompt)', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1)])
    const output = capturingOutput()

    // First ask (isFeedback) answers 'y'; second ask (tier) throws
    // ReviewAborted, exactly as translateAskError would produce from a
    // Ctrl-D at that prompt. Under the REJECTED ':q'-sentinel design, this
    // exact sequence stored notes: ":q" and skipped the item forever.
    const input = abortingInput(['y'], 2)

    const result = await runReviewSession(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    // Nothing persisted at all — the partial item never reached upsertLabel.
    expect(labelApi.rowsWritten).toHaveLength(0)
    expect(labelApi.labels(LABEL_SET_ID, 'human')).toHaveLength(0)

    // The item is still unlabeled and would be re-presented on the next run:
    // simulate a resumed session and confirm it gets asked about again.
    const resumeInput = scriptedInput(['n', '', 'n', ''])
    const resumeResult = await runReviewSession(
      { labels: labelApi, input: resumeInput, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )
    expect(resumeResult.outcome).toBe('completed')
    if (resumeResult.outcome === 'completed') {
      expect(resumeResult.summary.labeledThisSession).toBe(2)
    }
    // Assert the aborted item's IDENTITY, not just that some prompt appeared.
    // `asked.toContain('Is this feedback? ...')` would pass even if item(0) —
    // the one that was aborted — had been skipped forever, because item(1) is
    // also unlabeled and produces that identical prompt. Only the persisted
    // uuids distinguish "resumed correctly" from "silently lost item 0", which
    // is precisely the D1 failure this test exists to catch.
    expect(labelApi.rowsWritten.map((row) => row.promptUuid)).toEqual([
      item(0).promptUuid,
      item(1).promptUuid,
    ])
  })

  it('EOF at the very first prompt (isFeedback) also persists nothing', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const input = abortingInput([], 1)

    const result = await runReviewSession(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    expect(labelApi.rowsWritten).toHaveLength(0)
  })

  it('EOF after several fields answered but before notes still persists nothing for that item', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    // isFeedback='y', tier='executable', crossProject='y', dimension='process',
    // then abort at the 5th ask (polarity) — before notes (the 6th) is ever asked.
    const input = abortingInput(['y', 'executable', 'y', 'process'], 5)

    const result = await runReviewSession(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    expect(labelApi.rowsWritten).toHaveLength(0)
    // "before notes" is half this test's name, so it is asserted rather than
    // assumed: five asks means polarity was the last one reached and the notes
    // prompt was never issued.
    expect(input.asked).toHaveLength(5)
  })
})

describe('runReviewSession — EOF outcome reporting', () => {
  it('reports completed counts reflecting only what was actually persisted before the abort', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1), item(2)])
    // item(0) answered fully (non-feedback, no notes), then abort on item(1)'s
    // first prompt.
    const input = abortingInput(['n', ''], 3)

    const result = await runReviewSession(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    if (result.outcome === 'completed') {
      expect(result.summary.labeledThisSession).toBe(1)
      expect(result.summary.total).toBe(3)
      expect(result.summary.quit).toBe(false)
    }
    expect(labelApi.rowsWritten).toHaveLength(1)
  })
})

describe('runReviewSession — translateAskError non-abort errors propagate, not swallowed', () => {
  it('a non-ReviewAborted error thrown by input.ask propagates out of runReviewSession', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const boom = new Error('EIO: i/o error')
    const input: ReviewInput = {
      ask: () => Promise.reject(boom),
    }

    await expect(
      runReviewSession(
        { labels: labelApi, input, output: capturingOutput() },
        { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
      ),
    ).rejects.toBe(boom)
    expect(labelApi.rowsWritten).toHaveLength(0)
  })
})

describe('runReviewSession — the empty/unknown label set guard', () => {
  it('throws UsageError naming both the label set id and the db path when the set has no items', async () => {
    const labelApi = createFakeLabelApi([])
    const input: ReviewInput = {
      ask: () => {
        throw new Error('not expected: guard must fire before any ask()')
      },
    }

    await expect(
      runReviewSession(
        { labels: labelApi, input, output: capturingOutput() },
        { labelSetId: asLabelSetId(999), dbPath: DB_PATH },
      ),
    ).rejects.toThrow(UsageError)

    try {
      await runReviewSession(
        { labels: labelApi, input, output: capturingOutput() },
        { labelSetId: asLabelSetId(999), dbPath: DB_PATH },
      )
      throw new Error('expected UsageError')
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError)
      const message = (error as Error).message
      expect(message).toContain('999')
      expect(message).toContain(DB_PATH)
      expect(message.toLowerCase()).toContain('label sample')
    }

    expect(labelApi.rowsWritten).toHaveLength(0)
  })

  it('writes no row when the guard fires', async () => {
    const labelApi = createFakeLabelApi([])
    const input: ReviewInput = {
      ask: () => {
        throw new Error('not expected')
      },
    }
    const output = capturingOutput()

    await expect(
      runReviewSession(
        { labels: labelApi, input, output },
        { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
      ),
    ).rejects.toThrow(UsageError)

    expect(labelApi.rowsWritten).toHaveLength(0)
    // The banner must not have been printed for a session that never opened.
    expect(output.lines).toHaveLength(0)
  })
})

describe('runReviewSession — all-labeled returns nothing-to-do without asking anything', () => {
  it('returns outcome "nothing-to-do" with the correct total when every item already has a human label', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1)])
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
    labelApi.upsertLabel(LABEL_SET_ID, {
      promptUuid: item(1).promptUuid,
      labeler: 'human',
      labeledAt: '2026-01-01T00:00:00.000Z',
      promptSha256: item(1).promptSha256,
      isFeedback: false,
      tier: null,
      crossProject: null,
      dimension: null,
      polarity: null,
    })
    // Clear the bookkeeping rowsWritten array populated by the setup calls above.
    labelApi.rowsWritten.length = 0

    const input: ReviewInput = {
      ask: () => {
        throw new Error('not expected: an all-labeled set must never ask anything')
      },
    }

    const output = capturingOutput()
    const result = await runReviewSession(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result).toEqual({ outcome: 'nothing-to-do', labelSetId: LABEL_SET_ID, total: 2 })
    expect(labelApi.rowsWritten).toHaveLength(0)

    // cim.39's acceptance criterion is "all-labeled exits 0 WITH A MESSAGE",
    // so the message is asserted here rather than left to `src/cli/label.ts`,
    // which is coverage-excluded (`vitest.config.ts:11`). Asserting only the
    // returned outcome would let the message be deleted with the suite green
    // — the criterion would then be met by a value nobody ever sees.
    const printed = output.lines.join('')
    expect(printed).toContain('already labeled')
    expect(printed).toContain('nothing to do')
    // And it must NOT print the session banner: `:q` guidance for a session
    // that never starts would tell the operator to do something impossible.
    expect(printed).not.toContain(':q')
  })
})

describe('runReviewSession — a normal session persists and prints a banner + closing summary', () => {
  it('runs to completion, persists answers, and returns outcome "completed"', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1)])
    const input = scriptedInput(['n', '', 'y', 'executable', 'n', 'output', 'standing', 'note'])
    const output = capturingOutput()

    const result = await runReviewSession(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    if (result.outcome === 'completed') {
      expect(result.summary.labeledThisSession).toBe(2)
      expect(result.summary.total).toBe(2)
    }
    expect(labelApi.rowsWritten).toHaveLength(2)
  })

  it('prints a banner mentioning :q and that saved answers persist, plus a closing summary', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const input = scriptedInput(['n', ''])
    const output = capturingOutput()

    await runReviewSession(
      { labels: labelApi, input, output },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    const rendered = output.lines.join('')
    expect(rendered).toContain(':q')
    expect(rendered.toLowerCase()).toContain('saved')
    expect(rendered.toLowerCase()).toContain('session complete')
  })

  it('the ordinary :q quit path (not EOF) still returns a completed outcome with quit true', async () => {
    const labelApi = createFakeLabelApi([item(0), item(1)])
    const input = scriptedInput([':q'])

    const result = await runReviewSession(
      { labels: labelApi, input, output: capturingOutput() },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(result.outcome).toBe('completed')
    if (result.outcome === 'completed') {
      expect(result.summary.quit).toBe(true)
      expect(result.summary.labeledThisSession).toBe(0)
    }
  })

  it('forwards a custom now() through to persisted labels', async () => {
    const labelApi = createFakeLabelApi([item(0)])
    const input = scriptedInput(['n', ''])
    const fixedNow = (): string => '2099-01-01T00:00:00.000Z'

    await runReviewSession(
      { labels: labelApi, input, output: capturingOutput(), now: fixedNow },
      { labelSetId: LABEL_SET_ID, dbPath: DB_PATH },
    )

    expect(labelApi.rowsWritten[0]?.labeledAt).toBe('2099-01-01T00:00:00.000Z')
  })
})
