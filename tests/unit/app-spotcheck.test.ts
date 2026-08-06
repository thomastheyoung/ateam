import { describe, expect, it } from 'vitest'
import {
  asProjectDir,
  asRecordUuid,
  asSessionId,
  FatalError,
  silentLogger,
  type Prompt,
} from '../../src/domain/index.ts'
import type { LogFields, Logger } from '../../src/domain/logging.ts'
import type { PromptFilter, QueryApi } from '../../src/store/types.ts'
import { runSpotcheckDraw, scoreSpotcheck } from '../../src/app/spotcheck.ts'
import { buildAnswersStub, serializeAnswers } from '../../src/label/spotcheck.ts'

/**
 * `runSpotcheckDraw`/`scoreSpotcheck` are the tested half of `label
 * spotcheck draw`/`score` — see `app/spotcheck.ts`'s doc comment for why the
 * decisions live here rather than in `cli/label-spotcheck.ts`, which coverage
 * never reaches.
 */

function prompt(sessionId: string, uuid: string, overrides: Partial<Prompt> = {}): Prompt {
  return {
    uuid: asRecordUuid(uuid),
    sessionId: asSessionId(sessionId),
    projectDir: asProjectDir('-Users-tlj-local-ateam'),
    text: `prompt text for ${uuid}`,
    source: 'typed',
    originKind: 'human',
    isHuman: true,
    onFinalPath: true,
    isSidechain: false,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitBranch: null,
    cwd: null,
    ...overrides,
  }
}

function acceptedPopulation(n: number): Prompt[] {
  return Array.from({ length: n }, (_, i) =>
    prompt('s-acc', `acc-${String(i).padStart(4, '0')}`, { isHuman: true }),
  )
}

function rejectedPopulation(n: number): Prompt[] {
  return Array.from({ length: n }, (_, i) =>
    prompt('s-rej', `rej-${String(i).padStart(4, '0')}`, {
      isHuman: false,
      originKind: null,
      source: 'typed',
      text: 'tool result',
    }),
  )
}

/** Records every filter it was handed and answers from two fixed populations by `human` value. */
function fakeQuery(
  accepted: readonly Prompt[],
  rejected: readonly Prompt[],
): { readonly query: QueryApi; readonly seen: PromptFilter[] } {
  const seen: PromptFilter[] = []
  const query: QueryApi = {
    prompts(filter: PromptFilter): readonly Prompt[] {
      seen.push(filter)
      if (filter.human === 'only') return accepted
      if (filter.human === 'excluded') return rejected
      throw new Error(`unexpected filter in spotcheck test: ${JSON.stringify(filter)}`)
    },
    corpusStats: () => {
      throw new Error('not expected')
    },
    depth1UserRecordCount: () => {
      throw new Error('not expected')
    },
    pruneMissingFiles: () => {
      throw new Error('not expected')
    },
    saveBaselineMetrics: () => {
      throw new Error('not expected')
    },
    baselineMetrics: () => {
      throw new Error('not expected')
    },
  }
  return { query, seen }
}

function recordingLogger(): { readonly logger: Logger; readonly warnings: LogFields[] } {
  const warnings: LogFields[] = []
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (_message, fields) => {
      warnings.push(fields ?? {})
    },
    error: () => undefined,
    child: () => logger,
  }
  return { logger, warnings }
}

describe('runSpotcheckDraw — the store queries it makes', () => {
  it('queries human: only and human: excluded, both depth1Only + finalPathOnly, and nothing else', () => {
    // KILLS: `if (filter.human !== 'excluded') push('is_human = 1')`-shaped
    // bugs at the store layer would not be caught here (that is db.ts's own
    // suite's job), but THIS test is what proves runSpotcheckDraw asks with
    // the RIGHT filter values in the first place — pinning both filters'
    // exact shape is what a future `humanOnly` regression (a leftover key
    // that typechecks silently without `satisfies PromptFilter`) would break.
    const { query, seen } = fakeQuery(acceptedPopulation(10), rejectedPopulation(10))

    runSpotcheckDraw({ query, logger: silentLogger }, { seed: 1, nPerSide: 5 })

    expect(seen).toHaveLength(2)
    expect(seen).toContainEqual({ human: 'only', finalPathOnly: true, depth1Only: true })
    expect(seen).toContainEqual({ human: 'excluded', finalPathOnly: true, depth1Only: true })
  })
})

describe('runSpotcheckDraw — short-population warnings', () => {
  it('warns per side when a side is shorter than nPerSide, and stays silent when both meet it', () => {
    const { query } = fakeQuery(acceptedPopulation(3), rejectedPopulation(50))
    const { logger, warnings } = recordingLogger()

    runSpotcheckDraw({ query, logger }, { seed: 1, nPerSide: 10 })

    const acceptedWarning = warnings.find((w) => w.drawn === 3)
    expect(acceptedWarning).toMatchObject({ requested: 10, drawn: 3 })
  })

  it('does not warn when both sides meet nPerSide', () => {
    const { query } = fakeQuery(acceptedPopulation(20), rejectedPopulation(20))
    const { logger, warnings } = recordingLogger()

    runSpotcheckDraw({ query, logger }, { seed: 1, nPerSide: 10 })

    expect(warnings).toHaveLength(0)
  })

  it('a short REJECTED side reports per-reason bucket sizes, not just a total', () => {
    // Kills a bare floor that silently returns fewer with no attribution to
    // WHICH reason was short.
    const rejected = [
      ...Array.from({ length: 2 }, (_, i) =>
        prompt('s-r1', `r1-${String(i)}`, {
          isHuman: false,
          originKind: null,
          source: 'typed',
          text: 'x',
        }),
      ),
    ]
    const { query } = fakeQuery(acceptedPopulation(20), rejected)
    const { logger, warnings } = recordingLogger()

    runSpotcheckDraw({ query, logger }, { seed: 1, nPerSide: 10 })

    const rejectedWarning = warnings.find((w) => w.r1 !== undefined)
    expect(rejectedWarning).toMatchObject({ r1: 2, r2: 0, r3: 0, r4: 0 })
  })
})

describe('runSpotcheckDraw — output bytes', () => {
  it('produces an artifact and an answers stub whose promptUuids match, in the same order', () => {
    const { query } = fakeQuery(acceptedPopulation(10), rejectedPopulation(10))
    const result = runSpotcheckDraw({ query, logger: silentLogger }, { seed: 42, nPerSide: 5 })

    const artifact = JSON.parse(result.artifactJson) as { items: readonly { promptUuid: string }[] }
    const answers = JSON.parse(result.answersJson) as {
      answers: readonly { promptUuid: string; human: boolean | null }[]
    }

    expect(artifact.items.map((i) => i.promptUuid)).toEqual(
      answers.answers.map((a) => a.promptUuid),
    )
    expect(answers.answers.every((a) => a.human === null)).toBe(true)
  })

  it('two draws with the same seed and population produce byte-identical artifact AND answers bytes', () => {
    const accepted = acceptedPopulation(20)
    const rejected = rejectedPopulation(20)
    const a = runSpotcheckDraw(
      { query: fakeQuery(accepted, rejected).query, logger: silentLogger },
      { seed: 99, nPerSide: 8 },
    )
    const b = runSpotcheckDraw(
      { query: fakeQuery(accepted, rejected).query, logger: silentLogger },
      { seed: 99, nPerSide: 8 },
    )

    expect(a.artifactJson).toBe(b.artifactJson)
    expect(a.answersJson).toBe(b.answersJson)
  })
})

describe('scoreSpotcheck — perfect and imperfect agreement', () => {
  /** Draws a real artifact/answers pair from a fixed population, so score's fixtures match draw's actual output. */
  function drawn(
    accepted: readonly Prompt[],
    rejected: readonly Prompt[],
    nPerSide: number,
    seed: number,
  ) {
    const { query } = fakeQuery(accepted, rejected)
    const result = runSpotcheckDraw({ query, logger: silentLogger }, { seed, nPerSide })
    return result
  }

  function isHumanIndex(
    accepted: readonly Prompt[],
    rejected: readonly Prompt[],
  ): Map<string, boolean> {
    const index = new Map<string, boolean>()
    for (const p of accepted) index.set(p.uuid, true)
    for (const p of rejected) index.set(p.uuid, false)
    return index
  }

  it('perfect answers -> 0 disagreements, and the accepted/rejected judged-human counts match the true split', () => {
    const accepted = acceptedPopulation(10)
    const rejected = rejectedPopulation(10)
    const draw = drawn(accepted, rejected, 5, 7)
    const index = isHumanIndex(accepted, rejected)

    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }
    const answers = {
      seed: 7,
      answers: artifact.items.map((item) => ({
        promptUuid: item.promptUuid,
        human: index.get(item.promptUuid) ?? null,
      })),
    }

    const { query } = fakeQuery(accepted, rejected)
    const result = scoreSpotcheck(
      { query },
      { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
    )

    expect(result.disagreements).toHaveLength(0)
    expect(result.acceptedJudgedHuman).toBe(5)
    expect(result.rejectedJudgedHuman).toBe(0)
    expect(result.total).toBe(10)
  })

  it('flipping an ACCEPTED item (judged not-human) records reason: null and counts it out of acceptedJudgedHuman', () => {
    // Targets the prompt.isHuman ? null : rejectionReason(...) branch's TRUE
    // arm specifically, and the judgedHuman ? 1 : 0 FALSE arm on the accepted
    // side — a flip drawn at random (as in the generic "flip exactly ONE"
    // test) can land on either side, so this test pins the accepted side by
    // construction rather than by chance.
    const accepted = acceptedPopulation(5)
    const rejected = rejectedPopulation(5)
    const draw = drawn(accepted, rejected, 5, 3)
    const index = isHumanIndex(accepted, rejected)

    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }
    const acceptedUuid = artifact.items.find(
      (item) => index.get(item.promptUuid) === true,
    )?.promptUuid
    if (acceptedUuid === undefined)
      throw new Error('fixture produced no accepted items in the draw')

    const answers = {
      seed: 3,
      answers: artifact.items.map((item) => ({
        promptUuid: item.promptUuid,
        human: item.promptUuid === acceptedUuid ? false : (index.get(item.promptUuid) ?? null),
      })),
    }

    const { query } = fakeQuery(accepted, rejected)
    const result = scoreSpotcheck(
      { query },
      { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
    )

    expect(result.disagreements).toHaveLength(1)
    expect(result.disagreements[0]).toMatchObject({
      promptUuid: acceptedUuid,
      recordedIsHuman: true,
      judgedHuman: false,
      reason: null,
    })
    expect(result.acceptedJudgedHuman).toBe(4) // one fewer than the perfect-answers baseline of 5
  })

  it('rejects --in missing an items array as an empty population (sample.items ?? [])', () => {
    // Malformed/empty --in bytes: `{}` has no `items` key at all, exercising
    // the `sample.items ?? []` fallback directly rather than relying on a
    // well-formed artifact happening to have a non-empty items array.
    const accepted = acceptedPopulation(2)
    const rejected = rejectedPopulation(2)
    const { query } = fakeQuery(accepted, rejected)

    const answers = { seed: 1, answers: [{ promptUuid: 'anything', human: true }] }
    expect(() =>
      scoreSpotcheck({ query }, { sampleBytes: '{}', answersBytes: JSON.stringify(answers) }),
    ).toThrow(FatalError) // uuid sets disagree: [] (from --in) vs ['anything'] (from --answers)
  })

  it('flipping exactly ONE answer gives count 1, naming that uuid and its recomputed reason', () => {
    // KILLS the inverted-comparator mutation (judgedHuman === prompt.isHuman
    // instead of !==), which would report 99 disagreements instead of 1 on a
    // 100-item set — here, 9 instead of 1 on a 10-item set, still decisively
    // distinguishable from the correct answer of 1.
    const accepted = acceptedPopulation(5)
    const rejected = rejectedPopulation(5)
    const draw = drawn(accepted, rejected, 5, 3)
    const index = isHumanIndex(accepted, rejected)

    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }
    const flippedUuid = artifact.items[0]?.promptUuid
    if (flippedUuid === undefined) throw new Error('fixture produced no items')

    const answers = {
      seed: 3,
      answers: artifact.items.map((item) => ({
        promptUuid: item.promptUuid,
        human:
          item.promptUuid === flippedUuid
            ? !(index.get(item.promptUuid) ?? false)
            : (index.get(item.promptUuid) ?? null),
      })),
    }

    const { query } = fakeQuery(accepted, rejected)
    const result = scoreSpotcheck(
      { query },
      { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
    )

    expect(result.disagreements).toHaveLength(1)
    expect(result.disagreements[0]?.promptUuid).toBe(flippedUuid)
    const recordedIsHuman = index.get(flippedUuid)
    expect(result.disagreements[0]?.recordedIsHuman).toBe(recordedIsHuman)
    if (recordedIsHuman === false) {
      expect(result.disagreements[0]?.reason).toBe('R1') // rejectedPopulation's fixture shape is R1
    } else {
      expect(result.disagreements[0]?.reason).toBeNull()
    }
  })

  it('refuses a stub with any remaining null', () => {
    const accepted = acceptedPopulation(2)
    const rejected = rejectedPopulation(2)
    const draw = drawn(accepted, rejected, 2, 1)
    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }

    const answers = {
      seed: 1,
      answers: artifact.items.map((item, i) => ({
        promptUuid: item.promptUuid,
        human: i === 0 ? null : true,
      })),
    }

    const { query } = fakeQuery(accepted, rejected)
    expect(() =>
      scoreSpotcheck(
        { query },
        { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
      ),
    ).toThrow(FatalError)
  })

  it('throws when a promptUuid in --answers/--in is absent from BOTH store populations (a pruned file)', () => {
    // Distinct from the uuid-set-mismatch test below: here --in and --answers
    // agree with each other (same uuid set), but the STORE no longer has that
    // uuid in either population — e.g. a rescan pruned the file it came from
    // between draw and score. That is a different failure than "the two
    // files disagree with each other" and exercises the OTHER throw site in
    // scoreSpotcheck.
    const accepted = acceptedPopulation(3)
    const rejected = rejectedPopulation(3)
    const draw = drawn(accepted, rejected, 3, 1)
    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }

    const answers = {
      seed: 1,
      answers: artifact.items.map((item) => ({ promptUuid: item.promptUuid, human: true })),
    }

    // Store queried at score time has NEITHER population containing these uuids.
    const { query: emptyStoreQuery } = fakeQuery([], [])
    expect(() =>
      scoreSpotcheck(
        { query: emptyStoreQuery },
        { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
      ),
    ).toThrow(FatalError)
  })

  it('rejects an --answers file whose uuid set does not match --in, even when every uuid IS a real prompt', () => {
    // The uuid is drawn from the STORE's population but was never part of
    // THIS --in draw (a bigger population, small nPerSide) — so a weaker
    // fixture using a fabricated uuid would pass via the SEPARATE "not found
    // in either population" throw even with the uuid-set-mismatch check
    // itself deleted, proving nothing about that check specifically. Using a
    // real, store-known uuid that is simply absent from THIS artifact
    // isolates the mismatch check as the only thing that can catch it.
    const accepted = acceptedPopulation(10)
    const rejected = rejectedPopulation(3)
    const draw = drawn(accepted, rejected, 3, 1)
    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }
    const drawnUuids = new Set(artifact.items.map((item) => item.promptUuid))
    const undrawnAccepted = accepted.find((p) => !drawnUuids.has(p.uuid))
    if (undrawnAccepted === undefined) {
      throw new Error('fixture did not leave any accepted prompt undrawn')
    }

    // Same LENGTH as the real artifact's items (so a length-only check would
    // miss this), but swaps one drawn uuid for a real, undrawn one.
    const answers = {
      seed: 1,
      answers: artifact.items.map((item, i) => ({
        promptUuid: i === 0 ? undrawnAccepted.uuid : item.promptUuid,
        human: true,
      })),
    }

    const { query } = fakeQuery(accepted, rejected)
    expect(() =>
      scoreSpotcheck(
        { query },
        { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
      ),
    ).toThrow(FatalError)
  })
})

describe('scoreSpotcheck — verdict recovery is LIVE, not artifact-side', () => {
  it('flipping one prompt isHuman between draw and score makes that item a disagreement AND the split off-balance', () => {
    // KILLS a scorer that reconstructs verdicts from artifact-side
    // assumptions (e.g. "position < nPerSide is accepted") instead of
    // re-querying the store — this test changes the STORE'S answer for one
    // uuid between draw and score while the answers file (correctly, from the
    // labeler's point of view) still reflects what was TRUE at draw time.
    const accepted = acceptedPopulation(5)
    const rejected = rejectedPopulation(5)
    const { query } = fakeQuery(accepted, rejected)
    const draw = runSpotcheckDraw({ query, logger: silentLogger }, { seed: 11, nPerSide: 5 })

    const artifact = JSON.parse(draw.artifactJson) as { items: readonly { promptUuid: string }[] }
    const index = new Map<string, boolean>([
      ...accepted.map((p) => [p.uuid, true] as const),
      ...rejected.map((p) => [p.uuid, false] as const),
    ])

    // The labeler judges correctly against what was true AT DRAW TIME.
    const answers = {
      seed: 11,
      answers: artifact.items.map((item) => ({
        promptUuid: item.promptUuid,
        human: index.get(item.promptUuid) ?? null,
      })),
    }

    // Between draw and score, a rescan flips ONE previously-accepted prompt
    // to rejected (a filter bug fix landing mid-session).
    const flippedUuid = accepted[0]?.uuid
    if (flippedUuid === undefined) throw new Error('fixture produced no accepted items')
    const acceptedAfterRescan = accepted.filter((p) => p.uuid !== flippedUuid)
    const rejectedAfterRescan = [
      ...rejected,
      {
        ...accepted[0],
        isHuman: false,
        originKind: null,
        source: 'typed' as const,
        text: 'now rejected',
      } as Prompt,
    ]

    const { query: rescannedQuery } = fakeQuery(acceptedAfterRescan, rejectedAfterRescan)
    const result = scoreSpotcheck(
      { query: rescannedQuery },
      { sampleBytes: draw.artifactJson, answersBytes: JSON.stringify(answers) },
    )

    const flipped = result.disagreements.find((d) => d.promptUuid === flippedUuid)
    expect(flipped).toBeDefined()
    expect(flipped?.recordedIsHuman).toBe(false) // the NEW (post-rescan) verdict, not the draw-time one
    expect(flipped?.judgedHuman).toBe(true) // the labeler's honest answer at draw time

    // Off-balance split: one fewer accepted-side true-positive than the
    // uniform fixture would otherwise produce.
    expect(result.acceptedJudgedHuman).toBe(4)
  })
})

describe('runSpotcheckDraw / scoreSpotcheck — the three human filter states at the store level', () => {
  it("'only' returns humans, 'excluded' returns non-humans, absent (a bare prompts() call elsewhere) is untouched by this module", () => {
    // This module never calls prompts({}) (absent human), so the third state
    // is exercised at db.ts's own suite — this test instead pins that THIS
    // module's two calls use 'only'/'excluded' distinctly, never the same
    // value twice, which is what a `filter.human !== 'excluded' -> is_human=1`
    // regression at the STORE layer would need this pinned contract to catch
    // via a real (non-faked) store integration test.
    const accepted = acceptedPopulation(4)
    const rejected = rejectedPopulation(4)
    const { query, seen } = fakeQuery(accepted, rejected)

    runSpotcheckDraw({ query, logger: silentLogger }, { seed: 1, nPerSide: 2 })

    const humanValues = seen.map((f) => f.human)
    expect(humanValues).toContain('only')
    expect(humanValues).toContain('excluded')
    expect(new Set(humanValues).size).toBe(2)
  })
})

describe('serializeSpotcheck / buildAnswersStub — cross-check (sanity, not a re-test of label/spotcheck.ts)', () => {
  it('runSpotcheckDraw output matches direct calls to the pure core', () => {
    const accepted = acceptedPopulation(6)
    const rejected = rejectedPopulation(6)
    const { query } = fakeQuery(accepted, rejected)
    const result = runSpotcheckDraw({ query, logger: silentLogger }, { seed: 5, nPerSide: 3 })

    expect(result.artifactJson).toContain('"seed": 5')
    const parsedAnswers = JSON.parse(result.answersJson) as ReturnType<typeof buildAnswersStub>
    expect(serializeAnswers(parsedAnswers)).toBe(result.answersJson)
  })
})
