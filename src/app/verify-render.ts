import { canonicalJson } from '../domain/canonical.ts'
import type {
  CheckId,
  CheckKind,
  CheckOutcome,
  Measurement,
  RunInvalidity,
  VerifyReport,
} from './verify-types.ts'
import { CHECK_SPECS } from './verify-types.ts'

/**
 * Renders `VerifyReport` for `corpus verify`.
 *
 * `corpus verify`'s entire reason for existing is spec:333-354: fixtures
 * prove the code does what its author thinks, not that what the author
 * thinks matches the real corpus, so every silently-wrong-able number gets a
 * second computation that "share[s] no code with the production path"
 * (spec:334, spec:337). That second computation is worthless as evidence if
 * this renderer then blurs its result back into something a skimming reader
 * can misread — a check that only asserted production against itself
 * (`kind: 'self-assert'`) rendered indistinguishably from one that ran an
 * independent filesystem walk would silently launder exactly the confidence
 * gap spec:354 names: "it does not catch both implementations sharing a
 * misreading of this spec." This module's job is to keep that gap visible in
 * the text a human actually reads, all the way from a single check's kind
 * label down to the top-line summary's "N independently confirmed" count.
 *
 * PURE by design, same posture as `stats.ts`: no `Store`, no filesystem, no
 * clock, returns a string. That purity is what makes this file testable
 * against hand-built `VerifyReport` literals instead of a live corpus scan —
 * the CLI (W4, `ateam-cim.22`) owns writing the result anywhere.
 *
 * REQUIREMENT-2 RULING — run-invalidity suppresses the per-check table in
 * text, but never in JSON.
 *
 * `VerifyReport.invalidity`'s own doc comment (verify-types.ts:480-488) says
 * a renderer "is expected to surface that ahead of, not mixed into, the
 * per-check table" — it does not by itself settle whether the table renders
 * at all. Two readings are defensible:
 *
 *   (a) Banner-then-table: print the invalidity finding first, prominently,
 *       then still show every check's PASS/FAIL/UNCOMPUTABLE underneath, on
 *       the theory that a human who scrolls past the banner deserves to see
 *       what data is available anyway.
 *   (b) Suppression: an invalid run prints ONLY the invalidity finding. No
 *       check table at all.
 *
 * This module rules (b) for text, following `report score`'s precedent
 * (docs/protocols/report-scoring.md:66-76) exactly: on a decoy failure that
 * protocol "exits non-zero having printed only that fact — no percentages,
 * no verdict," because "a gate a human can look past is not a gate." The
 * reasoning transfers without modification. A table of ten green PASS rows
 * sitting under an invalidity notice is precisely the kind of artifact that
 * gets screenshotted, pasted into a PR description, or glanced at from three
 * feet away — and every one of those readers sees ten passes and a banner
 * they didn't read. `report score`'s insight is that the failure mode isn't
 * "the reader doesn't know" (the banner tells them), it's "the reader can
 * choose not to look" (the table lets them). Removing the table removes that
 * choice. A `reader-version-mismatch` or a `double-scan-identity` check run
 * against snapshots that never had a real rescan between them (
 * `snapshots-not-distinct-runs`) doesn't produce ten suspect verdicts that
 * are merely asterisked — spec:337's whole premise (independent
 * reconciliation) is void for the entire run, and nine PASSes computed under
 * a voided premise are not nine weaker passes, they are nine numbers that
 * were never evidence of anything to begin with. Printing them invites
 * exactly the selective reading `report score` was built to foreclose.
 *
 * JSON does not suppress, ever — it always carries the full `checks` map
 * alongside `invalidity`, unabridged. `report score`'s posture is aimed at a
 * human skimming a terminal; a machine parsing this JSON (the next stage of
 * the M0 pipeline, or a future audit) has no skimming problem and every
 * reason to want the raw per-check data even when the run is invalid — a
 * process rebuilding a trend line across many verify runs should not have to
 * special-case "invalidity was non-empty" into "no data was recorded that
 * day." The dishonesty risk (0.5) exists at the point of human interpretation
 * (rendering a false-looking green table), not at the point of data storage.
 * `invalidity` is emitted FIRST in JSON's key order (before canonicalization
 * sorts it — see `renderJson`) for the same reason it renders first in text:
 * a reader who reads a JSON payload top-to-bottom, or a diff of two reports,
 * should meet the fact that invalidates everything below it before meeting
 * anything it invalidates. Canonical sorting alphabetizes the actual output
 * regardless (`checks` < `invalidity` < `ratesVersion` < `readerVersion`), so
 * this ordering intent lives only in this comment and in `renderJson`'s
 * object-literal order as documentation of intent, not as an emitted
 * guarantee — flagged here so a future editor does not mistake alphabetical
 * key order for an accident.
 */

export type VerifyFormat = 'text' | 'json'

/**
 * Looks up one check's outcome, widened to `CheckOutcome | undefined`.
 *
 * `report.checks` is typed `Readonly<Record<CheckId, CheckOutcome>>`
 * (verify-types.ts:499-504 — a total map, one entry per `CheckId`), and
 * `verify-types.ts`'s own doc comment on that field is explicit that
 * `noUncheckedIndexedAccess` "still reads back as possibly-undefined at
 * lookup sites" — but empirically, in this codebase's TypeScript version,
 * indexing a `Record<K, V>` with a value already narrowed to exactly `K`
 * resolves to `V`, not `V | undefined`; `noUncheckedIndexedAccess` only bites
 * index SIGNATURES (`{ [key: string]: V }`), not a mapped type indexed by its
 * own covering key union. Confirmed against this repo's `tsconfig.eslint.json`
 * before writing this function — a direct `report.checks[id]` compiles with
 * no possibly-undefined type, and `@typescript-eslint/no-unnecessary-condition`
 * (an ERROR under strictTypeChecked here) then correctly rejects an
 * `=== undefined` guard on it as dead code, since nothing in the TYPE admits
 * that value.
 *
 * That leaves a real gap: `runVerify` (W3a) could still, at runtime, build a
 * `checks` object missing a key (a forgotten push, an early return) with
 * nothing catching it before this renderer — the type's guarantee is
 * static, not enforced by any constructor. This helper is the deliberate
 * seam that keeps that defense possible without fighting the linter: casting
 * the lookup through `Partial` widens the TYPE at the one place this module
 * needs it to, so `renderText`'s `undefined` branch below is reachable by
 * the type checker's own lights, not dead code with the guard suppressed.
 */
function lookupOutcome(
  checks: Readonly<Record<CheckId, CheckOutcome>>,
  id: CheckId,
): CheckOutcome | undefined {
  return (checks as Readonly<Partial<Record<CheckId, CheckOutcome>>>)[id]
}

/** Thousands separators, matching `stats.ts`'s `fmt` exactly — same reader, same terminal. */
function fmt(n: number): string {
  return n.toLocaleString('en-US')
}

/**
 * `0.0363` -> `"3.63%"`. Never a bare fraction, for the same reason as
 * `stats.ts`'s `fmtPercent`.
 *
 * Two decimals is right for the rates this harness actually reports —
 * `human-rate-band`'s [2%, 8%] and the 3.63% measured corpus rate — but a
 * hardcoded `.toFixed(2)` carries the SAME fabricated-zero defect
 * `fmtThresholdNumber` exists to fix, one call site away: a real rate of
 * 0.004% renders `"0.00%"`, a confirmed zero invented from a measured
 * non-zero. That case is not hypothetical here — `human-rate-band` failing
 * LOW is an expected outcome (a filter matching too little), and its
 * evidence line is exactly where a fabricated 0.00% would appear.
 *
 * So the precision grows, like `fmtThresholdNumber`'s, only when two decimals
 * would render a non-zero rate as zero. A genuine zero still prints
 * `"0.00%"`, which is correct and is what a reader expects.
 */
function fmtPercent(fraction: number): string {
  const scaled = fraction * 100
  if (scaled === 0) return '0.00%'
  for (let digits = 2; digits <= MAX_FRACTIONAL_DIGITS; digits += 1) {
    const rendered = scaled.toFixed(digits)
    if (Number.parseFloat(rendered) !== 0) return `${rendered}%`
  }
  return `${scaled.toExponential(2)}%`
}

/**
 * A general-purpose number formatter for `ThresholdMeasurement.value`/`.bound`.
 *
 * Unlike `fmt`, which is `stats.ts`'s integer-count formatter and truncates
 * anything under 1 to `"0"` via bare `toLocaleString`, `ThresholdMeasurement`
 * spans genuinely different scales across its checks: `branch-liveness`'s
 * `abandonedPrompts > 0` and `cache-read-ratio`'s billions-of-tokens
 * inequality are large integer counts, but `schema-rejection-rate`'s `< 0.1%`
 * check compares a RATE — `verify-types.ts`'s own `ThresholdMeasurement` doc
 * comment names it directly. `fmt(0.0004)` renders `"0"`, which silently
 * turns "the rate is 0.04%, safely under the 0.1% bound" into "the rate is
 * exactly zero" — a fabricated "confirmed zero" of exactly the kind
 * requirement 5's `indeterminate`-vs-zero distinction exists to prevent, just
 * arrived at through a formatter bug instead of a missing measurement.
 *
 * The digit count grows until the rendered value is distinguishable from
 * zero, stopping at `MAX_FRACTIONAL_DIGITS` so a pathological input cannot
 * print a 100-character number; below that it falls through to exponential,
 * which is honest — it says "very small" without claiming to be zero. Values
 * at or above 1 keep `fmt`'s thousands separators, since every threshold at
 * that scale in this harness is a count (`branch-liveness`'s
 * `abandonedPrompts > 0`, `cache-read-ratio`'s billions of tokens).
 *
 * This function deliberately does NOT know about the bound its value is
 * being compared against — see `renderThreshold` for the separate problem of
 * a value that rounds INTO its own bound, which needs both numbers at once
 * and therefore cannot be solved by a formatter that receives one.
 */
const MAX_FRACTIONAL_DIGITS = 12

function fmtThresholdNumber(n: number): string {
  if (Number.isInteger(n)) return fmt(n)
  if (Math.abs(n) >= 1) return fmt(Math.round(n))

  // Grow precision until the value is no longer indistinguishable from zero.
  // `0.0004` needs 4 digits; `0.00000004` needs 8. A value smaller than
  // `MAX_FRACTIONAL_DIGITS` can express falls through to exponential, which
  // is honest — it says "very small" without claiming to be zero.
  for (let digits = 2; digits <= MAX_FRACTIONAL_DIGITS; digits += 1) {
    const rendered = n.toFixed(digits)
    if (Number.parseFloat(rendered) !== 0) return trimTrailingZeros(rendered)
  }
  return n.toExponential(2)
}

/** `"0.00040"` -> `"0.0004"`. Never strips into an integer-looking `"0"`. */
function trimTrailingZeros(rendered: string): string {
  if (!rendered.includes('.')) return rendered
  const trimmed = rendered.replace(/0+$/, '')
  return trimmed.endsWith('.') ? `${trimmed}0` : trimmed
}

/**
 * Renders a threshold comparison so the printed numbers can never CONTRADICT
 * the verdict printed beside them.
 *
 * The failure this exists to prevent: `schema-rejection-rate`'s bound is
 * `0.001`, and a true rate of `0.00099995` is genuinely under it — a correct
 * `PASS`. But at any fixed precision that rate renders as `"0.001"`, so the
 * evidence artifact would read `value 0.001 < bound 0.001 ... PASS`. A reader
 * has no way to tell whether the verdict or the number is the one to trust,
 * and this document's ONLY job is being trustworthy to a human deciding
 * whether M0 closes. Losing precision is fine; printing a comparison that
 * refutes itself is not.
 *
 * The fix has to live here rather than in `fmtThresholdNumber` because it
 * needs BOTH numbers: "distinguishable from zero" (which the formatter can
 * decide alone) is a different property from "distinguishable from the bound"
 * (which it cannot).
 *
 * Note what this does NOT do: escalate precision until the two separate.
 * That approach is unwinnable — for ANY fixed number of digits there is a
 * value close enough to the bound to render identically (`0.00099995` and
 * `0.001` first differ at the eighth significant digit), so each escalation
 * just moves the collision somewhere else. Worse, it degrades the COMMON
 * case: a clean `0.0004 < 0.001` would become `4.000e-4 < 1.000e-3` to
 * defend against a case that essentially never occurs.
 *
 * So when the two render alike, the relationship is stated in WORDS instead.
 * The verdict is computed upstream from the real `number` values, never from
 * these strings, so the qualifier is always true even though the digits
 * beside it cannot show why — which is the honest thing to print, and the
 * same posture as `indeterminate` rendering as `UNCOMPUTABLE` rather than as
 * a number nobody measured.
 */
function renderThreshold(value: number, comparator: string, bound: number): string {
  const renderedValue = fmtThresholdNumber(value)
  const renderedBound = fmtThresholdNumber(bound)
  const base = `value ${renderedValue} ${comparator} bound ${renderedBound}`
  // Compared as NUMBERS, not as strings. A string test misses the
  // asymmetric-format case: `0.999999` takes the `< 1` path and renders
  // `"1.0"`, while the integer bound `1` renders `"1"` — different strings,
  // identical value to a reader, and no qualifier. Parsing both back is what
  // makes the guard test what it means ("do these read as the same number")
  // rather than an artifact of which formatting branch each took.
  const readsAlike = Number.parseFloat(renderedValue) === Number.parseFloat(renderedBound)
  if (!readsAlike || value === bound) return base
  const relation = value < bound ? 'below' : 'above'
  return `${base}  (value is ${relation} the bound; they round alike at this precision)`
}

function padLabel(label: string, width: number): string {
  return label.padEnd(width)
}

/** How many `setDifference` sample ids to show inline before eliding the rest. Matches spec's "say 10" bound. */
const SET_DIFFERENCE_SAMPLE_BOUND = 10

/**
 * A short, one-line-friendly rendering of one `Measurement` variant.
 *
 * Requirement 6: exhaustive over all five variants, enforced by
 * `noFallthroughCasesInSwitch` plus the absence of a `default` case — a sixth
 * `Measurement` variant added to the union without a case here is a `tsc`
 * error at this function, not a silent fallthrough to "unknown measurement."
 *
 * Every branch that renders a rate or a bounded comparison names BOTH sides
 * of the comparison inline (requirement 4 — spec:352's "not pedantry": a rate
 * with no denominator is a number the reader will misinterpret). `band` and
 * `threshold` in particular carry no natural "denominator," but they do carry
 * a bound, and the bound is rendered with the same "never a bare number"
 * discipline for the same reason.
 */
function renderMeasurement(m: Measurement): string {
  switch (m.kind) {
    case 'band':
      return `value ${fmtPercent(m.value)} within band [${fmtPercent(m.lo)}, ${fmtPercent(m.hi)}]`
    case 'relative': {
      // NOT `Math.round`. On the real corpus's ~40 projects a 1% tolerance is
      // ±0.4, and rounding renders "±0" — stating that NO deviation is
      // permitted while the check actually permits some, in the same line as
      // the numbers a reader uses to check the verdict by hand. The same
      // fabricated-zero shape as `fmt(0.0004)` and `fmtPercent(0.00004)`,
      // arrived at through rounding instead of truncation.
      //
      // `fmtThresholdNumber` already handles both regimes: thousands
      // separators for the counts (±25 files on 2,500) and real digits for
      // the fractions (±0.4 projects).
      const toleranceAbs = m.reference * m.toleranceFraction
      return (
        `observed ${fmt(m.observed)} vs reference ${fmt(m.reference)}` +
        ` (tolerance ${fmtPercent(m.toleranceFraction)} = ±${fmtThresholdNumber(toleranceAbs)})`
      )
    }
    case 'exact':
      return `observed ${fmt(m.observed)} vs reference ${fmt(m.reference)} (must match exactly)`
    case 'threshold':
      return renderThreshold(m.value, m.comparator, m.bound)
    case 'setDifference': {
      const parts = [`countA ${fmt(m.countA)}, countB ${fmt(m.countB)}`]
      parts.push(renderSetDifferenceSide('missingFromB', m.missingFromB, m.missingFromBCount))
      parts.push(renderSetDifferenceSide('missingFromA', m.missingFromA, m.missingFromACount))
      return parts.join('; ')
    }
  }
}

/**
 * One side of a `setDifference`: the sample array plus its true count.
 *
 * Requirement 6's elision rule: `sample` is already bounded to
 * `SET_DIFFERENCE_SAMPLE_BOUND` entries by the producer (`verify-types.ts`'s
 * `SetDifferenceMeasurement` doc comment — "capped at ten entries"), but this
 * renderer treats that as a documented contract to VERIFY, not to trust
 * blindly — same defensive posture as `stats.ts`'s `densifyAnomalyCounts`.
 * If `trueCount` exceeds what `sample` actually holds, the elided count is
 * named explicitly rather than left for the reader to compute from two other
 * numbers.
 */
function renderSetDifferenceSide(
  label: string,
  sample: readonly string[],
  trueCount: number,
): string {
  const shown = sample.slice(0, SET_DIFFERENCE_SAMPLE_BOUND)
  const elided = trueCount - shown.length
  const idList = shown.length === 0 ? '(none)' : shown.join(', ')
  const elisionNote = elided > 0 ? ` (+${fmt(elided)} more, elided)` : ''
  return `${label} ${fmt(trueCount)}: [${idList}]${elisionNote}`
}

/** `'independent'` -> `'INDEPENDENT'`, the display form of a `CheckKind`. Uppercased so it reads as a status tag, matching PASS/FAIL/UNCOMPUTABLE's case. */
function renderKindTag(kind: CheckKind): string {
  return kind.toUpperCase()
}

/**
 * One check's full text block: title, kind tag, verdict, and measurement or
 * diagnostic detail. Requirement 3 (kind always shown) and requirement 5
 * (`indeterminate` visually distinct) both live here.
 *
 * `indeterminate` renders as `UNCOMPUTABLE`, never `PASS` or `FAIL` — no
 * shared prefix, no shared color-coded word, so a `grep PASS` or a skim for
 * the word "pass" cannot mistake it for a green result. Its `reason` and
 * `missing` both render unconditionally (requirement 5's "shown" — an
 * `indeterminate` with a suppressed `missing` field tells the reader nothing
 * about what to go compute by hand, per `verify-types.ts`:347-349).
 */
function renderCheckBlock(id: CheckId, outcome: CheckOutcome): string {
  const spec = CHECK_SPECS.find((s) => s.id === id)
  // CHECK_SPECS is exhaustive over CheckId by construction (verify-types.ts's
  // AllChecksCovered witness), so this is unreachable for any id this
  // function is actually called with — but noUncheckedIndexedAccess-style
  // discipline (Array.prototype.find always returns T | undefined) means the
  // type system cannot know that here, and a silent `spec!.title` would be a
  // no-non-null-assertion lint error besides. Fail loudly rather than render
  // a blank title.
  if (spec === undefined) {
    throw new Error(`renderVerify: no CHECK_SPECS entry for check id "${id}"`)
  }

  const lines: string[] = []
  const kindTag = `[${renderKindTag(spec.kind)}]`

  switch (outcome.status) {
    case 'pass':
      lines.push(`  ${padLabel(kindTag, 14)}PASS      ${spec.title}`)
      lines.push(`  ${' '.repeat(14)}          ${renderMeasurement(outcome.measurement)}`)
      break
    case 'fail':
      lines.push(`  ${padLabel(kindTag, 14)}FAIL      ${spec.title}`)
      lines.push(`  ${' '.repeat(14)}          ${renderMeasurement(outcome.measurement)}`)
      lines.push(`  ${' '.repeat(14)}          diagnosis: ${outcome.diagnosis}`)
      lines.push(`  ${' '.repeat(14)}          likely cause: ${outcome.likelyCause}`)
      break
    case 'indeterminate':
      lines.push(`  ${padLabel(kindTag, 14)}UNCOMPUTABLE  ${spec.title}`)
      lines.push(`  ${' '.repeat(14)}          reason: ${outcome.reason}`)
      lines.push(`  ${' '.repeat(14)}          missing: ${outcome.missing}`)
      break
  }

  return lines.join('\n')
}

/** One line per `RunInvalidity` finding, prefixed so it cannot be mistaken for a check result. */
function renderInvalidityLine(inv: RunInvalidity): string {
  return `  INVALID RUN — ${inv.reason}: ${inv.detail}`
}

/** Aggregate counts over every `CheckId` in `CHECK_SPECS` order, shared between text and JSON so the two never drift apart. */
interface Summary {
  readonly passed: number
  readonly failed: number
  readonly uncomputable: number
  readonly independentPassed: number
}

/**
 * Walks every `CheckId` and tallies pass/fail/uncomputable plus the
 * independent-pass subcount (requirement 7's "that last number is the one
 * that matters for M0's exit decision"). `onCheck` lets each caller render
 * its own per-check row shape (text's multi-line block vs JSON's silent
 * pass-through) without duplicating the counting logic itself — the earlier
 * draft of this module counted twice, once per format function, and the two
 * copies were already one edit away from disagreeing with each other.
 */
function summarizeChecks(
  report: VerifyReport,
  onCheck: (id: CheckId, outcome: CheckOutcome | undefined) => void,
): Summary {
  let passed = 0
  let failed = 0
  let uncomputable = 0
  let independentPassed = 0
  for (const spec of CHECK_SPECS) {
    const outcome = lookupOutcome(report.checks, spec.id)
    onCheck(spec.id, outcome)
    if (outcome === undefined) {
      // See lookupOutcome's doc comment for why this branch is reachable
      // despite report.checks's type being a total map. verify-types.ts's
      // own comment on VerifyReport.checks concedes runVerify's actual
      // population of all ten keys is a runtime fact, not a static
      // guarantee. A report missing a check's outcome is exactly the "never
      // had a chance to count" case requirement 5 exists for, not an
      // absence to paper over.
      uncomputable += 1
    } else if (outcome.status === 'pass') {
      passed += 1
      if (spec.kind === 'independent') independentPassed += 1
    } else if (outcome.status === 'fail') {
      failed += 1
    } else {
      uncomputable += 1
    }
  }
  return { passed, failed, uncomputable, independentPassed }
}

/**
 * Text rendering. See this module's top-of-file comment for the
 * requirement-2 ruling: a non-empty `invalidity` suppresses the per-check
 * table entirely — the function returns right after the banner.
 */
function renderText(report: VerifyReport): string {
  const lines: string[] = []
  lines.push(`corpus verify  (reader ${report.readerVersion}, rates ${report.ratesVersion})`)
  lines.push('')

  if (report.invalidity.length > 0) {
    // Requirement 2 (suppression ruling): unmissable banner, no per-check
    // table beneath it. See the module doc comment for the full argument.
    lines.push('='.repeat(78))
    lines.push('RUN INVALID — evidence below is NOT usable for closing M0')
    lines.push('='.repeat(78))
    for (const inv of report.invalidity) {
      lines.push(renderInvalidityLine(inv))
    }
    lines.push('')
    lines.push(
      `(${fmt(report.invalidity.length)} invalidity finding(s) — per-check results suppressed; ` +
        're-run corpus verify with valid inputs before trusting any number below would have shown)',
    )
    return lines.join('\n')
  }

  lines.push('Checks')
  const summary = summarizeChecks(report, (id, outcome) => {
    if (outcome === undefined) {
      const spec = CHECK_SPECS.find((s) => s.id === id)
      const title = spec?.title ?? id
      lines.push(`  ${padLabel('[MISSING]', 14)}UNCOMPUTABLE  ${title}`)
      lines.push(`  ${' '.repeat(14)}          reason: no outcome recorded for this check id`)
      lines.push(`  ${' '.repeat(14)}          missing: entire CheckOutcome`)
      return
    }
    lines.push(renderCheckBlock(id, outcome))
  })
  lines.push('')

  // Requirement 7: one summary line. independentPassed is called out
  // separately per requirement 3's honesty argument — it is the number that
  // actually bears on M0's exit decision, not the raw pass count, since a
  // pass from a self-assert or reported check is not independent evidence.
  lines.push(
    `Summary: ${fmt(summary.passed)} passed, ${fmt(summary.failed)} failed, ${fmt(summary.uncomputable)} uncomputable` +
      ` — ${fmt(summary.independentPassed)} of ${fmt(summary.passed)} passing checks were independently confirmed`,
  )

  return lines.join('\n')
}

/**
 * JSON rendering, via `canonicalJson` (requirement 1) so two verify runs over
 * an unchanged corpus produce byte-identical output — the same reason
 * `stats.ts`'s `renderJson` does it, and the property this module's doc
 * comment calls the thing that "makes the artifact diffable as evidence."
 *
 * `checks` and `checkKinds` are the RAW PER-CHECK MAP, and unlike text, JSON
 * never suppresses it (see the requirement-2 ruling above): both are always
 * present, in full, regardless of `invalidity`. The argument for that is
 * specific to `checks` — a machine rebuilding a trend line across many verify
 * runs should not have to special-case "invalidity was non-empty" into "no
 * data was recorded that day," and `checks` is exactly the raw material such
 * a process needs.
 *
 * `summary` does NOT get that argument, and is handled oppositely:
 * `report.invalidity.length > 0` renders it as `null`, never a populated
 * object. `summary` is not raw data — it is a DERIVED convenience this module
 * computes on the machine reader's behalf, over data the run itself declared
 * void. The same "0 === 0 is a legitimate exact match" property that makes
 * six checks read `pass` against an empty corpus (see
 * `RunInvalidityReason`'s `'empty-corpus'` doc comment, verify-types.ts) makes
 * `summary.passed` alone, one JSON key away from `invalidity`, readable as "a
 * perfect score" by any consumer that greps for `summary.passed` without
 * first checking `invalidity.length`. Suppressing the derived convenience
 * costs nothing a machine actually needs — `checks` still carries every
 * verdict for a consumer willing to recompute the tally itself — and removes
 * the one field shaped to be misread standalone.
 *
 * `null`, not an omitted key: this codebase's own convention
 * (`verify-stats-input.ts`'s `lastScanRunId`/`lastScanFinishedAt`,
 * `store/types.ts:70-73`'s `CorpusStats` doc comment) is that an omitted key
 * reads back as `undefined` on parse, "a different, unintended thing" from an
 * explicit `null` — and `canonicalJson`'s whole point is a byte-stable
 * artifact, which an omitted-vs-present key would undermine by changing the
 * SHAPE of the payload between valid and invalid runs, not just a value
 * inside it.
 */
function renderJson(report: VerifyReport): string {
  const summary = summarizeChecks(report, () => {
    // Text's callback renders per-check lines; JSON emits report.checks
    // verbatim below instead, so this callback intentionally does nothing —
    // summarizeChecks is called here purely for its aggregate counts.
  })

  return canonicalJson({
    invalidity: report.invalidity,
    readerVersion: report.readerVersion,
    ratesVersion: report.ratesVersion,
    checks: report.checks,
    checkKinds: Object.fromEntries(CHECK_SPECS.map((s) => [s.id, s.kind])) as Readonly<
      Record<CheckId, CheckKind>
    >,
    // null, not the computed object, when the run is invalid — see this
    // function's doc comment for why summary alone is suppressed and checks
    // is not.
    summary: report.invalidity.length > 0 ? null : summary,
  })
}

/**
 * Renders a `VerifyReport` as text (default, for a human deciding whether M0
 * can close) or JSON (`--json`, the machine-diffable evidence artifact).
 *
 * See this module's top-of-file comment for the requirement-2 ruling on how
 * `invalidity` is handled differently between the two formats.
 */
export function renderVerify(report: VerifyReport, format: VerifyFormat): string {
  if (format === 'json') {
    return renderJson(report)
  }
  return renderText(report)
}
