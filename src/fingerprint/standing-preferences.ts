import type { PreferencePattern } from './catalogue.ts'
import { detectBoilerplate } from './boilerplate.ts'
import { invertRanges, quarantinedRanges, type KeptSpan } from './quarantine.ts'
import type { ProjectDir, RecordUuid, SessionId } from '../domain/ids.ts'
import type { Prompt } from '../domain/corpus.ts'
import { toEvidence, type BaselineMetric, type Claim, type EvidenceRef } from '../domain/claims.ts'

/**
 * Standing-preferences extractor — pure span/session primitives (agent B's
 * three functions: `toMatchablePrompts`, `matchSpans`, `toSessionFacts`/
 * `isSubstantive`). Agent C appends counting/claim-assembly functions to this
 * SAME file; nothing here should need to change shape to make room for that —
 * these three are meant to compose as "spans in, facts out" primitives that a
 * counting layer consumes, not as a self-contained pipeline.
 */

/** A prompt reduced to what matching needs, plus the spans that are eligible to match. */
export interface MatchablePrompt {
  readonly uuid: RecordUuid
  readonly sessionId: SessionId
  readonly projectDir: ProjectDir
  readonly timestamp: string
  /** The FULL ORIGINAL text. Evidence quotes slice from this. Never a cleaned copy. */
  readonly text: string
  /** Offsets into `text` that are neither pasted boilerplate nor quarantined transcript. */
  readonly matchable: readonly KeptSpan[]
}

/**
 * (1) CORPUS-LEVEL composition: `detectBoilerplate` runs ONCE over the whole
 * population passed in, never per-session or per-prompt. `detectBoilerplate`
 * is a two-pass, cross-text algorithm — it decides a line is boilerplate by
 * counting how many DISTINCT input texts carry it (`BOILERPLATE_MIN_TEXTS`,
 * currently 5) — so calling it once per session would mean no session with
 * fewer than 5 prompts could ever contribute a "distinct text" toward its own
 * threshold, and a block genuinely pasted across many sessions would never
 * reach 5 within any single one. The threshold is a property of the whole
 * corpus, so the call must be too.
 *
 * Per prompt, exactly ONE `invertRanges(text, [...boilerplateSpans,
 * ...quarantinedRanges(text)])` call — a single union of both exclusion
 * sources, inverted once. This is a binding ruling, not a style choice:
 * `invertRanges` is the general "kept spans given excluded ranges" primitive
 * `quarantine.ts` exports specifically so a caller can union two independent
 * exclusion sources before inverting (see that module's doc comment). Calling
 * `invertRanges` twice — once per source — and then intersecting the two kept-
 * span lists would reimplement interval arithmetic this codebase has already
 * gotten wrong once (`mergeRanges`'s unnormalized-range bug, see
 * quarantine.ts): an unsorted or overlapping intermediate result would
 * silently produce spans naming text that does not exist contiguously in the
 * original. One union, one inversion, per prompt.
 *
 * EVERY input prompt appears in the output, including one whose text is
 * entirely excluded (an empty `matchable` array) — never filtered out. The
 * caller (the counting layer agent C builds) needs the full population back
 * to use as its denominator; silently dropping a fully-quarantined prompt
 * here would shrink that denominator without the caller ever being able to
 * tell the difference between "excluded" and "never existed".
 */
export function toMatchablePrompts(prompts: readonly Prompt[]): readonly MatchablePrompt[] {
  const boilerplateResults = detectBoilerplate(
    prompts.map((prompt) => ({ id: prompt.uuid, text: prompt.text })),
  )
  const boilerplateSpansByUuid = new Map(
    boilerplateResults.map((result) => [result.id, result.spans]),
  )

  return prompts.map((prompt) => {
    // `?? []` is defensive, not reachable: `detectBoilerplate`'s own contract
    // is that its result array contains EVERY input id, including ones with
    // an empty span list (see that function's doc comment) — and
    // `boilerplateSpansByUuid` is built from exactly the same `prompts` array
    // this `.map` iterates, so `.get(prompt.uuid)` can never miss. Kept as
    // defense-in-depth against that contract changing rather than trusted
    // silently, the same `noUncheckedIndexedAccess`-shaped unreachable guard
    // this codebase documents elsewhere (see vitest.config.ts's
    // verify-render.ts/spotcheck.ts entries) rather than a branch a test can
    // meaningfully drive.
    const boilerplateSpans = boilerplateSpansByUuid.get(prompt.uuid) ?? []
    const excluded = [...boilerplateSpans, ...quarantinedRanges(prompt.text)]
    return {
      uuid: prompt.uuid,
      sessionId: prompt.sessionId,
      projectDir: prompt.projectDir,
      timestamp: prompt.timestamp,
      text: prompt.text,
      matchable: invertRanges(prompt.text, excluded),
    }
  })
}

/**
 * Length-preserving case fold, verified rather than assumed. `String.prototype.toLowerCase`
 * is NOT guaranteed length-preserving for every input — `'İ'.toLowerCase()`
 * (Turkish dotted capital I, U+0130) has length 2 (`i` + combining dot above,
 * U+0069 U+0307), not 1. When the fold changes length, an offset measured in
 * the FOLDED string is no longer a valid offset into the ORIGINAL string:
 * slicing the original at a folded-string offset can land inside a multi-
 * code-unit character or shift every subsequent offset, producing a quote
 * that does not appear verbatim in `prompt.text`. `report --verify-refs`
 * re-checks every emitted quote with an EXACT `prompt.text.includes(quote)` —
 * no normalization — so that one-character drift is a fabricated-evidence bug,
 * not a cosmetic one.
 *
 * The safe fallback: if folding changes length, this returns the ORIGINAL
 * (unfolded) string paired with `false`, so the caller can skip case-
 * insensitive matching for that one span rather than risk a misaligned
 * offset. This trades a rare false negative (missing a match that only exists
 * case-insensitively inside an `İ`-bearing span) for the false-negative-only
 * safety contract this codebase already applies in `quarantine.ts` and
 * `boilerplate.ts` — undercounting is conservative, a wrong offset is not.
 */
function safeLowerCase(value: string): {
  readonly folded: string
  readonly lengthPreserved: boolean
} {
  const folded = value.toLowerCase()
  return folded.length === value.length
    ? { folded, lengthPreserved: true }
    : { folded: value, lengthPreserved: false }
}

/** Half-open `[start, end)` span with insertion order, used while accumulating raw phrase hits before merge/sort. */
interface RawHit {
  readonly start: number
  readonly end: number
}

/**
 * Every case-insensitive occurrence of `needle` inside `haystack` — both
 * ALREADY folded copies, so this is a plain substring search once the caller
 * has verified the fold is safe. Overlapping occurrences of the needle within
 * one span are all reported (e.g. needle `"aa"` in `"aaa"` yields hits at 0
 * and 1) — later dedup/merge collapses anything that matters, so this stays a
 * complete, unopinionated scan.
 */
function findAllOccurrences(haystack: string, needle: string): RawHit[] {
  if (needle.length === 0) return []
  const hits: RawHit[] = []
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) break
    hits.push({ start: at, end: at + needle.length })
    from = at + 1
  }
  return hits
}

/** Sorts ascending by start, then merges overlapping/adjacent spans into one — makes phrase order and duplicate coverage unobservable in the output. */
function mergeSortedSpans(spans: readonly RawHit[]): KeptSpan[] {
  if (spans.length === 0) return []
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: KeptSpan[] = []
  for (const span of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span.start <= last.end) {
      if (span.end > last.end) merged[merged.length - 1] = { start: last.start, end: span.end }
    } else {
      merged.push({ start: span.start, end: span.end })
    }
  }
  return merged
}

/**
 * (2) Per prompt, per pattern: every span of `prompt.text` matching one of
 * `pattern.phrases`, case-insensitively, restricted to `prompt.matchable`.
 *
 * EACH matchable span is searched INDEPENDENTLY — never concatenated first.
 * Concatenating `prompt.matchable`'s slices into one string before searching
 * would let a phrase match across a boundary between two non-adjacent
 * matchable spans (an excluded region sits between them in the real text),
 * fabricating a match for text that never appeared contiguously in the
 * original prompt. This is the exact failure mode this codebase's own
 * `mergeRanges` bug produced once already (see quarantine.ts's doc comment on
 * `mergeRanges`) — interval arithmetic manufacturing a claim about absent
 * text — so it is treated as a binding constraint here, not a style
 * preference.
 *
 * Returns SPANS, never a boolean. A boolean return would force a second,
 * independent search at evidence-collection time to recover the actual
 * offsets, and nothing would keep that second search in sync with this one —
 * two implementations of "does this phrase match" can silently diverge (one
 * fixed, one edited later) in a way a single spans-returning function
 * structurally cannot.
 *
 * All matching spans across ALL phrases are returned together: sorted
 * ascending by start, and merged where overlapping, so that changing the
 * ORDER of `pattern.phrases` cannot change the returned span set — a phrase
 * list is conceptually a set, and iteration order is not meant to be
 * observable in the output.
 */
export function matchSpans(
  prompt: MatchablePrompt,
  pattern: PreferencePattern,
): readonly KeptSpan[] {
  const hits: RawHit[] = []

  for (const span of prompt.matchable) {
    const original = prompt.text.slice(span.start, span.end)
    const { folded, lengthPreserved } = safeLowerCase(original)
    if (!lengthPreserved) continue

    for (const phrase of pattern.phrases) {
      const { folded: foldedPhrase, lengthPreserved: phraseLengthPreserved } = safeLowerCase(phrase)
      if (!phraseLengthPreserved) continue

      for (const hit of findAllOccurrences(folded, foldedPhrase)) {
        hits.push({ start: span.start + hit.start, end: span.start + hit.end })
      }
    }
  }

  return mergeSortedSpans(hits)
}

/** Session-grain facts derived from a set of matchable prompts. */
export interface SessionFacts {
  readonly sessionId: SessionId
  readonly projectDir: ProjectDir
  /** Human depth-1 final-path prompts in this session — a PROMPT COUNT, not a count of prompts with surviving matchable text. See `isSubstantive`. */
  readonly promptCount: number
  readonly firstTimestamp: string
  readonly lastTimestamp: string
}

interface SessionAccumulator {
  sessionId: SessionId
  projectDir: ProjectDir
  promptCount: number
  firstTimestamp: string
  lastTimestamp: string
}

/**
 * (3) Session-grain facts: one `SessionFacts` per distinct `sessionId`
 * present in `prompts`.
 *
 * `prompts()` (the corpus reader) yields rows ordered by `(session_id,
 * uuid)`, NOT by timestamp — uuids are not time-sortable. So `firstTimestamp`/
 * `lastTimestamp` are computed as a min/max REDUCTION over every prompt in
 * the session, never by "first prompt seen" / "last prompt seen" in
 * iteration order. A first-seen/last-seen implementation would be correct
 * only by accident of input order, and would silently break the moment a
 * caller passes prompts in uuid order instead of timestamp order — which is
 * precisely the order the store actually returns them in.
 *
 * Lexicographic min/max over `timestamp` strings is valid ONLY because
 * `Prompt.timestamp` is a CANONICAL fixed-width UTC string — verified
 * upstream (corpus schema, `z.iso.datetime()`) to be exactly 24 characters,
 * `Z`-suffixed, zero-padded. Fixed-width zero-padded ISO-8601 UTC timestamps
 * sort identically whether compared as strings or as instants, so
 * lexicographic `<`/`>` is exact, not an approximation. This precondition is
 * enforced OUTSIDE the pure zone (corpus/schema.ts's Zod validation), and is
 * documented here specifically so nobody "fixes" this into `Date.parse`
 * comparisons inside `src/fingerprint/**` — `Date.parse` would be both slower
 * and a needless dependency on `Date`'s parsing quirks for a comparison that
 * plain string comparison already gets exactly right, and reaching for a
 * clock/Date API here is the kind of change that looks like a harmless
 * refactor but silently reintroduces the non-determinism this pure zone
 * exists to keep out.
 *
 * `promptCount` counts EVERY prompt in the session — including ones whose
 * `matchable` array is empty because their entire text was boilerplate or
 * quarantined. See `isSubstantive`'s doc comment for why this is a binding
 * ruling, not an oversight: substantiveness is a property of how much the
 * user engaged (prompt count), not of how much of their text survived
 * exclusion, and those are deliberately different axes.
 */
export function toSessionFacts(prompts: readonly MatchablePrompt[]): readonly SessionFacts[] {
  const bySession = new Map<SessionId, SessionAccumulator>()

  for (const prompt of prompts) {
    const existing = bySession.get(prompt.sessionId)
    if (existing === undefined) {
      bySession.set(prompt.sessionId, {
        sessionId: prompt.sessionId,
        projectDir: prompt.projectDir,
        promptCount: 1,
        firstTimestamp: prompt.timestamp,
        lastTimestamp: prompt.timestamp,
      })
      continue
    }
    existing.promptCount += 1
    if (prompt.timestamp < existing.firstTimestamp) existing.firstTimestamp = prompt.timestamp
    if (prompt.timestamp > existing.lastTimestamp) existing.lastTimestamp = prompt.timestamp
  }

  return Array.from(bySession.values())
}

/**
 * Minimum prompt count for a session to count as "substantive" — i.e. enough
 * user engagement for a restated preference in it to be meaningful signal
 * rather than a one-off aside in a session that barely happened. Set at 3:
 * low enough that a short but genuine working session still counts, high
 * enough to exclude a 1-2 prompt session that is more likely a false start,
 * a typo'd session, or a single question with no real back-and-forth.
 *
 * This is not re-derived or re-tuned from any measured corpus population the
 * way `BOILERPLATE_MIN_TEXTS`/`BOILERPLATE_MIN_LINE_LENGTH` were — it is a
 * named, exported constant specifically so a future re-tuning has exactly one
 * place to change, with its rationale stated here rather than inlined into a
 * comparison.
 */
export const SUBSTANTIVE_MIN_PROMPTS = 3

/**
 * Whether a session clears `SUBSTANTIVE_MIN_PROMPTS`.
 *
 * BINDING RULING: substantiveness is a property of `promptCount` — how many
 * human depth-1 final-path prompts the user actually sent — NEVER of how much
 * text in those prompts survived boilerplate/quarantine exclusion.
 * `toSessionFacts`' `promptCount` already counts every prompt including ones
 * reduced to an empty `matchable` array, and this function does no further
 * filtering on top of that. A session with 3 prompts whose text is entirely
 * pasted boilerplate or quarantined transcript IS substantive by this
 * definition. The alternative — counting only prompts with surviving
 * matchable text — would make substantiveness depend on
 * `BOILERPLATE_MIN_TEXTS`/`BOILERPLATE_MIN_LINE_LENGTH`, two constants tuned
 * for an unrelated purpose (paste detection): retuning either one would then
 * silently move a published substantiveness count with no change to the
 * text this module's contract actually cares about (how many times the user
 * engaged).
 */
export function isSubstantive(facts: SessionFacts): boolean {
  return facts.promptCount >= SUBSTANTIVE_MIN_PROMPTS
}

/*
 * =====================================================================
 * Agent C: counting and claim-assembly layer.
 *
 * Everything below consumes B's primitives above (`MatchablePrompt`,
 * `SessionFacts`, `toSessionFacts`, `matchSpans`, `isSubstantive`,
 * `SUBSTANTIVE_MIN_PROMPTS`) without modifying them.
 * =====================================================================
 */

/** A single phrase-match occurrence, kept alongside the prompt it was found in — the unit `countRestatement` accumulates before reducing to session-grain counts. */
interface PromptMatch {
  readonly prompt: MatchablePrompt
  readonly spans: readonly KeptSpan[]
}

/** The per-pattern counting result: everything a `Claim`'s `quantity`/`span`/`counterCount`/`evidence` are built from, computed once so `toClaim` never re-derives a number `countRestatement` already produced. */
export interface RestatementCount {
  readonly slug: string
  /** Sessions with >=1 match. */
  readonly restatedSessions: number
  /** ALL sessions in the population — the denominator, restated or not, substantive or not. */
  readonly totalSessions: number
  /** SUBSTANTIVE sessions with ZERO matches — see the binding ruling on this field below. */
  readonly substantiveCounterSessions: number
  /** Distinct `projectDir`s among RESTATED sessions only. */
  readonly projects: number
  /** Calendar day span, inclusive, over RESTATED sessions only. */
  readonly daySpan: number
  readonly refs: readonly EvidenceRef[]
}

/**
 * Calendar-day difference between two canonical UTC timestamps, using their
 * `YYYY-MM-DD` date portion (first 10 chars) rather than a `Date` parse of
 * the full string. `Date.UTC` is given the parsed Y/M/D integers directly —
 * never `new Date(timestamp)` — so this is immune to whatever local
 * timezone the process happens to run in; the pure zone's own convention
 * (see `toSessionFacts`'s doc comment on lexicographic timestamp comparison)
 * is to avoid `Date` parsing of the string form entirely, and this is the
 * one place in this file that legitimately needs day arithmetic rather than
 * lexicographic ordering, so it opts into `Date.UTC` deliberately and only
 * for that.
 */
function utcDateOnly(timestamp: string): number {
  const datePart = timestamp.slice(0, 10)
  const year = Number(datePart.slice(0, 4))
  const month = Number(datePart.slice(5, 7))
  const day = Number(datePart.slice(8, 10))
  return Date.UTC(year, month - 1, day)
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Inclusive calendar span in days: `(last - first) + 1`. BINDING RULING:
 * this is deliberately NOT a count of distinct active days. A restatement on
 * day 1 and day 10 with nothing between is a 10-day span, not a 2-day one —
 * see this file's task brief for the "control group needs how long
 * behaviour PERSISTED" rationale. The `+1` keeps a single-day span equal to
 * 1, never 0: `validateClaim` accepts `days === 0`, so a same-day
 * restatement computed as a bare difference would pass validation while
 * reading as "no span at all," which is the wrong claim to make about a
 * preference that WAS restated, just within one calendar day.
 */
function inclusiveCalendarDaySpan(firstTimestamp: string, lastTimestamp: string): number {
  const first = utcDateOnly(firstTimestamp)
  const last = utcDateOnly(lastTimestamp)
  return Math.round((last - first) / MS_PER_DAY) + 1
}

/**
 * The evidence quote: a CONTEXT WINDOW around the match, never the bare
 * matched phrase. Built as the enclosing line (bounded by `\n` on either
 * side), clipped to the enclosing matchable span's boundary, then capped at
 * ~200 chars centred on the match.
 *
 * TWO INVIOLABLE CONSTRAINTS, both preserved by construction here rather
 * than checked after the fact:
 *
 *   (i) The result is always a contiguous `text.slice(a, b)` — every
 *       narrowing step below (line bounds, span clip, cap) only ever moves
 *       `a` up or `b` down from the previous step's values, never
 *       re-slices, concatenates, or trims the string afterward. Trimming
 *       after slicing (e.g. `.trim()`) would silently move the effective
 *       start/end without moving the offsets, breaking `report
 *       --verify-refs`'s exact `prompt.text.includes(ref.quote)` re-check
 *       the moment the matched line has leading/trailing whitespace.
 *   (ii) The result never extends beyond `span`'s `[start, end)` — the
 *        matchable-span clip is applied unconditionally, before the cap —
 *        so a match adjacent to a quarantined/boilerplate boundary can
 *        never quote text on the excluded side of it.
 */
const QUOTE_MAX_CHARS = 200

function buildQuote(text: string, match: KeptSpan, span: KeptSpan): string {
  // Enclosing line: scan outward from the match to the nearest `\n` (or the
  // string's own start/end), independent of the matchable span.
  const lineStart = text.lastIndexOf('\n', match.start - 1) + 1 // -1 -> 0 when absent
  const nextNewline = text.indexOf('\n', match.end)
  const lineEnd = nextNewline === -1 ? text.length : nextNewline

  // Clip to the enclosing matchable span's boundary — constraint (ii).
  const clippedStart = Math.max(lineStart, span.start)
  const clippedEnd = Math.min(lineEnd, span.end)

  // Cap at ~200 chars, centred on the match, without exceeding the
  // already-clipped bounds.
  const matchCenter = Math.floor((match.start + match.end) / 2)
  const half = Math.floor(QUOTE_MAX_CHARS / 2)
  let windowStart = Math.max(clippedStart, matchCenter - half)
  let windowEnd = Math.min(clippedEnd, matchCenter + half)
  // If clamping one side left slack (near a boundary), give it to the other
  // side, without ever crossing the clipped bounds — keeps the cap close to
  // 200 chars even when the match sits near the start or end of the span.
  const deficit = QUOTE_MAX_CHARS - (windowEnd - windowStart)
  if (deficit > 0) {
    windowStart = Math.max(clippedStart, windowStart - deficit)
    windowEnd = Math.min(clippedEnd, windowEnd + deficit)
  }

  return text.slice(windowStart, windowEnd)
}

/**
 * Builds an `EvidenceRef` for one matched span inside one prompt. The quote
 * is a context window (`buildQuote`), not the bare matched phrase — see
 * that function's doc comment.
 */
function toEvidenceRef(
  prompt: MatchablePrompt,
  match: KeptSpan,
  enclosingSpan: KeptSpan,
): EvidenceRef {
  return {
    sessionId: prompt.sessionId,
    promptUuid: prompt.uuid,
    quote: buildQuote(prompt.text, match, enclosingSpan),
    timestamp: prompt.timestamp,
    projectDir: prompt.projectDir,
  }
}

/** The matchable span that CONTAINS a given match — `matchSpans` only ever returns spans that are subsets of some input matchable span (it searches each independently, see that function's doc comment), so this always finds exactly one. */
function enclosingMatchableSpan(prompt: MatchablePrompt, match: KeptSpan): KeptSpan {
  const found = prompt.matchable.find((span) => span.start <= match.start && match.end <= span.end)
  // Unreachable by `matchSpans`'s own construction: it only ever emits spans
  // measured within one of `prompt.matchable`'s entries (each matchable span
  // is searched independently and hits are offset by that span's own
  // `start`), so `found` cannot be `undefined` for a match this function
  // actually produced. Kept as defense-in-depth rather than a
  // non-null-assertion, the same `noUncheckedIndexedAccess`-shaped
  // unreachable guard this file's other functions document.
  return found ?? { start: match.start, end: match.end }
}

/**
 * Deterministic ordering for evidence-ref candidates: ascending timestamp,
 * then ascending `promptUuid` as the tiebreak for equal timestamps.
 */
function compareByTimestampThenUuid(
  a: { readonly timestamp: string; readonly promptUuid: RecordUuid },
  b: { readonly timestamp: string; readonly promptUuid: RecordUuid },
): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1
  if (a.promptUuid === b.promptUuid) return 0
  return a.promptUuid < b.promptUuid ? -1 : 1
}

const MAX_EVIDENCE_REFS = 5

/**
 * The `projectDir` with the most DISTINCT restated sessions among
 * `candidates` — i.e. the project the user was doing this kind of work in
 * most, not merely the project with the most candidate refs (a session with
 * many matching prompts should not out-rank a project genuinely worked in
 * across more sessions). Tiebreak: earliest ref's position in `sorted`
 * (`sorted` is timestamp/uuid-ordered, so "first `projectDir` encountered
 * while walking `sorted`, among those tied for the max" is exactly that
 * tiebreak).
 */
function dominantProject(sorted: readonly EvidenceRef[]): ProjectDir | undefined {
  const sessionsByProject = new Map<ProjectDir, Set<SessionId>>()
  for (const ref of sorted) {
    const sessions = sessionsByProject.get(ref.projectDir)
    if (sessions === undefined) {
      sessionsByProject.set(ref.projectDir, new Set([ref.sessionId]))
    } else {
      sessions.add(ref.sessionId)
    }
  }

  let best: ProjectDir | undefined
  let bestCount = 0
  // Iterating `sessionsByProject` directly (rather than re-walking `sorted`
  // and re-looking-up each `ref.projectDir`, which would need a `?? 0`
  // fallback for a lookup that can never miss — the same
  // `noUncheckedIndexedAccess`-shaped unreachable guard this file's other
  // functions avoid manufacturing) still gives a deterministic tiebreak:
  // `sessionsByProject`'s key order is JavaScript Map's guaranteed
  // insertion order, and insertion happens in the SAME single pass over
  // `sorted` above, so "first key inserted, among those tied for the max
  // count" is exactly "first encountered while walking `sorted`" — the
  // documented tiebreak — without a second, redundant lookup pass.
  for (const [projectDir, sessions] of sessionsByProject) {
    if (sessions.size > bestCount) {
      bestCount = sessions.size
      best = projectDir
    }
  }
  return best
}

/**
 * Selects up to `MAX_EVIDENCE_REFS` evidence refs from every candidate
 * ref found in restated sessions.
 *
 * THREE PASSES, in order, each skipping prompt uuids the previous pass
 * already used:
 *
 *   1. DOMINANT-PROJECT SHOWCASE (slot 0 only): the first ref, in timestamp
 *      order, whose `projectDir` is `dominantProject` — the project with the
 *      most distinct restated sessions. This is a SAMPLING CORRECTION, not a
 *      match-quality heuristic: refs from the modal project are drawn from
 *      the largest, most representative sample of the user actually doing
 *      this kind of work, so leading with one is more likely to show a
 *      genuine restatement than leading with whichever ref happens to be
 *      chronologically earliest across the whole population (which, on a
 *      corpus that is 75% one project, is disproportionately likely to be an
 *      early, thin, easily-coincidental match from a RARE project — see the
 *      worktree/"passwd manager" case this pass exists to fix). It uses only
 *      `projectDir`/`sessionId`, fields `countRestatement` already computes
 *      from the pre-registered catalogue match — no new matcher, no new
 *      vocabulary, no hand-tuning against quote content.
 *   2. PROJECT-FIRST (fills remaining slots up to the cap): the earliest
 *      remaining ref from each DISTINCT project not yet represented, still
 *      ordered by each project's own earliest ref — same "sort key, not a
 *      constraint" ruling as before, now operating on the pool minus
 *      whatever pass 1 already selected. This is what keeps "restated across
 *      N projects" supported: slots 1..4 still draw one per distinct
 *      project.
 *   3. EARLIEST-OVERALL FALLBACK: fills any slots still open (including the
 *      single-project case, where pass 2 has nothing left to contribute)
 *      from the remaining pool, ordered by timestamp.
 *
 * BINDING RULING carried over unchanged from the project-first design: it is
 * a SORT KEY, not a constraint. A pattern restated in exactly one project
 * still produces up to 5 refs — pass 1 takes that project's earliest ref,
 * pass 2 has nothing left to contribute (no OTHER project exists), and pass
 * 3 fills the rest from that same project's next-earliest candidates.
 *
 * THE COUNT DOES NOT MOVE. This function only reorders which
 * already-matched refs are shown and in what order — it cannot add, remove,
 * or reject a match, so `RestatementCount.restatedSessions` /
 * `.totalSessions` / `.projects` / `.daySpan` (and everything `toClaim`
 * derives from them) are entirely unaffected by which pass a given ref is
 * selected in. That is what keeps this a display-ordering fix rather than an
 * unregistered widening of the extractor's matching behaviour.
 *
 * Deterministic throughout: every pass walks the same
 * `compareByTimestampThenUuid`-sorted order, and `dominantProject`'s own
 * tiebreak (first-encountered-in-that-order) is like-for-like with it.
 */
function selectEvidenceRefs(candidates: readonly EvidenceRef[]): readonly EvidenceRef[] {
  const sorted = [...candidates].sort(compareByTimestampThenUuid)

  const selected: EvidenceRef[] = []
  const usedPromptUuids = new Set<RecordUuid>()

  // Pass 1: dominant-project showcase, slot 0 only. `dominant` is either
  // `undefined` (only when `sorted` — and therefore `candidates` — is empty)
  // or a `projectDir` that `dominantProject` observed while iterating
  // `sorted` itself, so `sorted.find` below can only fail to find a match
  // when `dominant` is already `undefined`. The two conditions collapse into
  // one guard rather than two nested ones for exactly that reason: a
  // `showcase === undefined` case reachable ONLY when `dominant ===
  // undefined` would be the same `noUncheckedIndexedAccess`-shaped
  // unreachable branch this file's other functions document, not genuine
  // defensive coverage — see `enclosingMatchableSpan`'s `found ?? {...}`
  // fallback above for the precedent.
  const dominant = dominantProject(sorted)
  const showcase =
    dominant === undefined ? undefined : sorted.find((ref) => ref.projectDir === dominant)
  if (showcase !== undefined) {
    selected.push(showcase)
    usedPromptUuids.add(showcase.promptUuid)
  }

  // Pass 2: project-first over the remaining pool.
  const remaining = sorted.filter((ref) => !usedPromptUuids.has(ref.promptUuid))
  const earliestByProject = new Map<ProjectDir, EvidenceRef>()
  for (const ref of remaining) {
    if (!earliestByProject.has(ref.projectDir)) earliestByProject.set(ref.projectDir, ref)
  }
  // Order distinct projects by THEIR earliest ref's position in `remaining`.
  const projectFirstPicks = remaining.filter((ref) => earliestByProject.get(ref.projectDir) === ref)
  for (const ref of projectFirstPicks) {
    if (selected.length >= MAX_EVIDENCE_REFS) break
    selected.push(ref)
    usedPromptUuids.add(ref.promptUuid)
  }

  // Pass 3: earliest-overall fallback.
  for (const ref of sorted) {
    if (selected.length >= MAX_EVIDENCE_REFS) break
    if (usedPromptUuids.has(ref.promptUuid)) continue
    selected.push(ref)
    usedPromptUuids.add(ref.promptUuid)
  }

  return selected
}

/**
 * Counts one pattern's restatement over a population of prompts/sessions.
 *
 * `prompts` and `sessions` MUST describe the same population — `sessions`
 * is expected to be (or be derived from the same source as)
 * `toSessionFacts(prompts)`, passed separately so a caller that already
 * computed session facts once (e.g. to share across multiple patterns)
 * does not pay for a second reduction per pattern.
 */
export function countRestatement(
  prompts: readonly MatchablePrompt[],
  sessions: readonly SessionFacts[],
  pattern: PreferencePattern,
): RestatementCount {
  const matchesByPrompt = new Map<string, PromptMatch>()
  for (const prompt of prompts) {
    const spans = matchSpans(prompt, pattern)
    if (spans.length > 0) matchesByPrompt.set(prompt.uuid, { prompt, spans })
  }

  const sessionsWithMatch = new Set<SessionId>()
  for (const { prompt } of matchesByPrompt.values()) {
    sessionsWithMatch.add(prompt.sessionId)
  }

  const restatedSessionFacts = sessions.filter((facts) => sessionsWithMatch.has(facts.sessionId))

  // BINDING RULING (tautology guard): counterCount is computed as "count of
  // sessions that are substantive AND have zero matches" — a direct filter
  // over `sessions`/`sessionsWithMatch` — and NEVER as
  // `substantiveTotal - restatedSessions`. Those two are equal only when (a)
  // every session in the population is substantive and (b) every restated
  // session is itself substantive; neither holds in general (a
  // non-substantive session can restate the phrase in its 1-2 prompts, and
  // the population includes non-substantive sessions that never restate
  // anything), so subtraction would silently produce a DIFFERENT, wrong
  // number the moment either assumption breaks. See this file's task brief
  // for the measured corpus example (201 total / 123 substantive) and the
  // mandatory killing test in the test file.
  const substantiveCounterSessions = sessions.filter(
    (facts) => isSubstantive(facts) && !sessionsWithMatch.has(facts.sessionId),
  ).length

  const distinctProjects = new Set(restatedSessionFacts.map((facts) => facts.projectDir))

  let daySpan = 0
  if (restatedSessionFacts.length > 0) {
    const firstTimestamps = restatedSessionFacts.map((facts) => facts.firstTimestamp)
    const lastTimestamps = restatedSessionFacts.map((facts) => facts.lastTimestamp)
    // Lexicographic min/max is exact here for the same reason
    // `toSessionFacts` documents: canonical fixed-width UTC timestamps sort
    // identically as strings or as instants.
    const earliest = firstTimestamps.reduce((min, ts) => (ts < min ? ts : min))
    const latest = lastTimestamps.reduce((max, ts) => (ts > max ? ts : max))
    daySpan = inclusiveCalendarDaySpan(earliest, latest)
  }

  const candidateRefs: EvidenceRef[] = []
  for (const { prompt, spans } of matchesByPrompt.values()) {
    for (const match of spans) {
      candidateRefs.push(toEvidenceRef(prompt, match, enclosingMatchableSpan(prompt, match)))
    }
  }

  return {
    slug: pattern.slug,
    restatedSessions: sessionsWithMatch.size,
    totalSessions: sessions.length,
    substantiveCounterSessions,
    projects: distinctProjects.size,
    daySpan,
    refs: selectEvidenceRefs(candidateRefs),
  }
}

/**
 * Builds a `Claim` from a `RestatementCount`, or `null` when the pattern
 * does not qualify: fewer than 3 refs backed by DISTINCT prompts (delegated
 * to `toEvidence`, which enforces distinctness — its `null` is propagated,
 * never overridden), or zero restated sessions. Never throws.
 */
export function toClaim(count: RestatementCount, pattern: PreferencePattern): Claim | null {
  if (count.restatedSessions === 0) return null

  const evidence = toEvidence(count.refs)
  if (evidence === null) return null

  // Pluralized per unit rather than with a blanket "s". A claim reading "1
  // projects" or "spanning 1 days" is the kind of machine-generated seam that
  // invites a cold reader to discount the whole sheet before weighing its
  // content, and `ci-green-merge` genuinely spans exactly one project.
  const plural = (n: number, unit: string): string => `${String(n)} ${unit}${n === 1 ? '' : 's'}`
  const statement = `Restated ${pattern.restatementLabel} in ${String(count.restatedSessions)} of ${plural(count.totalSessions, 'session')}, spanning ${plural(count.daySpan, 'day')} across ${plural(count.projects, 'project')}.`

  return {
    id: pattern.slug,
    category: 'standing-preference',
    statement,
    quantity: {
      count: count.restatedSessions,
      denominator: count.totalSessions,
      unit: 'sessions',
    },
    span: {
      sessions: count.restatedSessions,
      days: count.daySpan,
      projects: count.projects,
    },
    evidence,
    counterCount: count.substantiveCounterSessions,
    falsifiedBy: pattern.falsifiedBy,
  }
}

/**
 * THE SINGLE DERIVATION POINT for `BaselineMetric`. Every field reads
 * directly from `claim` — never independently recomputed from a
 * `RestatementCount` or anywhere else — so `Claim.span` and the
 * `BaselineMetric` it produces cannot diverge BY CONSTRUCTION. An
 * independent second derivation (e.g. reaching back into a
 * `RestatementCount` for `daySpan` instead of reading `claim.span.days`)
 * would make "they match" a tautological check rather than a real one — see
 * this file's task brief and the mandatory property test in the test file.
 */
export function toBaselineMetric(claim: Claim): BaselineMetric {
  return {
    preferenceSlug: claim.id,
    restatementCount: claim.quantity.count,
    sessionCount: claim.span.sessions,
    daySpan: claim.span.days,
    projectCount: claim.span.projects,
    evidence: claim.evidence,
  }
}
