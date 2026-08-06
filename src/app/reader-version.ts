import { createHash } from 'node:crypto'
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
 *
 * `manifest` IS REPLACED, NOT SERIALIZED, and this is not a stylistic choice.
 * `JSON.stringify(new Set(['a']))` is `{}` — a `Set` has no enumerable own
 * properties — so passing the options through unchanged would record a
 * manifest-scoped scan as `{"manifest":{}}`, byte-identical to a full scan
 * that never had one. `args_json` is provenance: a run whose input was
 * restricted to 693 pinned files must not be indistinguishable from a run over
 * all 2,896. Replacing it with a COUNT AND A DIGEST keeps the row comparable
 * (two scans of the same pinned set still produce identical `args_json`, which
 * is what `corpus verify` check 8 relies on) while making the restriction
 * visible.
 */
export function buildArgsJson(options: ScanOptions): string {
  const { manifest, ...rest } = options
  if (manifest === undefined) return canonicalJson(rest)
  return canonicalJson({
    ...rest,
    manifest: { count: manifest.size, sha256: digestManifest(manifest) },
  })
}

/**
 * A stable digest of a pinned manifest.
 *
 * INCLUDES THE BYTE LENGTHS, not just the paths. The same file pinned at two
 * different lengths is two different inputs — that is the entire reason the
 * length is pinned — so a digest over paths alone would report two genuinely
 * different scans as having run against the same manifest, which is the sort
 * of provenance that reads as evidence and is not.
 *
 * Sorted before hashing because a `Map`'s iteration order is insertion order,
 * and the same manifest read in a different order would otherwise digest
 * differently — turning `args_json` into a value that changes for a reason
 * that is not a change of input.
 */
function digestManifest(manifest: ReadonlyMap<string, number>): string {
  return createHash('sha256')
    .update(
      [...manifest.entries()]
        .map(([path, size]) => `${path}\t${String(size)}`)
        .sort()
        .join('\n'),
    )
    .digest('hex')
}
