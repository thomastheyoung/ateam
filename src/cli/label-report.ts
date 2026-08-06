/**
 * `label report`'s I/O: reads the committed band and `--in` bytes, queries
 * git for the band's commit timestamp, opens the store, and prints.
 *
 * A NEW FILE, not growth in `label.ts` — that file is already near the
 * ~100-line-per-command cap the spec's structure table imposes on
 * `src/cli/**`, and `src/cli/**` is excluded from coverage
 * (`vitest.config.ts:11`), so this file stays I/O ONLY: every decision
 * `label report` makes lives in `src/app/report.ts` (`runLabelReport`,
 * `reportExitCode`, `renderLabelReport`), not here.
 */
import type { Logger } from '../domain/logging.ts'
import { openStore } from '../store/db.ts'
import { runCommand } from '../llm/subprocess.ts'
import { readFileBytes } from '../corpus/fs.ts'
import { parseReportArgs } from '../app/args.ts'
import {
  reportExitCode,
  renderLabelReport,
  runLabelReport,
  type BandCommitTimestamp,
} from '../app/report.ts'

/**
 * Where the COMMITTED criterion-4 band lives. Same literal as
 * `cli/label.ts`'s private `BAND_OUT_PATH` — deliberately NOT imported from
 * there (that constant is private to `label.ts`, and threading it across
 * files for one shared string would couple two otherwise-independent CLI
 * entry points over a value that is, by design, pinned rather than
 * configurable — see `REPORT_FLAG_SCHEMA`'s doc comment on why there is no
 * `--band` flag to parameterize it with instead).
 */
const BAND_PATH = 'docs/protocols/criterion-4-band.json'

/**
 * Node's raw `errno` shape on a caught `fs` error — `NodeJS.ErrnoException`
 * without importing the ambient global, matching this codebase's existing
 * narrowing idiom (`llm/subprocess.ts`'s `error as { code?: unknown }`).
 */
function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

/**
 * Reads the band file, translating ONLY `ENOENT` into `bandJson: null` — the
 * app layer (`runLabelReport`'s Check 1) owns turning an absent band into the
 * criterion-4-citing `FatalError`, not this function. Any OTHER errno
 * (`EACCES`, `EISDIR`, ...) is a real I/O failure this layer must not
 * silently fold into "the file does not exist" — that would hide a
 * permissions problem behind a message about criterion 4 step 3 having
 * nothing to do with the actual cause.
 */
function readBandJson(): string | null {
  try {
    return readFileBytes(BAND_PATH).toString('utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null
    throw error
  }
}

/**
 * HAZARD A — the git query that finds when the band was actually committed.
 *
 * `git log --diff-filter=A --reverse --format=%cI -- <path>` finds the commit
 * that INTRODUCED the file, never `git log -1`, which returns the MOST RECENT
 * commit TOUCHING it — so a later, unrelated commit that edits the band (or
 * an amend/rebase of one) would move that timestamp FORWARD past the earliest
 * hand label and produce a spurious FAIL on a gate that was in fact honored.
 *
 * `--reverse` IS REQUIRED, not decoration. `git log` prints NEWEST FIRST, so
 * `[0]` without it takes the most recent ADD — and a file that was removed
 * and restored (a `git rm` then re-commit, a revert of a revert, a branch
 * that dropped it and a merge that brought it back) has more than one. On an
 * add/delete/re-add history, plain `[0]` returns the RE-add, reintroducing
 * exactly the forward-moving timestamp this flag exists to prevent, just via
 * a different history shape. Verified on a scratch repo: adds at 2026-01-01
 * and 2026-03-01 yield `[0] = 2026-03-01` without `--reverse` and
 * `2026-01-01` with it.
 *
 * WHAT THIS DOES NOT DEFEND AGAINST, stated plainly so nobody relies on a
 * guarantee that is not here: amending the INTRODUCING commit itself moves
 * `%cI` forward, and `--diff-filter=A` follows it. Verified: an amend with a
 * later committer date moved the reported timestamp from 2026-01-01 to
 * 2026-06-01. The `git status --porcelain` check below does NOT cover this
 * either — an amended commit leaves a clean working tree. Nothing in code can
 * detect it, because git history is rewritable by design; that residual is
 * exactly what `report-scoring.md:72` concedes about "sealed" — a speed bump
 * against inattention, not a commitment scheme against an author who owns the
 * machine. The operator's rule is in the runbook: do not amend or rebase the
 * band commit.
 *
 * ALSO checks `git status --porcelain -- <path>`: a non-empty result means
 * the WORKING-TREE band differs from the committed one — the bytes actually
 * being gated (already read into `bandJson` by `readBandJson`, from disk,
 * not from git) were never committed. That is INDETERMINATE, not a pass on
 * the strength of some earlier commit's timestamp: the sequence "commit band
 * A, label, overwrite with band B, never commit" would otherwise read as
 * PASS, because band A's commit timestamp legitimately predates the labels
 * while band B — the one on disk, the one this report is actually
 * evaluating — was never committed at all.
 *
 * Uses `runCommand` (`llm/subprocess.ts`) — the sanctioned subprocess choke
 * point — never a direct `child_process` import, which `eslint.config.js`
 * blocks everywhere outside that one file.
 */
async function bandCommitTimestamp(): Promise<BandCommitTimestamp> {
  const status = await runCommand(['git', 'status', '--porcelain', '--', BAND_PATH], '', 10_000)
  if (status.outcome !== 'exited' || status.code !== 0) {
    return {
      status: 'unavailable',
      reason: `git status --porcelain failed (outcome ${status.outcome}, exit ${String(status.code)}): ${status.stderr.trim()}`,
    }
  }
  if (status.stdout.trim() !== '') {
    return {
      status: 'unavailable',
      reason: `${BAND_PATH} has uncommitted changes in the working tree — the band being gated was never committed`,
    }
  }

  const log = await runCommand(
    ['git', 'log', '--diff-filter=A', '--reverse', '--format=%cI', '--', BAND_PATH],
    '',
    10_000,
  )
  if (log.outcome !== 'exited' || log.code !== 0) {
    return {
      status: 'unavailable',
      reason: `git log failed (outcome ${log.outcome}, exit ${String(log.code)}): ${log.stderr.trim()}`,
    }
  }

  const at = log.stdout.trim().split('\n')[0] ?? ''
  if (at === '') {
    return {
      status: 'unavailable',
      reason: `git log --diff-filter=A found no commit that introduced ${BAND_PATH} — it may be untracked`,
    }
  }

  return { status: 'known', at }
}

/**
 * `label report`'s branch. `runLabelReport` (`src/app/report.ts`) owns every
 * decision; this function reads bytes, queries git, and prints.
 *
 * `--in` IS READ VERBATIM through `readFileBytes`, same discipline as
 * `runLabelMachinePass`'s doc comment (`cli/label.ts`) states for its own
 * `--in`: `sampleSha256`'s comparison hashes exactly these bytes, so any
 * parse/re-emit round trip here would agree with our own serializer by
 * construction and stop detecting drift.
 */
export async function runLabelReportCli(
  argv: readonly string[],
  dbPath: string,
  logger: Logger,
): Promise<number> {
  const options = parseReportArgs(argv) // throws UsageError before any I/O

  const bandJson = readBandJson()
  const sampleBytes =
    options.in === undefined ? undefined : readFileBytes(options.in).toString('utf8')
  const commitTimestamp = await bandCommitTimestamp()

  const store = openStore({ path: dbPath, logger })
  try {
    const outcome = runLabelReport(
      { labels: store.labels, bandCommitTimestamp: commitTimestamp },
      { labelSetId: options.labelSetId, bandJson, sampleBytes },
    )

    process.stdout.write(renderLabelReport(outcome, options.json ? 'json' : 'text'))
    return reportExitCode(outcome)
  } finally {
    store.close()
  }
}
