import { canonicalJson } from '../domain/canonical.ts'
import type { EvidenceRef, Verdict } from '../domain/claims.ts'
import type {
  BlindClaim,
  ClaimProblem,
  ClaimRefCheck,
  FirstRunOutcome,
  IndexInvalidity,
  PassClaim,
  RefCheckFailed,
  ReportModel,
  ValidatedClaim,
} from './first-run.ts'
import { toBlindClaim } from './first-run.ts'

/**
 * Renders `FirstRunOutcome` for `report first-run`.
 *
 * PURE by design, same posture as `verify-render.ts` and `stats.ts`: no
 * `Store`, no filesystem, no clock — every date the sheet header prints
 * (`asOf`) comes from the `FingerprintPayload` the model was built from, never
 * from `new Date()` in this file, so two renders of one outcome are
 * byte-identical (a mutant this module's tests kill directly).
 *
 * THE SUPPRESSION RULING (this module's analogue of `verify-render.ts:36-88`):
 * `report score` (docs/protocols/report-scoring.md:66-76) exits on a decoy
 * failure "having printed only that fact — no percentages, no verdict,"
 * because "a gate a human can look past is not a gate." The same posture
 * applies to every REFUSAL outcome here — `no-revision`, `invalid-claims`,
 * `run-invalid`, `refs-failed` — in TEXT: each one suppresses the per-claim
 * table entirely and prints only the refusal. JSON never suppresses; see each
 * branch below for why (mirrors `renderVerify`'s json/text asymmetry).
 *
 * THE ARTIFACT-REFUSAL RULING (`sample.ts:107-119`): none of this module's
 * refusal branches are reachable from a call that also writes `--out` —
 * that ordering lives in `src/cli/first-run.ts`, which must call this
 * function, inspect `outcome.kind`, and only pass the result to
 * `writeArtifactFile` on `'rendered'`. This module cannot enforce that by
 * itself (it returns a string either way, same as `renderVerify` does for an
 * invalid run) — the CLI's ordering is the enforcement, this comment is the
 * seam it must respect.
 */

export type FirstRunFormat = 'text' | 'json'

// ---------------------------------------------------------------------------
// The checkbox grammar. Exported as constants so `report score` (H3) imports
// this vocabulary rather than re-deriving it from the rendered text — two
// independently-typed checkbox strings are exactly the kind of drift a
// parser discovers the hard way, mid-scoring-session.
// ---------------------------------------------------------------------------

export const VERDICTS: readonly Verdict[] = ['true', 'false', 'unfalsifiable']

/** `'true'` -> `'[ ] true'`. `report score`'s parser matches on this exact prefix. */
export function checkboxLine(verdict: Verdict): string {
  return `[ ] ${verdict}`
}

/**
 * `'my-claim-id'` -> `'  claim: my-claim-id'`. The delimiter line H3's parser
 * must anchor on to find where one claim's checkbox block starts — exported
 * (S4, planning review) for the same reason `checkboxLine` is: before this
 * existed, the two-space-indent `'  claim: '` prefix lived only as an inline
 * template literal inside `renderCheckboxBlock` below, so `report score`
 * would have had no choice but to re-guess it, and a future edit to this
 * file's indentation would silently break that guess with no compile error
 * on either side.
 */
export function claimHeaderLine(claimId: string): string {
  return `  claim: ${claimId}`
}

/** One claim's full checkbox block: id line, then one checkbox per verdict. */
function renderCheckboxBlock(claimId: string): readonly string[] {
  return [claimHeaderLine(claimId), ...VERDICTS.map((v) => `    ${checkboxLine(v)}`)]
}

// ---------------------------------------------------------------------------
// The mandatory banner — Amendment 1. Above the first claim, both passes,
// both formats. Not a footnote: report-scoring.md's own H2 ruling says this
// "must appear in the rendered artifact header, not only in the beads notes."
// ---------------------------------------------------------------------------

const DECOY_BANNER_LINES = [
  'DECOYS: NONE',
  'This report was rendered with no decoy claims injected (protocol amendment 1,',
  'H2 pilot). A GOOD score below is NOT evidence the scoring instrument works —',
  'it may only mean the reader agreed with plausible claims. Decoys are the only',
  'check that tests the READER rather than the extractor; without them this',
  'report may be used to TIGHTEN claim constraints, never to declare success',
  'criterion 6 on track.',
] as const

function renderDecoyBanner(decoysPresent: boolean): readonly string[] {
  if (decoysPresent) {
    // H3's shape once decoys are wired — kept distinct from the H2 banner
    // rather than silently reusing its wording, since the claim "no decoys"
    // would be false.
    return [
      'DECOYS: PRESENT',
      'This report includes seeded decoy claims — see docs/protocols/report-scoring.md.',
    ]
  }
  return [...DECOY_BANNER_LINES]
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

/**
 * `refsVerified` reads `not attempted`, not `no`, when `--verify-refs` was
 * never passed. `renderRenderedText`/`Json` are only ever reached for a
 * `'rendered'` outcome — verification either did not run at all
 * (`refChecks === undefined`) or ran and every ref passed (`refs-failed` is a
 * SEPARATE outcome for the case where it ran and something failed). So `no`
 * would misreport "verification ran and rejected this sheet", a stronger and
 * more alarming claim than the truth, in the one state where nothing was
 * checked at all.
 */
function renderHeaderText(
  model: ReportModel,
  pass: 'blind' | 'open',
  refsVerified: boolean,
): string[] {
  const h = model.header
  return [
    `ateam report first-run  (${pass} pass)`,
    `  revision:          ${String(h.revisionId)}`,
    `  asOf:              ${h.asOf}`,
    `  extractorVersion:  ${h.extractorVersion}`,
    `  payload sha256:    ${h.payloadSha256}`,
    `  ratesVersion:      ${h.ratesVersion}`,
    `  refs verified:     ${refsVerified ? 'yes' : 'not attempted'}`,
  ]
}

// ---------------------------------------------------------------------------
// Blind-pass rendering
// ---------------------------------------------------------------------------

function quantityText(q: BlindClaim['quantity']): string {
  return `${String(q.count)} of ${String(q.denominator)} ${q.unit}`
}

function spanText(s: BlindClaim['span']): string {
  return `${String(s.sessions)} sessions, ${String(s.days)} days, ${String(s.projects)} projects`
}

function renderBlindClaimText(bc: BlindClaim, decoyTag: string | undefined): readonly string[] {
  const lines: string[] = []
  const tag = decoyTag === undefined ? '' : ` [DECOY:${decoyTag}]`
  lines.push(`- ${bc.id}${tag}  (${bc.category})`)
  lines.push(`  statement:  ${bc.statement}`)
  lines.push(`  quantity:   ${quantityText(bc.quantity)}`)
  lines.push(`  span:       ${spanText(bc.span)}`)
  lines.push(...renderCheckboxBlock(bc.id))
  return lines
}

function renderBlindTextBody(claims: readonly PassClaim[]): string[] {
  const lines: string[] = []
  for (const pc of claims) {
    const bc = toBlindClaim(pc.claim)
    lines.push(...renderBlindClaimText(bc, pc.decoyKind))
    lines.push('')
  }
  return lines
}

// ---------------------------------------------------------------------------
// Open-pass rendering
// ---------------------------------------------------------------------------

function renderEvidenceRefText(ref: EvidenceRef): string {
  return `      - [${ref.sessionId} / ${ref.promptUuid} / ${ref.projectDir} @ ${ref.timestamp}] "${ref.quote}"`
}

function renderOpenClaimText(
  claim: ValidatedClaim,
  decoyTag: string | undefined,
): readonly string[] {
  const lines: string[] = []
  const tag = decoyTag === undefined ? '' : ` [DECOY:${decoyTag}]`
  lines.push(`- ${claim.id}${tag}  (${claim.category})`)
  lines.push(`  statement:     ${claim.statement}`)
  lines.push(`  quantity:      ${quantityText(claim.quantity)}`)
  lines.push(`  span:          ${spanText(claim.span)}`)
  lines.push(`  counterCount:  ${String(claim.counterCount)}`)
  lines.push(`  falsifiedBy:   ${claim.falsifiedBy}`)
  lines.push('  evidence:')
  for (const ref of claim.evidence) {
    lines.push(renderEvidenceRefText(ref))
  }
  lines.push(...renderCheckboxBlock(claim.id))
  return lines
}

function renderOpenTextBody(claims: readonly PassClaim[]): string[] {
  const lines: string[] = []
  for (const pc of claims) {
    lines.push(...renderOpenClaimText(pc.claim, pc.decoyKind))
    lines.push('')
  }
  return lines
}

// ---------------------------------------------------------------------------
// JSON claim shapes — mirror the text fields exactly, per pass.
// ---------------------------------------------------------------------------

function blindClaimJson(pc: PassClaim): Record<string, unknown> {
  const bc = toBlindClaim(pc.claim)
  return {
    id: bc.id,
    category: bc.category,
    statement: bc.statement,
    quantity: bc.quantity,
    span: bc.span,
    decoyKind: pc.decoyKind ?? null,
  }
}

function openClaimJson(pc: PassClaim): Record<string, unknown> {
  const claim = pc.claim
  return {
    id: claim.id,
    category: claim.category,
    statement: claim.statement,
    quantity: claim.quantity,
    span: claim.span,
    counterCount: claim.counterCount,
    falsifiedBy: claim.falsifiedBy,
    evidence: claim.evidence,
    decoyKind: pc.decoyKind ?? null,
  }
}

// ---------------------------------------------------------------------------
// Refusal rendering — one branch per FirstRunOutcome member.
// ---------------------------------------------------------------------------

function renderNoRevisionText(): string {
  return [
    '='.repeat(78),
    'NO REVISION — nothing to render',
    '='.repeat(78),
    '',
    'RevisionStore.head() returned null: no fingerprint revision has been',
    'written to this store yet. Run `ateam fingerprint extract` first.',
  ].join('\n')
}

function renderNoRevisionJson(): string {
  return canonicalJson({ outcome: 'no-revision' })
}

function renderInvalidClaimsText(problems: readonly ClaimProblem[]): string {
  const lines: string[] = [
    '='.repeat(78),
    'INVALID CLAIMS — the whole report is refused',
    '='.repeat(78),
    '',
    `${String(problems.length)} claim(s) failed validateClaim. Dropping only the`,
    'invalid claims would silently change the 70/15 scoring denominator, so',
    'NOTHING below is rendered until every claim in the store is valid.',
    '',
  ]
  for (const p of problems) {
    lines.push(`- ${p.claimId}  (${p.category})`)
    for (const problem of p.problems) {
      lines.push(`    ${problem}`)
    }
  }
  return lines.join('\n')
}

function renderInvalidClaimsJson(problems: readonly ClaimProblem[]): string {
  return canonicalJson({ outcome: 'invalid-claims', problems })
}

/**
 * S3 (planning review): takes `IndexInvalidity`, the domain type — not the
 * structural `{ reason: string; detail: string }` this function used to
 * accept, which widened `reason` from `IndexInvalidityReason` (a two-member
 * union: `'partial-store' | 'empty-corpus'`) down to a bare `string`. A
 * structural parameter type accepts ANY string in `reason`, so a typo'd
 * `'parital-store'` at a call site would compile clean and only be caught (if
 * at all) by a human reading rendered output — the same "asserts less than
 * its name implies" shape this codebase's own house style warns against.
 * Importing the branded union means a typo is a `tsc` error at the call site.
 */
function renderRunInvalidText(invalidity: IndexInvalidity): string {
  return [
    '='.repeat(78),
    'RUN INVALID — evidence below is NOT usable for --verify-refs',
    '='.repeat(78),
    '',
    `  INVALID RUN — ${invalidity.reason}: ${invalidity.detail}`,
    '',
    '(per-ref results suppressed — every ref would report "dangling" for this',
    'one global cause, which would misdiagnose a fine extractor)',
  ].join('\n')
}

function renderRunInvalidJson(invalidity: IndexInvalidity): string {
  return canonicalJson({ outcome: 'run-invalid', invalidity })
}

/**
 * Renders one FAILED ref check. Takes `RefCheckFailed` specifically, not the
 * `RefCheckOk | RefCheckFailed` union `ClaimRefCheck.results` carries —
 * `renderRefsFailedText` below only ever calls this after filtering to
 * `!r.ok`, and a signature that still admitted the `ok` branch would leave an
 * `if (r.ok)` arm no test could ever exercise (a passing ref has nothing to
 * report in a table whose whole reason for existing is failures).
 */
function refResultLine(r: RefCheckFailed): string {
  return `    FAIL  ${r.ref.promptUuid}  [${r.reason}]  ${r.diagnosis}`
}

function renderRefsFailedText(checks: readonly ClaimRefCheck[]): string {
  const lines: string[] = [
    '='.repeat(78),
    'REFS FAILED — --verify-refs found at least one bad reference',
    '='.repeat(78),
    '',
    '(per-claim table suppressed — this is a reconciliation failure, not a',
    'schema violation; re-extract rather than trust any claim below)',
    '',
  ]
  for (const c of checks) {
    // Type predicate, not a bare `!r.ok` filter: TS cannot narrow
    // `RefCheckOk | RefCheckFailed` to `RefCheckFailed` from a boolean
    // negation alone, and `refResultLine` below is typed to take
    // `RefCheckFailed` specifically (see its own doc comment for why).
    const failures = c.results.filter((r): r is RefCheckFailed => !r.ok)
    if (failures.length === 0) continue
    lines.push(`- ${c.claimId}`)
    for (const r of failures) {
      lines.push(refResultLine(r))
    }
  }
  return lines.join('\n')
}

function renderRefsFailedJson(checks: readonly ClaimRefCheck[]): string {
  return canonicalJson({ outcome: 'refs-failed', checks })
}

// ---------------------------------------------------------------------------
// The rendered (success) branch
// ---------------------------------------------------------------------------

function renderRenderedText(
  model: ReportModel,
  format: 'blind' | 'open',
  refsVerified: boolean,
): string {
  const lines: string[] = []
  lines.push(...renderHeaderText(model, format, refsVerified))
  lines.push('')
  lines.push(...renderDecoyBanner(model.header.decoysPresent))
  lines.push('')
  if (format === 'blind') {
    lines.push(...renderBlindTextBody(model.blind))
  } else {
    lines.push(...renderOpenTextBody(model.open))
  }
  // Trailing-newline normalization does NOT happen here — see
  // `renderFirstRun`'s doc comment (S1). `renderBlindTextBody`/
  // `renderOpenTextBody` each push a trailing `''` per claim, which
  // `join('\n')` turns into one or more trailing newlines depending on claim
  // count; stripping them here would still leave every OTHER branch of this
  // module (refusal text, both JSON forms) with their own, different
  // trailing-newline count. One normalization point for the whole function is
  // simpler than five.
  return lines.join('\n')
}

function renderRenderedJson(
  model: ReportModel,
  format: 'blind' | 'open',
  refsVerified: boolean,
): string {
  const h = model.header
  const claims =
    format === 'blind' ? model.blind.map(blindClaimJson) : model.open.map(openClaimJson)
  return canonicalJson({
    outcome: 'rendered',
    pass: format,
    header: {
      revisionId: h.revisionId,
      asOf: h.asOf,
      extractorVersion: h.extractorVersion,
      payloadSha256: h.payloadSha256,
      ratesVersion: h.ratesVersion,
      refsVerified,
      decoysPresent: h.decoysPresent,
    },
    decoyBanner: renderDecoyBanner(h.decoysPresent),
    verdicts: VERDICTS,
    claims,
  })
}

/**
 * Renders one `FirstRunOutcome`.
 *
 * `pass` selects blind vs open for the `'rendered'` outcome only — every
 * refusal outcome ignores it, since a refusal has no per-pass content to
 * choose between.
 *
 * CONTRACT (S1): the returned string NEVER ends in a newline, in either
 * format, for any outcome. Before this normalization existed here, each
 * branch disagreed independently — `renderRenderedText` stripped down to
 * exactly one trailing `\n` while `canonicalJson` (every JSON branch) emits
 * none at all and the refusal TEXT branches emit none either, and
 * `src/cli/first-run.ts`'s `finish` then appended its OWN `\n` on top for
 * every stdout/stderr write — so a rendered-text artifact on disk ended
 * `\n`, that same text printed to a terminal ended `\n\n`, and a JSON
 * artifact on disk ended with no newline while JSON on a terminal ended
 * `\n`. Four call sites, four different byte-for-byte endings for content
 * that is otherwise identical — exactly the kind of drift `report score`
 * (H3)'s parser would have to special-case per input source. Normalizing
 * ONCE, here, at the single exit point every caller goes through, means the
 * CLI's `finish` can unconditionally append exactly one `\n` for a
 * human-facing write and `writeArtifactFile`/`--out` can do the same,
 * without either needing to know what any branch above did internally.
 */
export function renderFirstRun(
  outcome: FirstRunOutcome,
  format: FirstRunFormat,
  pass: 'blind' | 'open',
): string {
  const rendered = ((): string => {
    switch (outcome.kind) {
      case 'no-revision':
        return format === 'json' ? renderNoRevisionJson() : renderNoRevisionText()
      case 'invalid-claims':
        return format === 'json'
          ? renderInvalidClaimsJson(outcome.problems)
          : renderInvalidClaimsText(outcome.problems)
      case 'run-invalid':
        return format === 'json'
          ? renderRunInvalidJson(outcome.invalidity)
          : renderRunInvalidText(outcome.invalidity)
      case 'refs-failed':
        return format === 'json'
          ? renderRefsFailedJson(outcome.checks)
          : renderRefsFailedText(outcome.checks)
      case 'rendered':
        return format === 'json'
          ? renderRenderedJson(outcome.model, pass, outcome.refChecks !== undefined)
          : renderRenderedText(outcome.model, pass, outcome.refChecks !== undefined)
    }
  })()
  return rendered.replace(/\n+$/, '')
}
