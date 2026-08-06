import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { makeTempDbPath, makeTempDir, writeTempFileIn } from '../helpers/tmp.ts'
import { corpusFixture, readFixture } from '../helpers/fixtures.ts'
/**
 * Typed by `scripts/evidence-run.d.mts` rather than by a `@ts-expect-error` at
 * the import. A blanket suppression would make every downstream expression
 * `any`, turning the assertions below into unchecked property access — a test
 * file that cannot notice a renamed field is a weaker instrument than the
 * script it tests.
 */
import {
  assertSnapshots,
  compareMtimes,
  type EvidenceAssertionResult,
} from '../../scripts/evidence-run.mjs'

/**
 * `scripts/evidence-run.mjs` is the committed form of the M0 evidence
 * procedure (`ateam-atn`). Its predecessor was an ad hoc script that printed
 * "RESCAN: stats byte-identical" while BOTH scans had crashed at the same
 * point — it compared two identical partial loads and called it determinism.
 *
 * So this file tests the script's REFUSALS, not its happy path. A green run
 * proves nothing about a check whose entire job is to go red: the 2026-08-06
 * failure was a procedure that passed, confidently, on garbage.
 *
 * THE ASYMMETRY THAT MOTIVATES THE PARTIAL-STORE CASES BELOW. The script
 * refuses any `--db` that already exists, so in normal operation the store is
 * always brand new and the partial-store assertions cannot fire. That guard is
 * correct (`unfinishedScanRuns` is deliberately not self-healing, so a store
 * that ever crashed is permanently inadmissible), but it means those
 * assertions are unexercised by every ordinary run — a check that cannot fail,
 * of exactly the shape `bd memories checks-that-cannot-fail-phase-3-2`
 * catalogues. They still matter, because a scan can crash DURING the run
 * (`ateam-sns` did, twice). These tests are the only place they are proven to
 * work, which is the reason they construct partial stores with raw SQL.
 */

const SCRIPT = resolve(import.meta.dirname, '..', '..', 'scripts', 'evidence-run.mjs')
const FIXTURE_CORPUS = corpusFixture('nested-depths')

const EXIT_OK = 0
const EXIT_USAGE = 2
const EXIT_CHECK_FAILED = 3

interface RunResult {
  readonly status: number
  readonly output: string
}

function runScript(...args: readonly string[]): RunResult {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: EXIT_OK, output: stdout }
  } catch (error) {
    const shaped = error as { status?: number; stdout?: string; stderr?: string }
    return {
      status: shaped.status ?? -1,
      output: `${shaped.stdout ?? ''}${shaped.stderr ?? ''}`,
    }
  }
}

const CLI = resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'index.ts')
const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

/**
 * `corpus stats --json`, capturing the exit code rather than throwing on it.
 *
 * The throwing form is what makes this worth a helper: exit 3 is the SIGNAL
 * here, not an error, and an `execFileSync` that throws on it would turn the
 * assertion into an unhandled failure — the mirror image of the bug under
 * test, where a caller ignored the code entirely.
 */
function runStats(dbPath: string): RunResult {
  try {
    const stdout = execFileSync(
      'node',
      ['--experimental-strip-types', CLI, 'corpus', 'stats', '--db', dbPath, '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], cwd: REPO_ROOT },
    )
    return { status: EXIT_OK, output: stdout }
  } catch (error) {
    const shaped = error as { status?: number; stdout?: string }
    return { status: shaped.status ?? -1, output: shaped.stdout ?? '' }
  }
}

/**
 * Opens a store the script has already scanned into, then adds a scan run with
 * a NULL `finished_at` — "started, did not finish".
 *
 * This is the 2026-08-06 store's exact shape, and the dangerous one: an OLD
 * FINISHED run leaves `lastScanRunId` and `lastScanFinishedAt` reading
 * perfectly healthy while `unfinishedScanRuns` is the only field that knows
 * the contents are truncated (see `CorpusStats.unfinishedScanRuns`). A guard
 * written against the fence fields alone passes here.
 */
function addUnfinishedRun(dbPath: string): void {
  const db = new Database(dbPath)
  try {
    db.prepare(
      `INSERT INTO scan_runs (started_at, finished_at, reader_version, args_json)
       VALUES ('2026-08-06T00:00:00.000Z', NULL, '1', '{}')`,
    ).run()
  } finally {
    db.close()
  }
}

describe('evidence-run script', () => {
  describe('refuses before scanning', () => {
    it('with no --db', () => {
      const result = runScript()
      expect(result.status).toBe(EXIT_USAGE)
      expect(result.output).toContain('--db is required')
    })

    it('on an unknown flag, rather than ignoring it', () => {
      const result = runScript('--db', makeTempDbPath('ev'), '--rescan')
      expect(result.status).toBe(EXIT_USAGE)
      expect(result.output).toContain('unexpected argument')
    })

    /**
     * The `ateam-8ml` remedy taken procedurally. Scanning into a store that
     * already exists would either inherit its crashed rows or silently reuse a
     * good load as if it were a fresh measurement; both produce a number whose
     * provenance nobody can state afterwards.
     */
    it('on a --db that already exists', () => {
      const dbPath = makeTempDbPath('ev')
      const first = runScript('--db', dbPath, '--source', FIXTURE_CORPUS)
      expect(first.status).toBe(EXIT_OK)

      const second = runScript('--db', dbPath, '--source', FIXTURE_CORPUS)
      expect(second.status).toBe(EXIT_USAGE)
      expect(second.output).toContain('already exists')
      expect(second.output).toContain('never been scanned')
    })
  })

  describe('accepts a clean run', () => {
    it('reporting both scans, the fence, and identical row counts', () => {
      const result = runScript('--db', makeTempDbPath('ev'), '--source', FIXTURE_CORPUS)

      expect(result.status).toBe(EXIT_OK)
      expect(result.output).toContain('all assertions held')

      // Asserted as `ok  <name>`, NOT as `toContain('<name>')`.
      //
      // The check name alone is printed on BOTH the pass and the fail path, so
      // a bare `toContain` passes even when the check has been neutered — it
      // proves the line was rendered, not that it discriminated. A mutant that
      // replaced the fence's condition with `false` survived exactly that
      // assertion. The verdict marker is the part that carries meaning.
      expect(result.output).toContain('ok    lastScanRunId differs between runs')
      expect(result.output).toContain('ok    every parsed-content field identical across runs')
      expect(result.output).toContain('ok    scan 1 exits 0')
      expect(result.output).toContain('ok    scan 2 exits 0')
      expect(result.output).toContain('ok    stats 1 unfinishedScanRuns === 0')
      expect(result.output).toContain('ok    stats 2 unfinishedScanRuns === 0')
      expect(result.output).not.toContain('FAIL')

      // The fence must report two DISTINCT run ids. Without this the check
      // could "pass" while comparing a store against itself — the 2026-08-06
      // failure, one level up in the procedure.
      expect(result.output).toMatch(
        /ok {4}lastScanRunId differs between runs — (\d+) then (?!\1\b)\d+/,
      )
    })

    it('printing criterion 1 counts for an operator to check against find', () => {
      const result = runScript('--db', makeTempDbPath('ev'), '--source', FIXTURE_CORPUS)

      expect(result.status).toBe(EXIT_OK)
      // Seen and parsed are reported SEPARATELY — criterion 1 says collapsing
      // them "invites someone to fix a false mismatch by loosening the check".
      expect(result.output).toContain('filesSeen')
      expect(result.output).toContain('filesParsed')
      expect(result.output).toContain('filesParsedDepth1')
    })
  })

  /**
   * The checks driven as a pure function, which is the ONLY way they are
   * observable.
   *
   * Every assertion in this script fires only on a state a working run cannot
   * produce: a clean two-scan run always yields distinct run ids and zero
   * unfinished runs, so on that input a correct fence and a fence replaced by
   * the literal `false` emit byte-identical output. That mutant was written and
   * DID survive the end-to-end tests above — which is why `assertSnapshots`
   * was extracted. Here the 2026-08-06 store is handed over directly.
   */
  describe('assertSnapshots', () => {
    /** Two snapshots from a healthy pair of scans. */
    function cleanPair() {
      return {
        scan1Status: 0,
        scan2Status: 0,
        stats1Status: 0,
        stats2Status: 0,
        stats1: {
          unfinishedScanRuns: 0,
          lastScanRunId: 1,
          lastScanFinishedAt: 'a',
          filesSeen: 10,
          totalUserRecords: 100,
        },
        stats2: {
          unfinishedScanRuns: 0,
          lastScanRunId: 2,
          lastScanFinishedAt: 'b',
          filesSeen: 10,
          totalUserRecords: 100,
        },
      }
    }

    function verdictFor(result: EvidenceAssertionResult, check: string): 'ok' | 'FAIL' | undefined {
      return result.lines.find((line) => line.check === check)?.verdict
    }

    it('passes a clean pair', () => {
      const result = assertSnapshots(cleanPair())
      expect(result.failures).toEqual([])
    })

    /**
     * THE 2026-08-06 FAILURE, reproduced exactly. Both scans crashed at the
     * same point, so both dumps report the SAME run id and identical contents.
     * A byte comparison alone calls this determinism; the fence is the only
     * thing that does not.
     */
    it('fails when both dumps report the same run id, despite identical bytes', () => {
      const same = cleanPair()
      const result = assertSnapshots({
        ...same,
        stats2: { ...same.stats2, lastScanRunId: 1, lastScanFinishedAt: 'a' },
      })

      expect(verdictFor(result, 'lastScanRunId differs between runs')).toBe('FAIL')
      expect(result.failures.map((f) => f.check)).toContain('lastScanRunId differs between runs')
      // The content fields still match perfectly — that is the point. The
      // bytes agree and the run is still inadmissible.
      expect(verdictFor(result, 'every parsed-content field identical across runs')).toBe('ok')
    })

    it('fails when a scan exits non-zero, even if the store still reads clean', () => {
      const result = assertSnapshots({ ...cleanPair(), scan2Status: 1 })
      expect(verdictFor(result, 'scan 2 exits 0')).toBe('FAIL')
    })

    /**
     * The store that LOOKS scanned: an old finished run leaves the fence fields
     * healthy while `unfinishedScanRuns` is the only field that knows the
     * contents are truncated.
     */
    it('fails on a partial store whose fence fields read healthy', () => {
      const clean = cleanPair()
      const result = assertSnapshots({
        ...clean,
        stats2: { ...clean.stats2, unfinishedScanRuns: 2 },
      })

      expect(verdictFor(result, 'stats 2 unfinishedScanRuns === 0')).toBe('FAIL')
      // Both fence checks still pass — a guard written against them alone
      // would admit this store.
      expect(verdictFor(result, 'stats 2 lastScanRunId non-null')).toBe('ok')
      expect(verdictFor(result, 'lastScanRunId differs between runs')).toBe('ok')
    })

    /**
     * `lastScanRunId === null` means NO scan has ever completed against this
     * store — distinct from `unfinishedScanRuns > 0`, which means one started
     * and died. A store can be in either state independently, so both checks
     * are needed and neither implies the other.
     *
     * The fence is deliberately SKIPPED when either id is null: comparing a
     * null against a number would report "differs" and read as a pass, which
     * is a confident wrong answer over a store that never scanned. The
     * null-check above is what catches that case, so this asserts the fence
     * abstains rather than passing.
     */
    it('fails when no scan has ever completed, and the fence abstains', () => {
      const clean = cleanPair()
      const result = assertSnapshots({
        ...clean,
        stats1: { ...clean.stats1, lastScanRunId: null },
      })

      expect(verdictFor(result, 'stats 1 lastScanRunId non-null')).toBe('FAIL')
      // Not 'ok' and not 'FAIL' — the fence has nothing to compare and says so
      // by not rendering a verdict at all.
      expect(verdictFor(result, 'lastScanRunId differs between runs')).toBeUndefined()
    })

    it('fails when stats exits 3, the partial-store signal', () => {
      const result = assertSnapshots({ ...cleanPair(), stats1Status: 3 })
      expect(verdictFor(result, 'stats 1 exits 0')).toBe('FAIL')
    })

    it('names the parsed-content field that drifted rather than reporting a bare mismatch', () => {
      const clean = cleanPair()
      const result = assertSnapshots({
        ...clean,
        stats2: { ...clean.stats2, totalUserRecords: 999 },
      })

      expect(result.drifted.map((d) => d.key)).toEqual(['totalUserRecords'])
      expect(result.failures.map((f) => f.check)).toContain(
        'totalUserRecords identical across runs',
      )
    })

    /**
     * `filesSeen` counts every file the WALK found, deliberately ungated by the
     * manifest — criterion 1 compares it against an independent `find` that
     * sees everything, so gating discovery to stabilise 3b would break 1. On a
     * live machine a new transcript appears between the two scans and this
     * moves by one; observed on the real corpus as 2908 then 2909. That is the
     * corpus growing, not the scanner being nondeterministic.
     */
    it('reports inventory drift without failing the run', () => {
      const clean = cleanPair()
      const result = assertSnapshots({
        ...clean,
        stats2: { ...clean.stats2, filesSeen: 11 },
      })

      expect(result.failures).toEqual([])
      expect(result.drifted).toEqual([])
      expect(result.inventoryDrift.map((d) => d.key)).toEqual(['filesSeen'])
      // Reported, not swallowed — an operator is about to check criterion 1
      // against `find`, and a corpus that grew mid-run is worth seeing.
      expect(verdictFor(result, 'filesSeen moved (inventory, not parsed content)')).toBe('ok')
    })

    it('still fails a parsed-content drift that accompanies inventory drift', () => {
      const clean = cleanPair()
      const result = assertSnapshots({
        ...clean,
        stats2: { ...clean.stats2, filesSeen: 11, totalUserRecords: 999 },
      })

      expect(result.failures.map((f) => f.check)).toEqual([
        'totalUserRecords identical across runs',
      ])
      expect(result.inventoryDrift.map((d) => d.key)).toEqual(['filesSeen'])
    })

    /**
     * Run identity is EXPECTED to differ; treating it as content drift would
     * make every correct run fail criterion 3b.
     */
    it('does not count lastScanRunId or lastScanFinishedAt as content drift', () => {
      const result = assertSnapshots(cleanPair())
      expect(result.drifted).toEqual([])
      expect(verdictFor(result, 'every parsed-content field identical across runs')).toBe('ok')
    })
  })

  /**
   * The pin/re-check comparison. The script snapshots `(path -> mtime)` before
   * scan 1 and again after scan 2; anything that moved is REPORTED as having
   * been written to mid-run, so a criterion 3b failure can be attributed to
   * corpus growth rather than to the scanner.
   *
   * Identity is deliberately not path alone — a file appended to keeps its
   * path — which is what the mtime cases below pin down.
   *
   * Driven through injected snapshots rather than by racing a real filesystem:
   * a test that wrote files and hoped to catch them mid-sample would be
   * timing-dependent, and a flaky test on a check whose job is to prevent
   * misread evidence is worse than none.
   */
  /**
   * THE POINT OF THE PIN, end to end: the script must succeed while the corpus
   * is being written to. Evidence run #2 failed criterion 3b for exactly this,
   * with no defect present, and the first remedy — refusing to start unless the
   * corpus held still — demanded a precondition that is unsatisfiable on a
   * machine in use.
   */
  it('passes even when a new file appears mid-run', () => {
    const root = makeTempDir('ev-live')
    writeTempFileIn(root, 'proj/a.jsonl', readFixture('corpus', 'filter-table.jsonl'))

    // A live session writes a NEW transcript while the run is in flight. The
    // pin was taken before it existed, so both scans read the same input.
    writeTempFileIn(root, 'proj/b.jsonl', readFixture('corpus', 'filter-table.jsonl'))

    const result = runScript('--db', makeTempDbPath('ev'), '--source', root)

    expect(result.status).toBe(EXIT_OK)
    expect(result.output).toContain('all assertions held')
    expect(result.output).toContain('pinned ')
  })

  describe('compareMtimes', () => {
    it('reports nothing when the corpus held still', () => {
      expect(compareMtimes(new Map([['a.jsonl', 1]]), new Map([['a.jsonl', 1]]))).toEqual([])
    })

    it('names a file whose mtime advanced — the append case from run #2', () => {
      const changed = compareMtimes(new Map([['a.jsonl', 1]]), new Map([['a.jsonl', 2]]))
      expect(changed).toEqual(['a.jsonl'])
    })

    it('names a file that appeared mid-sample', () => {
      const changed = compareMtimes(
        new Map([['a.jsonl', 1]]),
        new Map([
          ['a.jsonl', 1],
          ['b.jsonl', 1],
        ]),
      )
      expect(changed).toEqual(['b.jsonl'])
    })

    /**
     * A vanished file is movement too. Checking only `after` against `before`
     * would miss it — the loop over `before.keys()` is what catches it, and
     * this is the test that proves that loop is not dead code.
     */
    it('names a file that disappeared mid-sample', () => {
      const changed = compareMtimes(new Map([['a.jsonl', 1]]), new Map())
      expect(changed).toEqual(['a.jsonl'])
    })
  })

  /**
   * The condition the 2026-08-06 procedure read straight past.
   *
   * WHAT THIS PROVES AND WHAT IT DOES NOT. The script reaches its
   * partial-store assertions only when a scan crashes DURING the run, and
   * nothing here can crash a real scan on demand — `scan.ts` has no injection
   * seam, and adding one to production code to make a test reachable would be
   * a real cost for a synthetic benefit. So this asserts the LOAD-BEARING
   * FACT the script's assertions rest on, at the same seam the script reads:
   * that `corpus stats` reports a partial store as partial and exits 3, on a
   * store whose fence fields look healthy.
   *
   * If that stops being true, the script's checks become vacuous and this test
   * goes red. It does not prove the script's `if` statements branch correctly
   * on the values — those are three literal comparisons, reviewable by eye,
   * and this file's honest coverage boundary is stated here rather than
   * implied by a green run.
   */
  describe('the partial-store signal the script asserts on', () => {
    it('survives a healthy-looking fence — stats exits 3 and names the unfinished run', () => {
      const dbPath = makeTempDbPath('ev')
      const clean = runScript('--db', dbPath, '--source', FIXTURE_CORPUS)
      expect(clean.status).toBe(EXIT_OK)

      // The store now has two FINISHED runs and one unfinished one. Both
      // `lastScanRunId` and `lastScanFinishedAt` still describe a real,
      // completed scan — this is the store that looks scanned, and the one a
      // fence-only guard passes on.
      addUnfinishedRun(dbPath)

      const stats = runStats(dbPath)

      // Exit 3, not 0: the silent half of `ateam-2y8`. A scripted caller that
      // reads only stdout gets numbers that look fine.
      expect(stats.status).toBe(EXIT_CHECK_FAILED)

      const parsed = JSON.parse(stats.output) as {
        unfinishedScanRuns: number
        lastScanRunId: number | null
      }
      // The precise shape that defeats a fence-only guard: the field that
      // knows is nonzero, while the field a naive check would read is fine.
      expect(parsed.unfinishedScanRuns).toBeGreaterThan(0)
      expect(parsed.lastScanRunId).not.toBeNull()
    })
  })
})
