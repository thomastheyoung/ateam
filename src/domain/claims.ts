import type { ProjectDir, RecordUuid, SessionId } from './ids.ts'

/**
 * The claim vocabulary — what the fingerprint extractors produce and the
 * first-run report renders.
 *
 * This is the structural half of the defence against success criterion 6's
 * named failure mode: "a fingerprint extracted from 963 prompts will read
 * convincingly whether or not it is correct." The procedural half is
 * docs/protocols/report-scoring.md. Between them, a horoscope should be
 * unable to reach the page.
 */

/** A verbatim citation. `report --verify-refs` re-queries every one of these. */
export interface EvidenceRef {
  readonly sessionId: SessionId
  readonly promptUuid: RecordUuid
  /** Quoted from the prompt, unmodified. Trimmed for display, never reworded. */
  readonly quote: string
  readonly timestamp: string
  readonly projectDir: ProjectDir
}

/**
 * A count and what it is a count *of*.
 *
 * The denominator is required, which is the point: "54 of 963 prompts" can be
 * checked and "often" cannot. There is no way to express the second.
 */
export interface Quantity {
  readonly count: number
  readonly denominator: number
  /** What is being counted, e.g. 'prompts', 'sessions'. */
  readonly unit: string
}

/** How widely a claim holds. A pattern in one project is not a fingerprint. */
export interface ClaimSpan {
  readonly sessions: number
  readonly days: number
  readonly projects: number
}

export type ClaimCategory =
  | 'standing-preference'
  | 'communication-style'
  | 'working-style'
  | 'polarity'
  | 'recurring-question'
  | 'project-fingerprint'

/**
 * At least three evidence refs, enforced by the type rather than by a runtime
 * check or a reviewer noticing.
 *
 * This is the load-bearing line in the module. A claim the extractor cannot
 * point at three verbatim quotes for does not typecheck, so "never ship an
 * extractor whose output cannot be marked true or false" stops being a rule
 * someone has to remember.
 */
export type Evidence = readonly [EvidenceRef, EvidenceRef, EvidenceRef, ...EvidenceRef[]]

export interface Claim {
  /** Stable slug. The diff key across revisions, and the scoring key. */
  readonly id: string
  readonly category: ClaimCategory
  readonly statement: string
  readonly quantity: Quantity
  readonly span: ClaimSpan
  readonly evidence: Evidence
  /**
   * Instances the extractor found that contradict this claim. Zero is itself a
   * claim, and an extractor that never looks cannot honestly report it.
   */
  readonly counterCount: number
  /**
   * The observation that would refute this claim.
   *
   * Required and non-empty, which is the direct structural negation of a
   * Barnum statement: "you value clean code" has no honest answer here, so it
   * cannot be constructed.
   */
  readonly falsifiedBy: string
}

/**
 * A machine-perturbed claim used to test the *reader* rather than the
 * extractor — see docs/protocols/report-scoring.md.
 *
 * `kind` determines which scoring pass it belongs to. Polarity decoys work
 * blind, because the author has introspective access to their own preferences.
 * Count and project decoys do not: rejecting "27 of 963" in favour of an
 * unseen true "54 of 963" would require recalling a statistic the blind pass
 * has deliberately withheld. Those are scored in the open pass, where the
 * evidence contradicts them.
 */
export type DecoyKind = 'polarity-inverted' | 'count-perturbed' | 'projects-swapped'
export type ScoringPass = 'blind' | 'open'

/**
 * Which pass a decoy belongs to is DERIVED, never set.
 *
 * Making `scoredIn` an independent field would let `{kind: 'count-perturbed',
 * scoredIn: 'blind'}` typecheck — the exact combination the protocol spends a
 * paragraph rejecting, because a count-decoy in the blind pass asks the reader
 * to reject a number they were never shown.
 */
export function decoyPass(kind: DecoyKind): ScoringPass {
  // Polarity works blind: the author has introspective access to their own
  // preferences. Counts and project sets do not — they need visible evidence
  // to contradict them.
  return kind === 'polarity-inverted' ? 'blind' : 'open'
}

export interface Decoy {
  readonly claim: Claim
  readonly kind: DecoyKind
  /** The id of the real claim this was derived from. */
  readonly derivedFrom: string
}

/**
 * What the renderer produces: real claims plus tagged decoys.
 *
 * Decoys live HERE and never in `FingerprintPayload`. They are render-time
 * instrumentation for testing the reader, not fingerprint content — writing
 * them into a CoW revision would corrupt the artifact that later revisions
 * diff against.
 */
export interface ScorableReport {
  readonly categories: readonly CategoryClaims[]
  readonly decoys: readonly Decoy[]
  /** Seed the decoy selection was derived from, for reproducibility. */
  readonly decoySeed: number
  readonly ratesVersion: string
}

export type Verdict = 'true' | 'false' | 'unfalsifiable'

export interface ScoredClaim {
  readonly claimId: string
  readonly verdict: Verdict
}

/**
 * The gate result.
 *
 * `decoysAccepted` is checked FIRST and independently: if a count- or
 * project-decoy was marked true, `report score` prints that and exits non-zero
 * without computing percentages at all. A gate a reader can look past is not a
 * gate — see docs/protocols/report-scoring.md.
 */
export interface GateResult {
  readonly truePct: number
  readonly falsePct: number
  readonly unfalsifiablePct: number
  readonly decoysAccepted: readonly string[]
  readonly passed: boolean
  /** True when decoy acceptance voided the result before it was computed. */
  readonly voided: boolean
}

export const GATE_MIN_TRUE_PCT = 70
export const GATE_MAX_UNFALSIFIABLE_PCT = 15

export type FingerprintCategory =
  | 'standing-preferences'
  | 'communication-style'
  | 'working-style'
  | 'praise-correction-ratio'
  | 'recurring-questions'
  | 'project-fingerprints'

export interface CategoryClaims {
  readonly category: FingerprintCategory
  readonly claims: readonly Claim[]
}

/**
 * The canonical JSON stored in a CoW revision.
 *
 * Serialized exactly once at append time via canonical JSON, stored as bytes,
 * and read back verbatim — see `docs/adr/0004-domain-contracts.md`. That is
 * what makes "every prior revision reads back byte-identical" hold against a
 * serializer change or key-order drift.
 */
export interface FingerprintPayload {
  readonly schemaVersion: 1
  /** Valid time: the corpus horizon this extraction saw. */
  readonly asOf: string
  readonly extractorVersion: string
  readonly categories: readonly CategoryClaims[]
}

export interface FingerprintDiff {
  readonly added: readonly Claim[]
  readonly removed: readonly Claim[]
  readonly changed: readonly { readonly before: Claim; readonly after: Claim }[]
}

/**
 * A row of the retrospective baseline — success criterion 7, which says this
 * must be *stored*, not merely displayed. It is the pre-install control group
 * that replaces weekly A/B testing.
 */
export interface BaselineMetric {
  readonly preferenceSlug: string
  readonly restatementCount: number
  readonly sessionCount: number
  readonly daySpan: number
  readonly projectCount: number
  readonly evidence: Evidence
}

export const MIN_EVIDENCE_REFS = 3

/**
 * Builds `Evidence` from an accumulated array, or returns null.
 *
 * Extractors collect refs by pushing, and TypeScript will not narrow a mutable
 * array to a tuple — so without this, every extractor reaches for `as Evidence`
 * or a non-null-asserted spread, and the spec bans non-null assertions outside
 * tests. One named boundary instead of five casts, for the same reason the
 * `as*` id constructors exist.
 *
 * Requires three DISTINCT prompts. Three refs to the same prompt is one piece
 * of evidence wearing a hat, and is exactly what a model under instruction to
 * produce three will emit.
 */
export function toEvidence(refs: readonly EvidenceRef[]): Evidence | null {
  const seen = new Set<string>()
  const distinct: EvidenceRef[] = []
  for (const ref of refs) {
    if (seen.has(ref.promptUuid)) continue
    seen.add(ref.promptUuid)
    distinct.push(ref)
  }

  const [first, second, third, ...rest] = distinct
  if (first === undefined || second === undefined || third === undefined) return null
  return [first, second, third, ...rest]
}

/**
 * Runtime validation, for claims arriving from an LLM rather than being
 * constructed in TypeScript. The type enforces the shape at compile time; this
 * enforces it at the boundary where the compiler cannot see.
 */
export function validateClaim(claim: Claim): readonly string[] {
  const problems: string[] = []

  if (claim.id.trim().length === 0) {
    problems.push('id is empty — it is the diff and scoring key')
  }
  if (claim.statement.trim().length === 0) {
    problems.push('statement is empty')
  }

  if (claim.evidence.length < MIN_EVIDENCE_REFS) {
    problems.push(
      `needs >=${String(MIN_EVIDENCE_REFS)} evidence refs, has ${String(claim.evidence.length)}`,
    )
  }
  // Distinctness, not just count. Three refs to one prompt is a single piece of
  // evidence repeated, and is what a model under instruction to produce three
  // will emit when it only found one.
  const distinctPrompts = new Set(claim.evidence.map((ref) => ref.promptUuid))
  if (distinctPrompts.size < MIN_EVIDENCE_REFS) {
    problems.push(
      `needs >=${String(MIN_EVIDENCE_REFS)} DISTINCT prompts, has ${String(distinctPrompts.size)}`,
    )
  }
  if (claim.evidence.some((ref) => ref.quote.trim().length === 0)) {
    problems.push('an evidence ref has an empty quote')
  }

  if (claim.falsifiedBy.trim().length === 0) {
    problems.push('falsifiedBy is empty — the claim is unfalsifiable by construction')
  }

  if (claim.quantity.denominator <= 0) {
    problems.push('quantity.denominator must be positive — a count without one cannot be checked')
  }
  if (claim.quantity.count > claim.quantity.denominator) {
    problems.push('quantity.count exceeds its denominator')
  }
  if (claim.quantity.count < 0) {
    problems.push('quantity.count is negative')
  }
  if (claim.quantity.unit.trim().length === 0) {
    problems.push("quantity.unit is empty — '54 of 963' of what?")
  }

  if (claim.counterCount < 0) {
    problems.push('counterCount is negative')
  }

  // A pattern in one session on one day in one project is not a fingerprint.
  if (claim.span.sessions <= 0 || claim.span.days < 0 || claim.span.projects <= 0) {
    problems.push('span must cover at least one session and one project')
  }

  return problems
}
