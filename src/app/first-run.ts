import type {
  CategoryClaims,
  Claim,
  Decoy,
  DecoyKind,
  EvidenceRef,
  ScoringPass,
} from '../domain/claims.ts'
import { decoyPass, validateClaim } from '../domain/claims.ts'
import type { Prompt } from '../domain/corpus.ts'

/**
 * `report first-run`'s use-case logic: validation, the blind projection, and
 * `--verify-refs` reconciliation. No I/O — `RevisionStore.head()`,
 * `query.prompts({})`, and `process.stdout.write` all live in
 * `src/cli/first-run.ts`, mirroring `sample.ts`'s split between `runSampleDraw`
 * (decision) and the CLI (effect).
 *
 * RULING 1 (bead ateam-x7i planning comment): this module's input is
 * `readonly CategoryClaims[]` — already a frozen domain type — plus render
 * options. It does NOT construct `ScorableReport`. That type's only reason to
 * exist is `decoys` + `decoySeed: number`, and decoys are deferred to H3
 * (protocol amendment 1). A `decoySeed: 0` here would be a field with exactly
 * one honest inhabitant wearing a "this is meaningless" disclaimer — the
 * defect class this codebase already has a name for. The seam stays open:
 * `buildFirstRunModel` takes `decoys: readonly Decoy[]` and merges each one
 * via `decoyPass`, so wiring real decoys in at H3 is additive, not a rewrite.
 * At H2 the caller passes `[]` and every decoy-shaped branch below is dead
 * code that exercises to "no decoys", not a hardcoded absence this file has
 * to un-hardcode later.
 */

// ---------------------------------------------------------------------------
// Validation — RULING 4: invalid claims refuse the WHOLE report.
// ---------------------------------------------------------------------------

/**
 * Unexported unique symbol brand. The only way to produce a `ValidatedClaim`
 * is `validateClaims` below, so "the renderer received an invalid claim" is a
 * compile error at every call site, not a discipline someone has to remember
 * — same shape as `SampleDrawRefused` (`app/sample.ts`) making "wrote an
 * artifact after refusing" unrepresentable rather than merely avoided.
 */
declare const validated: unique symbol

/**
 * How many claims the scoring sheet renders, from success criterion 7: "For
 * each of the TOP SIX measured standing preferences, the report gives
 * restatement count, session span, day span, and project count."
 *
 * Pre-registered — it is in the spec and in `ateam-3a1`'s planning ruling
 * ("Store ALL qualifying patterns; render top six"), both committed before
 * any claim had been rendered or scored. Rendering every qualifying claim
 * instead was an omission, not a decision.
 *
 * It is not merely cosmetic: the number of rendered claims IS the denominator
 * of the >=70%-true gate, so it decides how many false verdicts the report can
 * absorb. That is precisely why it may only be set by a commit predating the
 * measurement it gates.
 */
export const MAX_RENDERED_CLAIMS = 6

export type ValidatedClaim = Claim & { readonly [validated]: true }

export interface ValidatedCategoryClaims {
  readonly category: CategoryClaims['category']
  readonly claims: readonly ValidatedClaim[]
}

/** One claim's validation failure, keyed so a refusal can print every offender, not just the first. */
export interface ClaimProblem {
  readonly category: CategoryClaims['category']
  readonly claimId: string
  readonly problems: readonly string[]
}

export interface ValidationOk {
  readonly ok: true
  readonly categories: readonly ValidatedCategoryClaims[]
}

export interface ValidationFailed {
  readonly ok: false
  readonly problems: readonly ClaimProblem[]
}

/**
 * Validates every claim in every category. Whole-report refusal, not
 * drop-and-render: dropping an invalid claim would silently change the 70/15
 * denominator the scoring protocol computes over — renegotiation by omission,
 * exactly what the standing rule (report-scoring.md:104) exists to prevent.
 *
 * Refusal is a VALUE, not a thrown error, so the renderer can print every
 * claim's full problem list (RULING 4) rather than stopping at the first
 * `validateClaim` failure. The CLI maps `ValidationFailed` to exit 1 via
 * `firstRunExitCode`.
 */
export function validateClaims(
  categories: readonly CategoryClaims[],
): ValidationOk | ValidationFailed {
  const problems: ClaimProblem[] = []
  for (const cc of categories) {
    for (const claim of cc.claims) {
      const claimProblems = validateClaim(claim)
      if (claimProblems.length > 0) {
        problems.push({ category: cc.category, claimId: claim.id, problems: claimProblems })
      }
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems }
  }

  // Every claim in `categories` just passed `validateClaim`, so the brand
  // cast here is the boundary the type exists to guard — nowhere else in this
  // module (or any importer) can construct a `ValidatedClaim` without going
  // through this loop.
  const validCategories: ValidatedCategoryClaims[] = categories.map((cc) => ({
    category: cc.category,
    claims: cc.claims as readonly ValidatedClaim[],
  }))
  return { ok: true, categories: validCategories }
}

// ---------------------------------------------------------------------------
// Blind projection — RULINGS 2 & 3.
// ---------------------------------------------------------------------------

/**
 * The blind pass's claim shape. STRUCTURALLY lacks `evidence`, `falsifiedBy`,
 * and `counterCount` — a renderer working against this type cannot write
 * `lines.push(claim.evidence[0].quote)`; there is no `.evidence` to name. That
 * is RULING 3: blind is enforced by the type checker at the render call site,
 * not by a renderer that receives a full `Claim` and is trusted to look away
 * from three of its fields.
 *
 * Withheld: `evidence` (every ref — quotes, session ids, project dirs,
 * timestamps), `falsifiedBy`, `counterCount`. RULING 2's rationale:
 * `falsifiedBy` is exactly the field that makes a claim LOOK falsifiable, and
 * the blind pass must be able to yield "unfalsifiable" — showing it
 * pre-answers the verdict the pass exists to ask. `counterCount` withheld for
 * the same reason: "0 contradicting instances found" is evidence-shaped
 * information the open pass, not the blind one, is for.
 *
 * Shown: `id` (needed to key a scoring checkbox against something), category,
 * statement, quantity (with its denominator — a bare "often" is exactly what
 * `Quantity` exists to forbid), span.
 */
export interface BlindClaim {
  readonly id: string
  readonly category: Claim['category']
  readonly statement: string
  readonly quantity: Claim['quantity']
  readonly span: Claim['span']
}

/**
 * Projects a `ValidatedClaim` down to `BlindClaim`.
 *
 * MUST build a fresh object literal, field by field — NEVER `{...claim}`.
 * `Claim` is structurally assignable to `BlindClaim` (it has every field
 * `BlindClaim` declares, plus extras), so the type system alone cannot stop a
 * spread from compiling here. The hole that leaves open: a renderer typed to
 * receive `BlindClaim` cannot NAME `.evidence`, but if the value flowing
 * through at runtime is actually a full `Claim` wearing a `BlindClaim` type,
 * `JSON.stringify` serializes every field on the real object regardless of
 * what TypeScript believes its type is — structural typing protects the
 * source text of this module, not the runtime shape of its output. Building
 * the return value as a five-field literal is what actually removes
 * `evidence`/`falsifiedBy`/`counterCount` from the object at runtime, which is
 * the only thing `JSON.stringify` or a `for...in` can observe. `{...claim}`
 * is the named mutant this function exists to make impossible by construction
 * — see `tests/unit/app-first-run.test.ts`'s blind-leak assertions, which
 * cover the JSON arm specifically because a spread is invisible to a
 * text-only assertion.
 */
export function toBlindClaim(claim: ValidatedClaim): BlindClaim {
  return {
    id: claim.id,
    category: claim.category,
    statement: claim.statement,
    quantity: claim.quantity,
    span: claim.span,
  }
}

// ---------------------------------------------------------------------------
// --verify-refs — RULING 6.
// ---------------------------------------------------------------------------

/**
 * Why a ref failed to verify. Six DISTINCT members, not a boolean, so a
 * failure always carries a diagnosable cause (`CheckOutcome`'s discipline —
 * "failed but carries no diagnostic" is unrepresentable, `verify-types.ts`).
 *
 *  - `dangling-uuid`: the prompt uuid is not in the index at all.
 *  - `session-mismatch`: the prompt exists, but its `sessionId` differs from
 *    the ref's.
 *  - `project-mismatch`: the prompt exists, but its `projectDir` differs.
 *  - `timestamp-mismatch`: the prompt exists, but its `timestamp` differs.
 *  - `quote-not-found`: every identifying field matches, but the quote is not
 *    an exact substring of the prompt's raw text.
 *  - `non-human-prompt`: the uuid resolves to a real prompt that is not
 *    human-authored — a distinct, diagnosable defect ("the extractor cited a
 *    system record as evidence of your behaviour"), not a dangling ref. The
 *    index is built with no `human` filter specifically so this case is
 *    distinguishable rather than reported as "dangling".
 */
export type RefFailureReason =
  | 'dangling-uuid'
  | 'session-mismatch'
  | 'project-mismatch'
  | 'timestamp-mismatch'
  | 'quote-not-found'
  | 'non-human-prompt'

export interface RefCheckOk {
  readonly ok: true
  readonly ref: EvidenceRef
}

export interface RefCheckFailed {
  readonly ok: false
  readonly ref: EvidenceRef
  readonly reason: RefFailureReason
  /** Operator-facing: names the prompt uuid and what disagreed. */
  readonly diagnosis: string
}

export type RefCheckResult = RefCheckOk | RefCheckFailed

export interface ClaimRefCheck {
  readonly claimId: string
  readonly results: readonly RefCheckResult[]
}

/**
 * Verifies one `EvidenceRef` against the prompt index.
 *
 * MATCH SEMANTICS (RULING 6, binding): EXACT substring on raw text —
 * `prompt.text.includes(ref.quote)`. No whitespace collapse, no case folding,
 * no trimming beyond what the extractor already trimmed for display.
 * `EvidenceRef.quote`'s own doc comment (`domain/claims.ts:18`) says "Quoted
 * from the prompt, unmodified" — this function IS the enforcement of that
 * contract, and a normalizing matcher would assert less than its name
 * implies: it would report "verified" for a quote the extractor silently
 * reworded. Any failure here is bucket (a) of the protocol's triage table
 * (report-scoring.md:86) — fix the extractor, never soften the matcher.
 *
 * Checks identifying fields BEFORE the quote, and reports the first one that
 * disagrees — a ref citing the wrong session entirely should not be reported
 * as "quote not found" (technically true, misleadingly specific) when the
 * more useful diagnosis is "this uuid belongs to a different session".
 */
function verifyOneRef(ref: EvidenceRef, index: ReadonlyMap<string, Prompt>): RefCheckResult {
  const prompt = index.get(ref.promptUuid)
  if (prompt === undefined) {
    return {
      ok: false,
      ref,
      reason: 'dangling-uuid',
      diagnosis: `promptUuid ${ref.promptUuid} is not in the store's prompt index`,
    }
  }
  if (!prompt.isHuman) {
    return {
      ok: false,
      ref,
      reason: 'non-human-prompt',
      diagnosis: `promptUuid ${ref.promptUuid} resolves to a non-human record — the extractor cited a system record as evidence of your behaviour`,
    }
  }
  if (prompt.sessionId !== ref.sessionId) {
    return {
      ok: false,
      ref,
      reason: 'session-mismatch',
      diagnosis: `promptUuid ${ref.promptUuid} belongs to session ${prompt.sessionId}, ref claims ${ref.sessionId}`,
    }
  }
  if (prompt.projectDir !== ref.projectDir) {
    return {
      ok: false,
      ref,
      reason: 'project-mismatch',
      diagnosis: `promptUuid ${ref.promptUuid} belongs to project ${prompt.projectDir}, ref claims ${ref.projectDir}`,
    }
  }
  if (prompt.timestamp !== ref.timestamp) {
    return {
      ok: false,
      ref,
      reason: 'timestamp-mismatch',
      diagnosis: `promptUuid ${ref.promptUuid} has timestamp ${prompt.timestamp}, ref claims ${ref.timestamp}`,
    }
  }
  if (!prompt.text.includes(ref.quote)) {
    return {
      ok: false,
      ref,
      reason: 'quote-not-found',
      diagnosis: `quote ${JSON.stringify(ref.quote)} is not an exact substring of promptUuid ${ref.promptUuid}'s text`,
    }
  }
  return { ok: true, ref }
}

/**
 * Verifies every evidence ref on every claim against the prompt index. PURE —
 * takes the index as an argument rather than querying a store itself, so this
 * function tests against hand-built `Prompt` literals with no database
 * (RULING 6's binding requirement).
 */
export function verifyEvidenceRefs(
  claims: readonly ValidatedClaim[],
  index: ReadonlyMap<string, Prompt>,
): readonly ClaimRefCheck[] {
  return claims.map((claim) => ({
    claimId: claim.id,
    results: claim.evidence.map((ref) => verifyOneRef(ref, index)),
  }))
}

/** True when every ref on every claim in every check passed. */
export function allRefsVerified(checks: readonly ClaimRefCheck[]): boolean {
  return checks.every((c) => c.results.every((r) => r.ok))
}

// ---------------------------------------------------------------------------
// Run-level invalidity for --verify-refs — RULING 6's ordering requirement.
// ---------------------------------------------------------------------------

/**
 * Why the prompt index itself cannot be trusted, checked FIRST and
 * unconditionally, before any per-ref result is interpreted.
 *
 * If the store is partial or empty, every ref would report `dangling-uuid` —
 * thirty local explanations for one global cause, sending the human to fix an
 * extractor that is fine. RULING 6 requires this be surfaced as ONE finding
 * ahead of, not mixed into, the per-ref table — same posture as
 * `RunInvalidity` in `corpus verify` (`verify-types.ts`).
 */
export type IndexInvalidityReason = 'partial-store' | 'empty-corpus'

export interface IndexInvalidity {
  readonly reason: IndexInvalidityReason
  readonly detail: string
}

// ---------------------------------------------------------------------------
// Decoys — seam only. Ruling 1: [] at H2, merge is identity.
// ---------------------------------------------------------------------------

/** One claim tagged with which scoring pass it belongs to, real or decoy. */
export interface PassClaim {
  readonly claim: ValidatedClaim
  /** `undefined` for a real claim; the decoy kind for an injected one. */
  readonly decoyKind: DecoyKind | undefined
  readonly derivedFrom: string | undefined
}

/**
 * A `Decoy` whose `.claim` has passed `validateClaim` — the brand is the
 * SAME `unique symbol` `ValidatedClaim` uses (see `validated` above), so a
 * `ValidatedDecoy`'s `.claim` IS a `ValidatedClaim` by construction, not by a
 * cast at the point `mergeDecoys` consumes it.
 *
 * N3 (planning review): before this type existed, `mergeDecoys` accepted raw
 * `Decoy[]` and cast `d.claim as ValidatedClaim` internally — a SECOND,
 * unguarded construction site for the brand, alongside the one inside
 * `validateClaims` (which runs only after the problem check). A comment said
 * decoys "go through validateClaims first", but nothing enforced it, and
 * `mergeDecoys` was exported — reachable from outside this module with an
 * arbitrary `Decoy[]`. Unreachable at H2 (decoys is always `[]`), but at H3
 * it is precisely the hole RULING 4 exists to close: an unvalidated decoy
 * claim (missing `falsifiedBy`, too few evidence refs) could flow onto the
 * blind or open sheet exactly like an unvalidated real claim could before
 * `validateClaims` existed.
 */
export interface ValidatedDecoy {
  readonly claim: ValidatedClaim
  readonly kind: DecoyKind
  readonly derivedFrom: string
}

/**
 * One decoy's validation failure. NOT `ClaimProblem` — that type's `category`
 * field is `CategoryClaims['category']` (`FingerprintCategory`, the GROUPING
 * a `CategoryClaims` bucket is keyed by), and a bare `Decoy` has no such
 * grouping; it carries only `Claim['category']` (`ClaimCategory`, the
 * individual claim's own category, a differently-membered union — see
 * `domain/claims.ts`'s `ClaimCategory` vs `FingerprintCategory`). Reusing
 * `ClaimProblem` here would silently narrow one union into the other.
 */
export interface DecoyProblem {
  readonly category: Claim['category']
  readonly claimId: string
  readonly problems: readonly string[]
}

export interface DecoyValidationOk {
  readonly ok: true
  readonly decoys: readonly ValidatedDecoy[]
}

export interface DecoyValidationFailed {
  readonly ok: false
  readonly problems: readonly DecoyProblem[]
}

/**
 * Validates every decoy's `.claim`, the same whole-batch-refusal shape
 * `validateClaims` uses for real claims (RULING 4) — one invalid decoy
 * refuses the batch, printing every offender, rather than silently dropping
 * it. This is `mergeDecoys`'s ONLY legal source of `ValidatedDecoy` values:
 * the brand is constructed here and nowhere else, closing the second
 * construction site N3 flagged.
 *
 * Unreachable in production at H2 (the CLI always passes `[]`, which is
 * trivially valid), but tested directly (`tests/unit/app-first-run.test.ts`)
 * so the H3 caller wiring real decoys in inherits a working gate rather than
 * discovering the hole at that point.
 */
export function validateDecoys(
  decoys: readonly Decoy[],
): DecoyValidationOk | DecoyValidationFailed {
  const problems: DecoyProblem[] = []
  for (const d of decoys) {
    const claimProblems = validateClaim(d.claim)
    if (claimProblems.length > 0) {
      problems.push({ category: d.claim.category, claimId: d.claim.id, problems: claimProblems })
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems }
  }

  // Every decoy's `.claim` just passed `validateClaim`, so this is the one
  // place `ValidatedDecoy` (and transitively `ValidatedClaim`) is
  // constructed for decoy input — same posture as `validateClaims` above.
  const validated: ValidatedDecoy[] = decoys.map((d) => ({
    claim: d.claim as ValidatedClaim,
    kind: d.kind,
    derivedFrom: d.derivedFrom,
  }))
  return { ok: true, decoys: validated }
}

/**
 * Merges real claims with decoys, routing each decoy to its pass via
 * `decoyPass` — never by a second, independently-settable field (see
 * `decoyPass`'s own doc comment in `domain/claims.ts` for why `scoredIn` is
 * derived, not stored).
 *
 * Takes `readonly ValidatedDecoy[]`, not `readonly Decoy[]` — the brand
 * guarantees every decoy here already passed `validateClaim`
 * (`validateDecoys`'s doc comment). At H2, the caller always passes `[]`
 * (decoy injection is deferred to H3 per protocol amendment 1), so this
 * reduces to the identity merge on `real`. That is the whole point of
 * keeping the seam here rather than special-casing "no decoys" at the call
 * site: H3 wires a non-empty, ALREADY-VALIDATED `decoys` array into the SAME
 * function, and nothing about routing changes.
 */
export function mergeDecoys(
  real: readonly ValidatedClaim[],
  decoys: readonly ValidatedDecoy[],
): readonly PassClaim[] {
  const realClaims: PassClaim[] = real.map((claim) => ({
    claim,
    decoyKind: undefined,
    derivedFrom: undefined,
  }))
  const decoyClaims: PassClaim[] = decoys.map((d) => ({
    claim: d.claim,
    decoyKind: d.kind,
    derivedFrom: d.derivedFrom,
  }))
  return [...realClaims, ...decoyClaims]
}

/** Which scoring pass a `PassClaim` belongs to. Real claims appear in both; decoys route via `decoyPass`. */
export function passClaimBelongsTo(pc: PassClaim, pass: ScoringPass): boolean {
  if (pc.decoyKind === undefined) return true
  return decoyPass(pc.decoyKind) === pass
}

// ---------------------------------------------------------------------------
// The outcome union — what the CLI gets back, and what the renderer consumes.
// ---------------------------------------------------------------------------

/** RULING 7: no store to extract from. Point at `ateam fingerprint extract`. */
export interface NoRevisionOutcome {
  readonly kind: 'no-revision'
}

/** RULING 4/5: a claim in the store violates `validateClaim`. Exit 1, zone 2 (our own data). */
export interface InvalidClaimsOutcome {
  readonly kind: 'invalid-claims'
  readonly problems: readonly ClaimProblem[]
}

/** RULING 6: the prompt index itself cannot be trusted — checked before any per-ref result. */
export interface RunInvalidOutcome {
  readonly kind: 'run-invalid'
  readonly invalidity: IndexInvalidity
}

/** RULING 5/6: verification ran and at least one ref failed. Exit 3. */
export interface RefsFailedOutcome {
  readonly kind: 'refs-failed'
  readonly model: ReportModel
  readonly checks: readonly ClaimRefCheck[]
}

/** The success path: a renderable report, refs verified or not attempted. */
export interface RenderedOutcome {
  readonly kind: 'rendered'
  readonly model: ReportModel
  /** `undefined` when `--verify-refs` was not passed. */
  readonly refChecks: readonly ClaimRefCheck[] | undefined
}

export type FirstRunOutcome =
  NoRevisionOutcome | InvalidClaimsOutcome | RunInvalidOutcome | RefsFailedOutcome | RenderedOutcome

/**
 * The header fields the scoring sheet's banner requires (see this module's
 * top-of-file comment and `first-run-render.ts`'s checkbox-grammar constants).
 * `decoysPresent` is derived from `decoys.length > 0` at the call site, never
 * stored independently — see `mergeDecoys`'s doc comment for the same
 * discipline applied to `decoyPass`.
 *
 * Deliberately does NOT carry `pass` or `refsVerified`. Both are facts about
 * a particular RENDER of the model, not about the model itself: the same
 * `ReportModel` is asked to render blind or open, and to render before or
 * after `--verify-refs` ran (a `RenderedOutcome`'s `refChecks` is what
 * carries whether verification happened at all). Putting either field on
 * `ReportHeader` would force `buildReportModel` to be called twice — once per
 * pass, once per verify state — for data that is otherwise identical.
 */
export interface ReportHeader {
  readonly revisionId: number
  readonly asOf: string
  readonly extractorVersion: string
  readonly payloadSha256: string
  readonly ratesVersion: string
  readonly decoysPresent: boolean
}

/** What the renderer actually consumes: a header plus the claims for BOTH passes, already merged with decoys. */
export interface ReportModel {
  readonly header: ReportHeader
  readonly blind: readonly PassClaim[]
  readonly open: readonly PassClaim[]
}

/**
 * Builds the renderable model from validated claims plus decoys (RULING 1's
 * seam — `decoys` is `[]` at H2). Takes `readonly ValidatedDecoy[]`, not raw
 * `Decoy[]` — a caller wiring real decoys in at H3 must run them through
 * `validateDecoys` first, same as real claims go through `validateClaims`
 * (N3: this is what keeps `ValidatedClaim` construction to the two guarded
 * sites, closing the second one `mergeDecoys` used to open on its own).
 *
 * Does not decide `--blind`/`--json`; the renderer picks `model.blind` or
 * `model.open` per its own `format`/`pass` arguments, so one model serves
 * both a `--blind` and a full render without rebuilding.
 */
export function buildReportModel(
  categories: readonly ValidatedCategoryClaims[],
  decoys: readonly ValidatedDecoy[],
  headerBase: Omit<ReportHeader, 'decoysPresent'>,
): ReportModel {
  // THE TOP-SIX CAP. Criterion 7 says "for each of the TOP SIX measured
  // standing preferences, THE REPORT GIVES ..." — the constraint is on the
  // report, and the storage clause beside it is separate and unbounded, so
  // the cap belongs HERE and never in the extractor. `FingerprintPayload` and
  // `baseline_metrics` keep every qualifying pattern, because the baseline's
  // whole purpose is a durable control group; only the scoring sheet is
  // capped.
  //
  // The claims arrive already ranked by the extractor (sessions desc,
  // projects desc, slug asc — total and deterministic), so `slice` takes the
  // genuine top six rather than an arbitrary six. That coupling is worth
  // naming: with a cap in place the extractor's SORT ORDER becomes part of
  // the scoring instrument, so changing that ordering changes which claims a
  // human ever sees, and is a protocol-visible change rather than an internal
  // refactor.
  //
  // Fewer than six render as however many qualified — the ruling is emit
  // fewer LOUDLY, never hard-fail, because a hard failure creates pressure to
  // pad the catalogue with weak patterns and that corrupts the
  // pre-registration.
  const allClaims = categories.flatMap((cc) => cc.claims).slice(0, MAX_RENDERED_CLAIMS)
  const merged = mergeDecoys(allClaims, decoys)
  return {
    header: { ...headerBase, decoysPresent: decoys.length > 0 },
    blind: merged.filter((pc) => passClaimBelongsTo(pc, 'blind')),
    open: merged.filter((pc) => passClaimBelongsTo(pc, 'open')),
  }
}
