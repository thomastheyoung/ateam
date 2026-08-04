import { canonicalJson } from '../domain/canonical.ts'
import type { ScanOptions } from '../domain/corpus.ts'

/**
 * `READER_VERSION`: a hand-maintained stamp on every row a scan touches
 * (`scan_runs.reader_version`, `0001_init.sql:29-31`), so a reader-logic
 * change is diagnosable later rather than being indistinguishable from a
 * corpus change.
 *
 * BUMP this when the MEANING of reader output changes — the human-prompt
 * filter, tree reconstruction, leaf selection, token accounting, the anomaly
 * taxonomy. Do NOT bump it for a refactor that cannot change output:
 * `fixtures/golden/` is the test for whether output changed, and a version
 * bump that fires on every commit would make `GROUP BY reader_version`
 * useless for the one thing it exists to answer — "did two scans see the
 * corpus the same way."
 *
 * Deliberately NOT `package.json`'s version: this is a private, unpublished
 * CLI pinned at `0.0.0`, so nothing will ever bump it, and a stamp that never
 * changes looks like evidence while being none.
 *
 * Deliberately NOT a git SHA either: cardinality would equal the commit
 * count, including doc-only commits, so `GROUP BY reader_version` — the only
 * query this column exists to serve — would return one row per commit and
 * answer nothing. It would also make output non-reproducible across a dirty
 * tree, and success criterion 3 requires two scans to agree.
 *
 * Lives in `src/app/`, not `src/domain/`: `domain/` is frozen (ADR-0004) and
 * this value is designed to change.
 *
 * History:
 *   1 — 2026-08-04, Phase 3.1. Initial: normalizer as of ateam-ktc.
 */
export const READER_VERSION = '1'

/**
 * Serializes the EFFECTIVE `ScanOptions` — defaults already materialized by
 * `parseScanArgs`, not raw argv — via `canonicalJson`.
 *
 * `{"full":true}` and `--full` are the same scan: a reader comparing runs
 * cares whether the scans were equivalent, not how they were typed, so this
 * takes the resolved options object rather than argv. Sorted keys mean two
 * identical scans produce byte-identical `args_json`, which is what makes
 * `scan_runs` rows comparable at all.
 *
 * `root` is a local absolute path, and `scan_runs` lives in gitignored
 * `data/` — so this publishes nothing. Called out here rather than left to be
 * noticed, since "serializes a filesystem path" is the kind of line a reviewer
 * should not have to go looking for.
 */
export function buildArgsJson(options: ScanOptions): string {
  return canonicalJson(options)
}
