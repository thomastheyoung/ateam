/**
 * Types for `evidence-run.mjs`'s one export.
 *
 * The script is plain JavaScript (it runs from lefthook and from a bare
 * terminal, with no build step), but `assertSnapshots` is imported by
 * `tests/integration/evidence-run.test.ts` and its contract is worth checking:
 * every field named here is one the assertions branch on, so a rename that
 * silently turned a check into a comparison against `undefined` would be
 * exactly the "check that cannot fail" the script exists to prevent.
 */

/** A parsed `corpus stats --json` dump. */
export interface EvidenceSnapshot {
  /** Nonzero means the store is PARTIAL — some scan died before `finishRun`. */
  readonly unfinishedScanRuns: number
  /** The latest FINISHED run, or null if no scan has ever completed. */
  readonly lastScanRunId: number | null
  /** Diagnostic only, never a fence — millisecond resolution collides. */
  readonly lastScanFinishedAt: string | null
  readonly [field: string]: unknown
}

export interface EvidenceSnapshotInput {
  readonly scan1Status: number
  readonly scan2Status: number
  readonly stats1Status: number
  readonly stats2Status: number
  readonly stats1: EvidenceSnapshot
  readonly stats2: EvidenceSnapshot
}

/**
 * One rendered verdict. `check` is the invariant's name; `verdict` is whether
 * it held. Both are needed — the name alone is printed on either path, so a
 * caller that matches on the name without the verdict cannot tell a pass from
 * a failure.
 */
export interface EvidenceAssertionLine {
  readonly verdict: 'ok' | 'FAIL'
  readonly check: string
  readonly detail?: string
}

export interface EvidenceAssertionResult {
  /** Empty iff the run is admissible as evidence. */
  readonly failures: readonly { readonly check: string; readonly detail: string }[]
  readonly lines: readonly EvidenceAssertionLine[]
  /** PARSED-CONTENT fields that changed between the two scans — criterion 3b. */
  readonly drifted: readonly { readonly key: string; readonly a: string; readonly b: string }[]
  /**
   * Inventory fields (`filesSeen` and its derived ratio) that changed.
   *
   * Reported rather than failed: inventory is deliberately ungated by the
   * manifest, because criterion 1 compares `filesSeen` against an independent
   * `find` that sees every file. A new transcript appearing mid-run moves this
   * by one and says the corpus grew, not that the scanner is nondeterministic.
   */
  readonly inventoryDrift: readonly {
    readonly key: string
    readonly a: string
    readonly b: string
  }[]
}

/**
 * The evidence-run checks, as a pure function over two snapshots.
 *
 * Extracted from the driver because every check is observable only on a state
 * a working run cannot produce — see the implementation's doc comment.
 */
export function assertSnapshots(input: EvidenceSnapshotInput): EvidenceAssertionResult

/** `path -> mtimeMs` for every `.jsonl` under a root. */
export type MtimeSnapshot = ReadonlyMap<string, number>

/** Lists the `.jsonl` files under a root. Injectable so movement is testable. */
export type CorpusWalk = (root: string) => readonly string[]

export function snapshotMtimes(root: string, walk?: CorpusWalk): Map<string, number>

/**
 * Paths present in exactly one snapshot, or whose mtime moved — i.e. what
 * changed between the pin and the post-scan re-check.
 *
 * A scan pair taken over a moving corpus fails criterion 3b for a reason that
 * is not a defect — evidence run #2 (2026-08-06) burned two full-corpus scans
 * proving it. The remedy is to PIN the input (`--manifest`) and report what
 * moved, not to demand an idle machine: `~/.claude/projects` is written to
 * whenever Claude Code runs anywhere, so "hold still" is unsatisfiable.
 */
export function compareMtimes(before: MtimeSnapshot, after: MtimeSnapshot): string[]
