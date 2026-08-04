import { describe, expect, it } from 'vitest'
import {
  addUsage,
  asProjectDir,
  asRecordUuid,
  asSessionId,
  billableEquivalent,
  canonicalJson,
  createLogger,
  decoyPass,
  FatalError,
  invariant,
  isKnownModel,
  ratesFor,
  sumUsage,
  toEvidence,
  validateClaim,
  ZERO_USAGE,
  type Claim,
  type EvidenceRef,
  type LogFields,
  type TokenUsage,
} from '../../src/domain/index.ts'

function ref(n: number): EvidenceRef {
  return {
    sessionId: asSessionId(`session-${String(n)}`),
    promptUuid: asRecordUuid(`00000000-0000-0000-0000-00000000000${String(n)}`),
    quote: `quote ${String(n)}`,
    timestamp: '2026-08-03T12:00:00.000Z',
    projectDir: asProjectDir('-home-fixture-alpha'),
  }
}

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'pe-review-before-commit',
    category: 'standing-preference',
    statement: 'You ask for adversarial review before commit',
    quantity: { count: 54, denominator: 963, unit: 'prompts' },
    span: { sessions: 31, days: 18, projects: 3 },
    evidence: [ref(1), ref(2), ref(3)],
    counterCount: 0,
    falsifiedBy: 'Commits landing without a review request in the same session',
    ...overrides,
  }
}

describe('token accounting', () => {
  const usage: TokenUsage = { input: 100, output: 50, cacheCreation: 200, cacheRead: 4000 }

  it('sums the four counts independently', () => {
    const total = addUsage(usage, usage)
    expect(total).toEqual({ input: 200, output: 100, cacheCreation: 400, cacheRead: 8000 })
  })

  it('sums an empty sequence to zero rather than throwing', () => {
    expect(sumUsage([])).toEqual(ZERO_USAGE)
  })

  it('partitions: summing per-item equals summing the whole', () => {
    const items = [usage, { input: 1, output: 2, cacheCreation: 3, cacheRead: 4 }]
    const direct = sumUsage(items)
    const pairwise = items.reduce(addUsage, ZERO_USAGE)
    expect(direct).toEqual(pairwise)
  })

  it('weights cache reads far below input, which is the point of the formula', () => {
    // A cache-heavy turn observed in the corpus: input 2, cacheRead 20,643.
    // An unweighted total would be dominated by the cheapest component.
    const cacheHeavy: TokenUsage = {
      input: 2,
      output: 378,
      cacheCreation: 25180,
      cacheRead: 20643,
    }
    const billable = billableEquivalent(cacheHeavy, 'claude-opus-5')
    const raw =
      cacheHeavy.input + cacheHeavy.output + cacheHeavy.cacheCreation + cacheHeavy.cacheRead
    expect(billable).toBeLessThan(raw)
    // 2 + 378*5 + 25180*1.25 + 20643*0.1
    expect(billable).toBeCloseTo(2 + 1890 + 31475 + 2064.3, 5)
  })

  it('falls back rather than throwing on an unknown model', () => {
    // '<synthetic>' appears 17 times in the corpus. An unknown model must not
    // fail a scan, for the same reason an unknown record type must not.
    expect(isKnownModel('<synthetic>')).toBe(false)
    expect(() => ratesFor('<synthetic>')).not.toThrow()
    expect(billableEquivalent(ZERO_USAGE, '<synthetic>')).toBe(0)
  })
})

describe('claim validation', () => {
  it('accepts a well-formed claim', () => {
    expect(validateClaim(claim())).toEqual([])
  })

  it('rejects an empty falsifiedBy — the horoscope signature', () => {
    const problems = validateClaim(claim({ falsifiedBy: '   ' }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('unfalsifiable')
  })

  it('rejects a quantity with no denominator', () => {
    const problems = validateClaim(
      claim({ quantity: { count: 54, denominator: 0, unit: 'prompts' } }),
    )
    expect(problems.some((p) => p.includes('denominator'))).toBe(true)
  })

  it('rejects a count larger than its denominator', () => {
    const problems = validateClaim(
      claim({ quantity: { count: 999, denominator: 963, unit: 'prompts' } }),
    )
    expect(problems.some((p) => p.includes('exceeds'))).toBe(true)
  })

  it('rejects an empty evidence quote', () => {
    const bare: EvidenceRef = { ...ref(4), quote: '' }
    const problems = validateClaim(claim({ evidence: [ref(1), ref(2), bare] }))
    expect(problems.some((p) => p.includes('empty quote'))).toBe(true)
  })

  it('rejects three refs to the SAME prompt', () => {
    // Three copies of one citation is one piece of evidence wearing a hat,
    // and is what a model instructed to produce three will emit when it only
    // found one. The count check alone passes this.
    const problems = validateClaim(claim({ evidence: [ref(1), ref(1), ref(1)] }))
    expect(problems.some((p) => p.includes('DISTINCT'))).toBe(true)
  })

  it('rejects a negative counterCount', () => {
    expect(validateClaim(claim({ counterCount: -5 }))).not.toEqual([])
  })

  it('rejects a zero span — one project is not a fingerprint', () => {
    const problems = validateClaim(claim({ span: { sessions: 0, days: 0, projects: 0 } }))
    expect(problems.some((p) => p.includes('span'))).toBe(true)
  })

  it('rejects an empty unit', () => {
    const problems = validateClaim(claim({ quantity: { count: 1, denominator: 2, unit: '' } }))
    expect(problems.some((p) => p.includes('unit'))).toBe(true)
  })
})

describe('evidence construction', () => {
  it('builds Evidence from an accumulated array', () => {
    const built = toEvidence([ref(1), ref(2), ref(3), ref(4)])
    expect(built).not.toBeNull()
    expect(built).toHaveLength(4)
  })

  it('returns null rather than forcing a cast when there are too few', () => {
    expect(toEvidence([ref(1), ref(2)])).toBeNull()
  })

  it('deduplicates by prompt, so three copies of one ref is not three refs', () => {
    expect(toEvidence([ref(1), ref(1), ref(1)])).toBeNull()
  })
})

describe('decoy scoring pass', () => {
  it('scores polarity decoys blind and the others open', () => {
    // A count decoy in the blind pass would ask the reader to reject a number
    // they were never shown. Deriving the pass makes that combination
    // unconstructible rather than merely discouraged.
    expect(decoyPass('polarity-inverted')).toBe('blind')
    expect(decoyPass('count-perturbed')).toBe('open')
    expect(decoyPass('projects-swapped')).toBe('open')
  })
})

describe('canonical json', () => {
  it('is stable under key reordering', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }))
  })

  it('sorts nested keys too', () => {
    expect(canonicalJson({ z: { d: 1, c: 2 } })).toBe('{"z":{"c":2,"d":1}}')
  })

  it('preserves array order, which is meaningful', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]')
  })

  it('drops undefined rather than emitting it', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })
})

describe('errors', () => {
  it('carries a code for the CLI to report', () => {
    const error = new FatalError('store-corruption', 'hash mismatch')
    expect(error.code).toBe('store-corruption')
    expect(error.name).toBe('FatalError')
  })

  it('invariant throws a FatalError, not a bare Error', () => {
    expect(() => {
      invariant(false, 'should not happen')
    }).toThrow(FatalError)
    expect(() => {
      invariant(true, 'fine')
    }).not.toThrow()
  })
})

describe('logging', () => {
  function capture(): { lines: string[]; write: (line: string) => void } {
    const lines: string[] = []
    return { lines, write: (line: string) => lines.push(line) }
  }

  it('suppresses records below the configured level', () => {
    const { lines, write } = capture()
    const log = createLogger({ level: 'warn', json: false, write })
    log.debug('hidden')
    log.info('hidden')
    log.warn('shown')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('shown')
  })

  it('merges child fields into every record', () => {
    const { lines, write } = capture()
    const log = createLogger({ level: 'info', json: true, write }).child({ file: 'a.jsonl' })
    log.info('parsed', { records: 12 })
    const parsed = JSON.parse(lines[0] ?? '{}') as LogFields
    expect(parsed).toMatchObject({ level: 'info', message: 'parsed', file: 'a.jsonl', records: 12 })
  })
})
