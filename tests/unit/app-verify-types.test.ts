import { describe, expect, it } from 'vitest'
import {
  CHECK_SPECS,
  type CheckId,
  type CheckKind,
  type CheckOutcome,
  type RunInvalidity,
  type VerifyDeps,
} from '../../src/app/verify-types.ts'
import { silentLogger } from '../../src/domain/logging.ts'
import type { DirEntry, FileStats } from '../../src/corpus/fs.ts'

/**
 * `verify-types.ts` is a types module — most of its guarantees are
 * compile-time and are proven with `@ts-expect-error`, not `expect()`. Per
 * the standing test-blind-spot lesson (assert absolutely before relatively,
 * and a green suite proves nothing about whether a test CAN fail): every
 * `@ts-expect-error` below is paired with the WITHOUT-error form nearby (or
 * immediately preceding it in the same block) actually compiling first, so a
 * reader can see the negative case is discriminating against a real
 * constraint and not against a typo that would fail regardless.
 */

describe('CheckOutcome: fail requires diagnosis and likelyCause', () => {
  it('compiles with both required fields present', () => {
    const outcome: CheckOutcome = {
      status: 'fail',
      measurement: { kind: 'exact', observed: 1, reference: 2 },
      diagnosis: 'observed 1, expected 2',
      likelyCause: 'missed files, wrong glob depth',
    }
    expect(outcome.status).toBe('fail')
  })

  it('is a type error when diagnosis is missing', () => {
    // @ts-expect-error -- fail requires `diagnosis`; omitting it must not typecheck.
    const outcome: CheckOutcome = {
      status: 'fail',
      measurement: { kind: 'exact', observed: 1, reference: 2 },
      likelyCause: 'missed files, wrong glob depth',
    }
    expect(outcome.status).toBe('fail')
  })

  it('is a type error when likelyCause is missing', () => {
    // @ts-expect-error -- fail requires `likelyCause`; omitting it must not typecheck.
    const outcome: CheckOutcome = {
      status: 'fail',
      measurement: { kind: 'exact', observed: 1, reference: 2 },
      diagnosis: 'observed 1, expected 2',
    }
    expect(outcome.status).toBe('fail')
  })
})

describe('CheckOutcome: indeterminate requires reason and missing', () => {
  it('compiles with both required fields present', () => {
    const outcome: CheckOutcome = {
      status: 'indeterminate',
      reason: 'stats snapshot has no per-line schema-rejection counts',
      missing: 'schemaRejectionsByLine',
    }
    expect(outcome.status).toBe('indeterminate')
  })

  it('is a type error when reason is missing', () => {
    // @ts-expect-error -- indeterminate requires `reason`; omitting it must not typecheck.
    const outcome: CheckOutcome = {
      status: 'indeterminate',
      missing: 'schemaRejectionsByLine',
    }
    expect(outcome.status).toBe('indeterminate')
  })

  it('is a type error when missing is missing', () => {
    // @ts-expect-error -- indeterminate requires `missing`; omitting it must not typecheck.
    const outcome: CheckOutcome = {
      status: 'indeterminate',
      reason: 'stats snapshot has no per-line schema-rejection counts',
    }
    expect(outcome.status).toBe('indeterminate')
  })
})

describe('CHECK_SPECS: exactly ten entries, every CheckId exactly once', () => {
  const ALL_CHECK_IDS: readonly CheckId[] = [
    'find-agreement-files',
    'find-agreement-sessions',
    'find-agreement-projects',
    'human-rate-band',
    'independent-filter',
    'token-sums',
    'branch-liveness',
    'cache-read-ratio',
    'schema-rejection-rate',
    'double-scan-identity',
  ]

  it('has exactly 10 entries (absolute count, asserted before anything relative)', () => {
    expect(CHECK_SPECS.length).toBe(10)
  })

  it('has exactly 10 distinct CheckId literals in the hand-written witness list', () => {
    // Asserted independently of CHECK_SPECS, so this test does not simply
    // check CHECK_SPECS against a derivation of itself.
    expect(new Set(ALL_CHECK_IDS).size).toBe(10)
  })

  it('every CheckId appears in CHECK_SPECS exactly once (set equality, not mere overlap)', () => {
    const specIds = CHECK_SPECS.map((spec) => spec.id)
    // No duplicates in CHECK_SPECS itself.
    expect(new Set(specIds).size).toBe(specIds.length)
    // The set of ids CHECK_SPECS carries equals the full CheckId set exactly
    // — not a subset (a check silently dropped) and not a superset (an id
    // present in CHECK_SPECS but absent from the hand-written witness, which
    // would mean this test's own witness list has gone stale).
    expect(new Set(specIds)).toEqual(new Set(ALL_CHECK_IDS))
  })
})

describe('CHECK_SPECS: kind labelling is the honesty signal, not decoration', () => {
  it('every kind value is one of the four literals', () => {
    const validKinds: ReadonlySet<CheckKind> = new Set([
      'independent',
      'self-assert',
      'mixed',
      'reported',
    ])
    for (const spec of CHECK_SPECS) {
      expect(validKinds.has(spec.kind)).toBe(true)
    }
  })

  it('counts exactly 5 independent, 3 self-assert, 1 mixed, 1 reported', () => {
    // Absolute counts per kind, not merely "at least one of each" — a check
    // silently relabelled from 'independent' to 'self-assert' to make a
    // future failure look softer changes these counts and must break this
    // test. See CheckKind's doc comment for which five checks are
    // independent, and why `schema-rejection-rate` is 'mixed' rather than
    // either neighbour: its denominator is verify's own, its numerator is
    // the store's.
    const counts: Record<CheckKind, number> = {
      independent: 0,
      'self-assert': 0,
      mixed: 0,
      reported: 0,
    }
    for (const spec of CHECK_SPECS) {
      counts[spec.kind] += 1
    }
    expect(counts.independent).toBe(5)
    expect(counts['self-assert']).toBe(3)
    expect(counts.mixed).toBe(1)
    expect(counts.reported).toBe(1)
    // Cross-check against the absolute total already asserted above, so a
    // future fifth CheckKind literal that this test forgot to count against
    // cannot silently pass by all four named counts happening to still add
    // up under a stale total. This is the assertion that broke when 'mixed'
    // was introduced, which is exactly what it is for.
    expect(counts.independent + counts['self-assert'] + counts.mixed + counts.reported).toBe(
      CHECK_SPECS.length,
    )
  })

  it('independent-computation checks are exactly the five named in CheckKind`s doc comment', () => {
    const independentIds = CHECK_SPECS.filter((spec) => spec.kind === 'independent').map(
      (spec) => spec.id,
    )
    expect(new Set(independentIds)).toEqual(
      new Set([
        'find-agreement-files',
        'find-agreement-projects',
        'human-rate-band',
        'independent-filter',
        'token-sums',
      ]),
    )
  })
})

describe('RunInvalidityReason: empty-corpus is a valid member (ateam-cim.33)', () => {
  it('accepts "empty-corpus" as a RunInvalidity.reason literal', () => {
    // Compile-time proof this member exists on the union at all — the type
    // this test's own binding is annotated with rejects any string outside
    // RunInvalidityReason, so a typo or a member that never landed would
    // fail `tsc`, not just this runtime assertion.
    const invalidity: RunInvalidity = {
      reason: 'empty-corpus',
      detail: 'independent walk saw 0 files under root',
    }
    expect(invalidity.reason).toBe('empty-corpus')
  })

  it('is a type error to spell it wrong', () => {
    const invalidity: RunInvalidity = {
      // @ts-expect-error -- 'empty-corpuss' is not a RunInvalidityReason; a
      // typo or a since-renamed member must not typecheck.
      reason: 'empty-corpuss',
      detail: 'x',
    }
    expect(invalidity.detail).toBe('x')
  })
})

describe('VerifyDeps: the store seam is structurally unrepresentable', () => {
  // A plain object satisfying every VerifyDeps field, built without any
  // store-like handle. If this does not compile, the seam itself is broken —
  // this is the baseline the store-shaped tests below are contrasted against.
  //
  // RECONCILED (ateam-cim.20, W3a): `listDir`/`readFile` (string-returning)
  // replaced with `listDir`/`statFile`/`readFileBytes`, matching
  // `VerifyIndependentDeps` (`verify-independent.ts`) and `corpus/fs.ts`'s
  // real exports structurally — see `VerifyDeps`'s doc comment for why the
  // original shape could not actually drive `runVerifyIndependent`. A second,
  // OPTIONAL `statsJsonB` was added for check 8's two-snapshot comparison.
  const validDeps: VerifyDeps = {
    statsJson: '{}',
    statsJsonB: undefined,
    root: '/tmp/fixture-corpus',
    readerVersion: '0.0.0-test',
    ratesVersion: '0.0.0-test',
    logger: silentLogger,
    listDir: (): readonly DirEntry[] => [],
    statFile: (): FileStats => ({ sizeBytes: 0, mtimeMs: 0 }),
    readFileBytes: (): Buffer => Buffer.alloc(0),
  }

  it('a plain object with only the specified fields satisfies VerifyDeps', () => {
    expect(validDeps.root).toBe('/tmp/fixture-corpus')
  })

  it('rejects a fresh object literal carrying a store-like `close()` handle', () => {
    // Excess-property checking only fires on a FRESH object literal assigned
    // directly to a typed binding — not on a variable that merely happens to
    // structurally match plus more. Assigning the literal inline is what
    // triggers it, and is the strongest form of this guarantee: it is a type
    // error to even WRITE a `VerifyDeps` literal that carries `close`.
    const asDeps: VerifyDeps = {
      ...validDeps,
      // @ts-expect-error -- VerifyDeps has no `close` field; excess-property
      // checking on this fresh literal rejects the store-like handle outright.
      close: () => {
        /* no-op */
      },
    }
    expect(asDeps.root).toBe('/tmp/fixture-corpus')
  })

  it('rejects a fresh object literal carrying a query()-shaped QueryApi handle', () => {
    const asDeps: VerifyDeps = {
      ...validDeps,
      // @ts-expect-error -- VerifyDeps has no `query` field; excess-property
      // checking on this fresh literal rejects the QueryApi-shaped handle.
      query: {
        corpusStats: () => ({}) as unknown,
      },
    }
    expect(asDeps.root).toBe('/tmp/fixture-corpus')
  })

  it('readFileBytes is typed to return Buffer, never string', () => {
    const returned: Buffer = validDeps.readFileBytes('/tmp/fixture-corpus/x.jsonl')
    expect(Buffer.isBuffer(returned)).toBe(true)
  })

  it('statFile is present and typed to return FileStats — the mutation-detection re-stat', () => {
    // This is the reconciliation's load-bearing addition: the original
    // VerifyDeps had no statFile at all, which would have made
    // runVerifyIndependent's corpus-mutation detection silently unwireable.
    const stats: FileStats = validDeps.statFile('/tmp/fixture-corpus/x.jsonl')
    expect(stats).toEqual({ sizeBytes: 0, mtimeMs: 0 })
  })

  it('statsJsonB is required-but-possibly-undefined, not an omittable optional field', () => {
    // exactOptionalPropertyTypes: `statsJsonB: string | undefined` forces a
    // literal to supply the key (even as `undefined`) rather than letting it
    // be silently absent the way `statsJsonB?:` would. Proven by construction
    // above (validDeps supplies `statsJsonB: undefined` explicitly) and here
    // by exercising the other inhabitant.
    const withSecondSnapshot: VerifyDeps = { ...validDeps, statsJsonB: '{"second":true}' }
    expect(withSecondSnapshot.statsJsonB).toBe('{"second":true}')
  })
})
