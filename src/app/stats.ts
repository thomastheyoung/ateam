import type { AnomalyKind } from '../domain/index.ts'
import { canonicalJson } from '../domain/canonical.ts'
import { RATES_VERSION } from '../domain/tokens.ts'
import type { CorpusStats } from '../store/types.ts'

/**
 * Renders `CorpusStats` for `corpus stats`.
 *
 * PURE by design: no `Store`, no database handle, no filesystem access. That
 * is what makes success criterion 1's numbers — "files seen" vs "files
 * parsed" agreeing with an independent `find` count — unit-testable against
 * hand-built literals instead of a live corpus. See
 * docs/specs/m0-corpus-seed-fingerprint.md:410-450.
 */

export type StatsFormat = 'text' | 'json'

/**
 * Context this module cannot derive from `CorpusStats` alone.
 *
 * `readerVersion` is not on `CorpusStats` (it is a property of the binary
 * that ran the scan, not of the corpus), and `walkAnomalyCounts` is not in
 * the store at all — see the `cim.10` comment on `mergeAnomalyCounts` below
 * for why. Both are optional-shaped at the call site's discretion: a
 * standalone `corpus stats` invocation (no scan in the same process) has a
 * `readerVersion` from the binary but genuinely no walk summary to merge.
 */
export interface StatsMeta {
  readonly readerVersion: string
  readonly walkAnomalyCounts?: Readonly<Partial<Record<AnomalyKind, number>>>
}

/**
 * Every `AnomalyKind`, spelled out as a tuple rather than derived.
 *
 * The store was just fixed (commit 0d29965) to return a dense
 * `Record<AnomalyKind, number>`, but this function is criterion 1's
 * instrument — the thing a human diffs against a `find` count — and must
 * never print `undefined` or `NaN` into that comparison, regardless of what
 * upstream guarantees today or stops guaranteeing after a refactor six months
 * from now. Densifying here, defensively, is the second line of defense the
 * spec's "collapsing the two invites someone to 'fix' a false mismatch"
 * warning is about: a renderer that trusts its input silently is exactly the
 * kind of thing that lets a real mismatch get "fixed" by loosening a check.
 *
 * `satisfies readonly AnomalyKind[]` checks only ONE direction: every element
 * of this tuple IS a valid `AnomalyKind` — it catches a typo or a stale entry
 * left behind after a kind is renamed. It does NOT check the direction that
 * matters for exhaustiveness — that every `AnomalyKind` APPEARS in the tuple
 * — because a `satisfies` clause constrains the literal being checked, not
 * the union it is checked against; nothing about "this array's elements are
 * drawn from the union" implies "the union's members are all drawn into this
 * array". A tenth `AnomalyKind` added to the union would silently leave this
 * tuple at nine members and `tsc` would not object.
 *
 * The witness below (`AllAnomalyKindsCovered`) is what closes that gap. It
 * runs the `extends` check in the direction that matters: does `AnomalyKind`
 * (the full union) extend `(typeof ALL_ANOMALY_KINDS)[number]` (the union of
 * whatever this tuple happens to contain)? That is only `true` when every
 * union member is present in the tuple; a missing member makes the whole
 * conditional resolve to the `false` branch, which is deliberately typed as
 * an object with an unsatisfiable field so that assigning it below fails
 * `tsc` rather than silently type-checking as `never` some other way.
 *
 * This is the same defect class Wave 1 fixed in the store under
 * `ateam-cim.12`: an `as` cast (there, `{} as Record<...>`; the same
 * shape appears in `densifyAnomalyCounts` below, where it is safe BECAUSE
 * this witness independently guarantees the tuple's completeness) promising
 * a density the surrounding code does not actually enforce on its own.
 * `densifyAnomalyCounts`'s cast is only trustworthy because this witness
 * exists a few lines above it — remove the witness and the cast reverts to
 * exactly that defect.
 */
const ALL_ANOMALY_KINDS = [
  'corrupt-line',
  'unknown-record-type',
  'schema-mismatch',
  'missing-leaf',
  'orphan-record',
  'cycle',
  'duplicate-uuid',
  'unexpected-depth',
  'multiple-session-ids',
  'cross-file-uuid',
] as const satisfies readonly AnomalyKind[]

type AllAnomalyKindsCovered = AnomalyKind extends (typeof ALL_ANOMALY_KINDS)[number]
  ? true
  : { readonly ADD_THE_MISSING_KIND_TO_ALL_ANOMALY_KINDS: never }

// Assigning `true` to a binding typed `AllAnomalyKindsCovered` is the actual
// check: it only compiles when the conditional above resolved to `true`,
// i.e. when every `AnomalyKind` is present in `ALL_ANOMALY_KINDS`. A missing
// kind makes the type the unsatisfiable object above, and `true` is not
// assignable to it — TS2322 at THIS line, naming this file, is what a tenth
// kind now produces. `void` discards the value without keeping an unused
// binding around for `noUnusedLocals` to flag.
void (true satisfies AllAnomalyKindsCovered)

/**
 * Kinds `walkCorpus` produces itself — see `mergeAnomalyCounts`'s doc
 * comment. A short, hand-picked list (currently one member), not the full
 * `AnomalyKind` union, so no exhaustiveness witness applies here: adding a
 * new kind to `AnomalyKind` should NOT automatically make it walk-level,
 * that classification is a judgment call about where in the pipeline the
 * kind is produced, made explicitly by whoever adds it.
 */
const WALK_LEVEL_KINDS = ['unexpected-depth'] as const satisfies readonly AnomalyKind[]

/** Fills every `AnomalyKind` absent from a sparse/partial map with 0. */
function densifyAnomalyCounts(
  counts: Readonly<Partial<Record<AnomalyKind, number>>>,
): Record<AnomalyKind, number> {
  const dense = {} as Record<AnomalyKind, number>
  for (const kind of ALL_ANOMALY_KINDS) {
    dense[kind] = counts[kind] ?? 0
  }
  return dense
}

/**
 * Merges walk-level anomaly counts over the store-sourced ones. This is the
 * fix for `ateam-cim.10`.
 *
 * The bug: `unexpected-depth` anomalies are produced by `walkCorpus` itself,
 * not by anything inside a `SessionBundle` — a file at an unexpected depth
 * has no bundle to carry the anomaly on. `walkCorpus` folds these into
 * `ScanSummary.anomalyCounts`, but `ScanEvent` is FROZEN (`src/domain/corpus.ts`)
 * with no bare-anomaly variant, so there is no event that would let the store
 * persist one into the `anomalies` table on its own. The consequence:
 * `store.query.corpusStats().anomalyCounts['unexpected-depth']` is
 * STRUCTURALLY always 0 — not sometimes wrong, always wrong whenever the
 * corpus actually has a file at an unexpected depth. A confident wrong number
 * is worse than a missing one, because nothing about it looks broken.
 *
 * The fix has to live in this renderer rather than upstream: `db.ts`'s
 * `recordAnomalies` DOES have a code path for walk-level anomalies (see its
 * `WALK_ANOMALY_KINDS`-scoped delete), and that path is exercised by tests
 * (`store-ingest.test.ts:338`, `:386`) — but no PRODUCTION code calls
 * `IngestApi.recordAnomalies` today. `walkCorpus` only emits `inventory`,
 * `session`, and `done` events on `ScanEvent` (frozen — no bare-anomaly
 * variant), and `done`'s `ScanSummary.anomalyCounts` is an aggregate count,
 * not a list of `ScanAnomaly` values with file/line/detail — there is no
 * event a driver could even forward to `recordAnomalies` for a walk-level
 * anomaly. So walk anomalies never reach the store's `anomalies` table in
 * ANY scan today, not merely in the standalone-`corpus stats` case, and nor
 * will Phase 3.1's Wave 3 driver change that — the gap is in what
 * `ScanEvent` carries, not in which code paths a driver happens to call. The
 * merge happens HERE, where `meta.walkAnomalyCounts` is populated by
 * `corpus scan` (which has a `ScanSummary` in hand) and left `undefined` by a
 * standalone `corpus stats` (which does not).
 *
 * `meta.walkAnomalyCounts` being optional is a DELIBERATE honesty signal, not
 * a shortcut: when it is absent, the walk-level rows below render with a
 * "(not measured this run)" annotation in text and `null` in JSON, rather
 * than silently keeping the store's structural 0. A 0 that means "confirmed
 * zero occurrences" and a 0 that means "never had a chance to count" must be
 * visually distinguishable, or the acceptance criterion for cim.10 — "corpus
 * stats reports the same anomalyCounts the scan summary does, for every
 * AnomalyKind" — degrades right back into the bug it fixes the moment someone
 * runs `corpus stats` without a fresh scan and reads its 0 as fact.
 *
 * Only `WALK_LEVEL_KINDS` are eligible for the merge. Bundle-level kinds
 * (`corrupt-line`, `cycle`, etc.) already reach the store correctly through
 * `loadSession`, and merging `meta` over them would let a stale or
 * differently-scoped walk summary overwrite a number the store computed
 * correctly from its own tables.
 */
function mergeAnomalyCounts(
  storeCounts: Readonly<Record<AnomalyKind, number>>,
  walkAnomalyCounts: Readonly<Partial<Record<AnomalyKind, number>>> | undefined,
): {
  readonly counts: Record<AnomalyKind, number>
  readonly unmeasuredWalkKinds: readonly AnomalyKind[]
} {
  const counts = { ...storeCounts }
  const unmeasuredWalkKinds: AnomalyKind[] = []
  for (const kind of WALK_LEVEL_KINDS) {
    const measured = walkAnomalyCounts?.[kind]
    if (measured === undefined) {
      unmeasuredWalkKinds.push(kind)
    } else {
      counts[kind] = measured
    }
  }
  return { counts, unmeasuredWalkKinds }
}

/** Thousands separators, so a human scanning a terminal can parse a count at a glance. */
function fmt(n: number): string {
  return n.toLocaleString('en-US')
}

/** `0.0316` -> `"3.16%"`. Never a bare fraction — see `renderStats`'s humanPromptRateDepth1 note. */
function fmtPercent(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`
}

/** `597 / 2501` -> `"1 : 4.19"`, the ratio annotation criterion 1 requires alongside the two raw counts. */
function fmtRatio(filesSeen: number, filesParsed: number): string {
  if (filesParsed === 0)
    return filesSeen === 0 ? 'n/a (empty corpus)' : `1 : ${fmt(filesSeen)} (0 parsed)`
  return `1 : ${(filesSeen / filesParsed).toFixed(2)}`
}

function padLabel(label: string, width: number): string {
  return label.padEnd(width)
}

/**
 * The partial-store banner (`ateam-2y8`), or `undefined` for a clean store.
 *
 * ABOVE THE NUMBERS, NOT BELOW THEM. This report is ~45 lines; a warning
 * appended at the end is one a reader reaches after already having read and
 * believed the figures, and one that scrolls off a terminal entirely when the
 * unknown-record-types table is long. The whole defect being fixed here is
 * that a truncated corpus reads as authoritative, so the correction has to
 * arrive before the thing it corrects.
 *
 * Says what to DO, not merely what is wrong. The operator this fires for has
 * just had a scan die — the actionable fact is that the numbers below are of
 * a truncated load and a rescan is needed, not the internal vocabulary of
 * `scan_runs` rows. The run count appears because "3 runs started and never
 * finished" and "1 did" are different situations (a reproducible crash versus
 * a one-off), and only the operator can tell which matters.
 */
function partialStoreBanner(unfinishedScanRuns: number): string | undefined {
  if (unfinishedScanRuns === 0) return undefined
  const runWord = unfinishedScanRuns === 1 ? 'scan run' : 'scan runs'
  const verb = unfinishedScanRuns === 1 ? 'was' : 'were'
  return [
    '!! DEGRADED — this store is PARTIAL',
    `   ${fmt(unfinishedScanRuns)} ${runWord} started and never finished (${verb} interrupted or crashed).`,
    '   Every number below describes a TRUNCATED corpus, not the real one.',
    '   Re-run `ateam corpus scan --full` against a fresh store before trusting it.',
  ].join('\n')
}

function renderText(
  stats: CorpusStats,
  readerVersion: string,
  mergedAnomalyCounts: Record<AnomalyKind, number>,
  unmeasuredWalkKinds: readonly AnomalyKind[],
): string {
  const lines: string[] = []

  const banner = partialStoreBanner(stats.unfinishedScanRuns)
  if (banner !== undefined) {
    lines.push(banner)
    lines.push('')
  }

  lines.push(`corpus stats  (reader ${readerVersion}, rates ${RATES_VERSION})`)
  lines.push('')

  // Requirement 1: filesSeen and filesParsed are SEPARATE, ADJACENT, LABELLED
  // numbers, with the ratio annotated — never a single collapsed "files"
  // figure. `find` sees every file; a default scan parses only depth 1.
  lines.push('Files')
  lines.push(`  ${padLabel('seen (find-equivalent):', 26)}${fmt(stats.filesSeen)}`)
  lines.push(`  ${padLabel('parsed (depth 1):', 26)}${fmt(stats.filesParsed)}`)
  lines.push(
    `  ${padLabel('seen:parsed ratio:', 26)}${fmtRatio(stats.filesSeen, stats.filesParsed)}` +
      '  (expect roughly 1:4 on a default scan — inventory walks everything, parsing does not)',
  )
  lines.push('')

  lines.push('Corpus')
  lines.push(`  ${padLabel('sessions:', 26)}${fmt(stats.sessions)}`)
  lines.push(`  ${padLabel('projects:', 26)}${fmt(stats.projects)}`)
  lines.push('')

  // Requirement 6: a FRACTION rendered as a percentage, with its denominator
  // named — the [2%, 8%] verify band depends on the reader knowing which
  // records are in the denominator (depth-1 only, not all depths).
  lines.push('Human prompts')
  lines.push(`  ${padLabel('total user records:', 26)}${fmt(stats.totalUserRecords)}`)
  lines.push(`  ${padLabel('human prompts:', 26)}${fmt(stats.humanPrompts)}`)
  lines.push(
    `  ${padLabel('human rate (depth-1):', 26)}${fmtPercent(stats.humanPromptRateDepth1)}` +
      '  (of depth-1 user records only — subagent transcripts excluded by construction)',
  )
  lines.push('')

  lines.push('Token usage by model  (billable-equivalent, weights: rates ' + RATES_VERSION + ')')
  if (stats.byModel.length === 0) {
    lines.push('  (none)')
  } else {
    for (const m of stats.byModel) {
      lines.push(
        `  ${padLabel(m.model + ':', 26)}${fmt(m.turns)} turns, ${fmt(Math.round(m.billableEquivalent))} billable-equiv tokens`,
      )
      lines.push(
        `  ${padLabel('', 26)}input ${fmt(m.usage.input)}, output ${fmt(m.usage.output)}, ` +
          `cache_write ${fmt(m.usage.cacheCreation)}, cache_read ${fmt(m.usage.cacheRead)}`,
      )
    }
  }
  lines.push('')

  // Requirement 5: branch stats ALWAYS render, including zeros — a zero
  // abandonedPrompts across a large corpus is a bug signal (degenerate tree
  // walk treating files as flat lists), not a clean result, so it must never
  // be silently omitted the way a zero-count anomaly kind may be.
  //
  // That rule is stated here and NOT in the rendered line. The person who
  // needs to know it is the next engineer tempted to suppress the zero, and
  // they are reading this file, not a terminal. Printing "always shown,
  // including zeros" would also invite the opposite misreading — a reader who
  // takes the note as reassurance that a zero is expected, when the whole
  // reason the line exists is that a zero here is the alarm.
  lines.push('Branch stats')
  lines.push(
    `  ${padLabel('sessions with branches:', 26)}${fmt(stats.branchStats.sessionsWithBranches)}`,
  )
  lines.push(`  ${padLabel('abandoned prompts:', 26)}${fmt(stats.branchStats.abandonedPrompts)}`)
  lines.push(`  ${padLabel('final-path prompts:', 26)}${fmt(stats.branchStats.finalPathPrompts)}`)
  lines.push('')

  // Requirement 2: corrupt-line and schema-mismatch are SEPARATE headings,
  // never summed. ADR-0003:69-70 — different causes, different fixes.
  lines.push('Anomalies — corrupt lines  (JSON-parse failure)')
  lines.push(`  ${padLabel('corrupt-line:', 26)}${fmt(mergedAnomalyCounts['corrupt-line'])}`)
  lines.push('')

  lines.push('Anomalies — schema mismatches  (parsed JSON, rejected by schema)')
  lines.push(`  ${padLabel('schema-mismatch:', 26)}${fmt(mergedAnomalyCounts['schema-mismatch'])}`)
  if (stats.rejectionsByField.length === 0) {
    lines.push('  (no per-field rejections recorded)')
  } else {
    // Emitted in the order the store returned (ORDER BY count DESC). Do not
    // re-sort and do not truncate: the spec requires per-field rejection
    // reasons RANKED, and a tail cut off at "top 5" hides the long thin
    // distribution that distinguishes one broken field from many.
    lines.push('  rejections by field (most frequent first):')
    for (const r of stats.rejectionsByField) {
      lines.push(`    ${padLabel(r.field + ':', 24)}${fmt(r.count)}`)
    }
  }
  lines.push('')

  // Requirement 5 (anomaly half): zero-count kinds MAY be omitted from text,
  // with a count of the omission so the reader knows omission happened and
  // is not a rendering bug. corrupt-line and schema-mismatch already have
  // their own headings above and are excluded from this generic listing so
  // they are never double-rendered or, worse, summed into "other".
  const otherKinds = ALL_ANOMALY_KINDS.filter(
    (k) => k !== 'corrupt-line' && k !== 'schema-mismatch',
  )
  const unmeasuredSet = new Set<AnomalyKind>(unmeasuredWalkKinds)
  // A kind is shown when it fired (nonzero) OR when it is an unmeasured
  // walk-level kind — the latter must survive requirement 5's zero-omission
  // rule, or cim.10's honesty signal (0 measured vs 0 unmeasured) disappears
  // the moment the count happens to be zero, which is precisely when it
  // matters most.
  const shownKinds = otherKinds.filter((k) => mergedAnomalyCounts[k] !== 0 || unmeasuredSet.has(k))
  const omittedCount = otherKinds.length - shownKinds.length

  lines.push('Anomalies — other kinds')
  if (shownKinds.length === 0) {
    lines.push('  (none)')
  } else {
    for (const kind of shownKinds) {
      const walkNote = unmeasuredSet.has(kind)
        ? '  (not measured this run — no scan summary supplied)'
        : ''
      lines.push(`  ${padLabel(kind + ':', 26)}${fmt(mergedAnomalyCounts[kind])}${walkNote}`)
    }
  }
  if (omittedCount > 0) {
    lines.push(`  (${fmt(omittedCount)} kinds with zero omitted)`)
  }
  lines.push('')

  // `db.ts` builds `unknownTypeCounts` from `SELECT unknown_type_json FROM
  // sessions` with no `ORDER BY`, so the map's KEY ORDER is whatever the
  // query plan happened to yield — stable within one run, not guaranteed
  // stable across two, and `Object.entries` would render it exactly as
  // received. JSON output is unaffected (`canonicalJson` sorts), but text is
  // this module's human-diffable surface, and ADR-0003 makes unknown types
  // the signal that the corpus grew a new record type between Claude Code
  // versions — that signal needs a STABLE ranking to be diffable between two
  // scans, the same reason `rejectionsByField` above is rendered in
  // (store-given) count-descending order rather than map-iteration order.
  // Sorting here, defensively, rather than relying on the store to have
  // sorted it — same posture as `densifyAnomalyCounts` — because this
  // function is the last place able to fix it before a human reads it.
  const unknownTypeEntries = Object.entries(stats.unknownTypeCounts).sort(([, a], [, b]) => b - a)
  lines.push('Unknown record types')
  if (unknownTypeEntries.length === 0) {
    lines.push('  (none)')
  } else {
    for (const [type, count] of unknownTypeEntries) {
      lines.push(`  ${padLabel(type + ':', 26)}${fmt(count)}`)
    }
  }

  return lines.join('\n')
}

/**
 * `corpus stats` JSON, built with `canonicalJson` (requirement 8) so two runs
 * of `corpus stats --json` are byte-comparable, turning criterion 3's "scan
 * twice produces identical row counts" into a one-line diff. This is Phase
 * 3.2's programmatic interface — `corpus verify` needs "a second computation
 * that shares no code with the production path" (spec:334), so it consumes
 * this shape over a pipe rather than importing `openStore`.
 *
 * Every `AnomalyKind` key is present with a numeric value, per requirement 5
 * — JSON, unlike text, never omits zero-count kinds, since a machine reader
 * has no use for a human-facing "(N omitted)" footnote.
 */
function renderJson(
  stats: CorpusStats,
  readerVersion: string,
  mergedAnomalyCounts: Record<AnomalyKind, number>,
  unmeasuredWalkKinds: readonly AnomalyKind[],
): string {
  const unmeasuredSet = new Set(unmeasuredWalkKinds)
  return canonicalJson({
    readerVersion,
    ratesVersion: RATES_VERSION,
    // The verify check-8 fence — see `CorpusStats.lastScanRunId`'s doc
    // comment (src/store/types.ts) for why this exists and why it tracks the
    // latest FINISHED run rather than `MAX(id)`. Emitted here, unchanged,
    // rather than recomputed, so this function stays a pure projection of
    // whatever `computeCorpusStats` already decided.
    lastScanRunId: stats.lastScanRunId,
    lastScanFinishedAt: stats.lastScanFinishedAt,
    // `ateam-2y8`. The partial-store fact, in the ONE place `corpus verify`
    // can see it: verify never opens a store (cli/corpus.ts's no-`openStore`
    // ruling), so this pipe is its only route to "did the scan that produced
    // these numbers actually finish". Emitting it unchanged, same posture as
    // the fence fields above — the store decides, this projects.
    unfinishedScanRuns: stats.unfinishedScanRuns,
    filesSeen: stats.filesSeen,
    filesParsed: stats.filesParsed,
    // The depth-1 slice of `filesParsed` — see `CorpusStats.filesParsedDepth1`'s
    // doc comment (src/store/types.ts) for what it answers and the
    // fixed-`--source`-root precondition it relies on. Emitted unchanged,
    // same posture as the check-8 fence fields above.
    filesParsedDepth1: stats.filesParsedDepth1,
    filesSeenToParsedRatio: stats.filesParsed === 0 ? null : stats.filesSeen / stats.filesParsed,
    sessions: stats.sessions,
    projects: stats.projects,
    totalUserRecords: stats.totalUserRecords,
    humanPrompts: stats.humanPrompts,
    humanPromptRateDepth1: stats.humanPromptRateDepth1,
    byModel: stats.byModel,
    branchStats: stats.branchStats,
    anomalyCounts: mergedAnomalyCounts,
    // Per AnomalyKind: false for a walk-level kind this run had no scan
    // summary to merge (cim.10 honesty signal — its count above is the
    // store's structural 0, not a confirmed zero), true otherwise, including
    // every non-walk-level kind, which is always store-measured. Keeps the
    // "0 means confirmed zero, not unmeasured" distinction machine-readable,
    // same as text's "(not measured this run)" note. Checks
    // `!unmeasuredSet.has(k)` — membership, not the count's truthiness — so a
    // walk-level kind that WAS measured and happens to equal 0 still reports
    // `true` here, which is exactly the case this field exists to get right.
    anomalyMeasured: Object.fromEntries(
      ALL_ANOMALY_KINDS.map((k) => [k, !unmeasuredSet.has(k)]),
    ) as Readonly<Record<AnomalyKind, boolean>>,
    rejectionsByField: stats.rejectionsByField,
    unknownTypeCounts: stats.unknownTypeCounts,
  })
}

/**
 * Renders `CorpusStats` as text (default, for a human comparing against
 * `find`) or JSON (`--json`, Phase 3.2's programmatic interface).
 *
 * See this module's top-of-file comment for why the function is pure, and
 * `mergeAnomalyCounts`'s doc comment for the `meta.walkAnomalyCounts` merge
 * that resolves `ateam-cim.10`.
 */
export function renderStats(stats: CorpusStats, format: StatsFormat, meta: StatsMeta): string {
  const denseStoreCounts = densifyAnomalyCounts(stats.anomalyCounts)
  const { counts: mergedAnomalyCounts, unmeasuredWalkKinds } = mergeAnomalyCounts(
    denseStoreCounts,
    meta.walkAnomalyCounts,
  )

  if (format === 'json') {
    return renderJson(stats, meta.readerVersion, mergedAnomalyCounts, unmeasuredWalkKinds)
  }
  return renderText(stats, meta.readerVersion, mergedAnomalyCounts, unmeasuredWalkKinds)
}
