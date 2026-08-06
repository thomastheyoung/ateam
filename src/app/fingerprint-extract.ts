import { asScanRunId } from '../domain/ids.ts'
import { invariant } from '../domain/errors.ts'
import type { Logger } from '../domain/logging.ts'
import type { BaselineMetric, CategoryClaims, Claim, FingerprintPayload } from '../domain/claims.ts'
import type { Prompt } from '../domain/corpus.ts'
import type { QueryApi } from '../store/types.ts'
import { EXTRACTOR_VERSION } from '../fingerprint/extractor-version.ts'
import { PREFERENCE_PATTERNS } from '../fingerprint/catalogue.ts'
import {
  countRestatement,
  isSubstantive,
  toBaselineMetric,
  toClaim,
  toMatchablePrompts,
  toSessionFacts,
} from '../fingerprint/standing-preferences.ts'

/**
 * `fingerprint extract`'s use-case logic — the tested half of the command.
 *
 * Same layering as `app/sample.ts` and `app/first-run.ts`: `src/cli/**` is
 * excluded from coverage and capped at ~100 lines, so every DECISION this
 * command makes (the refusal order, the population filter, the category
 * mapping, the sort order) lives here, not in `src/cli/fingerprint.ts`. This
 * module does no I/O of its own — no `node:fs`, no clock read (`asOf` arrives
 * as a parameter, per `FingerprintExtractOptions`'s doc comment in
 * `app/args.ts`) — it returns the payload and lets the CLI append it and print
 * a summary.
 */

export interface FingerprintExtractDeps {
  readonly query: QueryApi
  readonly logger: Logger
}

export interface FingerprintExtractRunOptions {
  readonly asOf: string
}

/**
 * Why an extraction was refused. A union rather than a bare boolean so a
 * future precondition lands as a new member with an exhaustive `switch` at
 * every consumer, mirroring `SampleRefusalReason`'s (`app/sample.ts`) doc
 * comment on the same shape.
 */
export type FingerprintRefusalReason = 'partial-store' | 'empty-corpus' | 'no-qualifying-patterns'

/**
 * A refusal to extract at all.
 *
 * Carries NO `payload` and NO `persist` — "refused but appended anyway" must
 * be unrepresentable, not merely avoided by an early `return` a later edit
 * could reorder. A fingerprint revision is append-only and permanently
 * supersedes its predecessor (`RevisionStore.append`'s doc comment,
 * `store/types.ts`), and it cannot be deleted — so a refusal here must be a
 * type nothing downstream can accidentally write from, the same posture
 * `SampleDrawRefused` takes for a label set.
 */
export interface FingerprintExtractRefused {
  readonly ok: false
  readonly reason: FingerprintRefusalReason
  /** Operator-facing, names the offending numbers and the remedy. */
  readonly detail: string
}

export interface FingerprintExtractResult {
  readonly ok: true
  readonly payload: FingerprintPayload
  readonly metrics: readonly BaselineMetric[]
  readonly claimCount: number
  /** True when fewer than 6 claims qualified — NOT a refusal, see this module's ruling below. */
  readonly belowRenderTarget: boolean
  readonly skipped: readonly { readonly slug: string; readonly reason: string }[]
  /**
   * Writes `baseline_metrics` ONLY — never the revision itself. A THUNK, not
   * an effect already performed, mirroring `SampleDrawResult.persist`'s doc
   * comment (`app/sample.ts`): the CLI decides the write order (metrics
   * before the revision — see `cli/fingerprint.ts`), and this module has no
   * business deciding that for it.
   */
  persist(): void
}

const MIN_RENDER_TARGET_CLAIMS = 6

/**
 * THE SINGLE CHOKE POINT for the category-name mapping.
 *
 * `Claim.category` is `'standing-preference'` (SINGULAR, `domain/claims.ts`'s
 * `ClaimCategory` union); `CategoryClaims.category` is `'standing-preferences'`
 * (PLURAL, the `FingerprintCategory` union). Deliberately NOT a general
 * `Record<ClaimCategory, FingerprintCategory>`: five of that record's six
 * entries would have no caller and no test that could exercise them, and two
 * members of `ClaimCategory` (`'polarity'`, `'recurring-question'`) do not
 * even correspond 1:1 to a `FingerprintCategory` member at all
 * (`'praise-correction-ratio'`, `'recurring-questions'` — different names, not
 * just different plurality). This extractor produces exactly one category
 * today, so it maps exactly that one, and a `satisfies` on the literal is what
 * makes a stray typo here a compile error rather than a silently-wrong payload
 * key.
 */
const STANDING_PREFERENCE_CATEGORY = 'standing-preference' satisfies Claim['category']
const STANDING_PREFERENCES_CATEGORY = 'standing-preferences' satisfies CategoryClaims['category']

/**
 * Deterministic claim ordering: distinct sessions DESC, then projects DESC,
 * then slug ASC. Total and stable — no two claims can tie on all three
 * (`slug` is unique per `PreferencePattern`), so this is a total order, not
 * merely a comparator that happens not to have been observed to tie.
 */
function compareClaims(a: Claim, b: Claim): number {
  if (a.span.sessions !== b.span.sessions) return b.span.sessions - a.span.sessions
  if (a.span.projects !== b.span.projects) return b.span.projects - a.span.projects
  return a.id < b.id ? -1 : 1
}

/**
 * Runs the standing-preferences extractor and returns a `FingerprintPayload`
 * ready to append, or a refusal.
 *
 * ASOF FILTERING HAPPENS BEFORE BOILERPLATE DETECTION — binding ruling.
 * `prompts` is filtered to `timestamp <= opts.asOf` FIRST, and only the
 * filtered population is handed to `toMatchablePrompts`. Boilerplate
 * detection is POPULATION-DEPENDENT (`toMatchablePrompts`'s own doc comment:
 * a line recurring in 5 prompts, cross-text): a line recurring in 5 prompts,
 * two of them after the horizon, is boilerplate over the FULL corpus and
 * organic over the TRUNCATED one. Running boilerplate detection first and
 * filtering afterward would measure recurrence against a population `asOf`
 * was never meant to include.
 *
 * The lexicographic `<=` this filter uses is valid ONLY because stored
 * timestamps are all canonical 24-char `Z`-suffixed UTC (enforced upstream by
 * `z.iso.datetime()` at the corpus schema boundary) and `parseFingerprintExtractArgs`
 * normalizes `--as-of` to the identical canonical form (`app/args.ts`'s
 * `parseAsOfFlag` doc comment) — the same precondition `toSessionFacts`
 * documents for its own min/max reduction over `Prompt.timestamp`.
 *
 * REFUSAL ORDER matters, checked in this exact sequence:
 *   1. `corpusStats().unfinishedScanRuns > 0` -> 'partial-store'. A
 *      fingerprint revision is append-only and permanently supersedes its
 *      predecessor and cannot be deleted (SQL triggers block DELETE); writing
 *      one over a truncated corpus commits the human to scoring a report that
 *      can never be un-written.
 *   2. Zero prompts after `asOf` filtering -> 'empty-corpus', so a fresh
 *      checkout says "scan first" instead of crashing on an empty population.
 *   3. Zero claims produced -> 'no-qualifying-patterns', with a detail naming
 *      the population size ("0 of N patterns qualified over M sessions").
 *
 * `lastScanRunId === null` on a NON-empty store is `FatalError('invariant-violation')`
 * — rows exist that no finished scan run produced, which this module's own
 * invariants cannot explain. On an EMPTY store it is the 'empty-corpus'
 * refusal instead (checked first, so this ordering holds). This function
 * NEVER calls `IngestApi.beginRun` — that would insert a never-finishing
 * `scan_runs` row, permanently incrementing `unfinishedScanRuns` and firing
 * the partial-store banner forever.
 *
 * FEWER THAN SIX CLAIMS IS NOT A REFUSAL. `belowRenderTarget: true` plus a
 * `logger.warn` instead — hard-failing on a thin catalogue would create
 * pressure to pad it, which corrupts the pre-registration this catalogue's
 * own doc comment protects.
 */
export function runFingerprintExtract(
  deps: FingerprintExtractDeps,
  opts: FingerprintExtractRunOptions,
): FingerprintExtractResult | FingerprintExtractRefused {
  const stats = deps.query.corpusStats()
  if (stats.unfinishedScanRuns > 0) {
    const runWord = stats.unfinishedScanRuns === 1 ? 'scan run' : 'scan runs'
    return {
      ok: false,
      reason: 'partial-store',
      detail:
        `${String(stats.unfinishedScanRuns)} ${runWord} started and never finished, so this store ` +
        `holds a truncated corpus (${String(stats.filesParsed)} of ${String(stats.filesSeen)} ` +
        'files parsed). A fingerprint extracted from it would write a revision that can never be ' +
        'deleted, over data that has not finished loading.',
    }
  }

  const allPrompts = deps.query.prompts({ human: 'only', finalPathOnly: true, depth1Only: true })
  const prompts = allPrompts.filter((p: Prompt) => p.timestamp <= opts.asOf)

  if (prompts.length === 0) {
    return {
      ok: false,
      reason: 'empty-corpus',
      detail:
        'zero human, final-path, depth-1 prompts at or before ' +
        `${opts.asOf} — run \`ateam corpus scan\` first, or widen --as-of.`,
    }
  }

  // Rows exist (`prompts.length > 0`, established above) that no finished
  // scan run produced — a bug in this module's own invariants, not a
  // reportable corpus state. See this function's doc comment for why the
  // empty-corpus check above must run first.
  invariant(
    stats.lastScanRunId !== null,
    'fingerprint extract: prompts exist but corpusStats().lastScanRunId is null — ' +
      'no finished scan run can be attributed to this data',
  )
  const scanRunId = asScanRunId(stats.lastScanRunId)

  const matchable = toMatchablePrompts(prompts)
  const sessions = toSessionFacts(matchable)
  const substantiveSessions = sessions.filter(isSubstantive).length

  const claims: Claim[] = []
  const skipped: { readonly slug: string; readonly reason: string }[] = []
  for (const pattern of PREFERENCE_PATTERNS) {
    const count = countRestatement(matchable, sessions, pattern)
    const claim = toClaim(count, pattern)
    if (claim === null) {
      skipped.push({
        slug: pattern.slug,
        reason:
          count.restatedSessions === 0
            ? 'zero restated sessions'
            : 'fewer than 3 distinct-prompt evidence refs',
      })
      continue
    }
    claims.push(claim)
  }

  if (claims.length === 0) {
    return {
      ok: false,
      reason: 'no-qualifying-patterns',
      detail:
        `0 of ${String(PREFERENCE_PATTERNS.length)} patterns qualified over ${String(sessions.length)} ` +
        `sessions (${String(substantiveSessions)} substantive).`,
    }
  }

  const sortedClaims = [...claims].sort(compareClaims)
  // Runtime check that every produced claim actually carries the SINGULAR
  // category `toClaim` is documented to assign — defense against a future
  // edit to `standing-preferences.ts` silently changing that literal, which
  // no type here would catch (both literals are valid strings for their own
  // unions).
  for (const claim of sortedClaims) {
    invariant(
      (claim.category as string) === STANDING_PREFERENCE_CATEGORY,
      `fingerprint extract: expected claim.category === '${STANDING_PREFERENCE_CATEGORY}', got '${claim.category}'`,
    )
  }

  const payload: FingerprintPayload = {
    schemaVersion: 1,
    asOf: opts.asOf,
    extractorVersion: EXTRACTOR_VERSION,
    categories: [{ category: STANDING_PREFERENCES_CATEGORY, claims: sortedClaims }],
  }

  const metrics = sortedClaims.map(toBaselineMetric)

  const belowRenderTarget = sortedClaims.length < MIN_RENDER_TARGET_CLAIMS
  if (belowRenderTarget) {
    deps.logger.warn('fingerprint extract: fewer than 6 claims qualified', {
      claimCount: sortedClaims.length,
      target: MIN_RENDER_TARGET_CLAIMS,
    })
  }

  return {
    ok: true,
    payload,
    metrics,
    claimCount: sortedClaims.length,
    belowRenderTarget,
    skipped,
    persist: () => {
      deps.query.saveBaselineMetrics(scanRunId, metrics)
    },
  }
}
