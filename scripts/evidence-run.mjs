#!/usr/bin/env node
/**
 * The M0 evidence run — criteria 1 and 3, executed as assertions rather than
 * as a checklist.
 *
 * WHY THIS IS A SCRIPT AND NOT A RUNBOOK (`ateam-atn`). On 2026-08-06 an ad
 * hoc version of this procedure printed "RESCAN: stats byte-identical" while
 * BOTH scans had crashed at the same point. It compared two identical PARTIAL
 * loads and called it determinism. A crash that is deterministic is not
 * determinism.
 *
 * The failure was not in the CLI. `corpus stats` already exits
 * `EXIT_CHECK_FAILED` (3) on a partial store and stamps `unfinishedScanRuns`
 * into `--json` (`ateam-2y8`, `src/cli/corpus.ts`). The failure was entirely
 * OUTSIDE the binary, in a procedure that read stdout and ignored the exit
 * code. So the remedy is a committed script whose assertions are reviewable
 * and cannot silently drift — a checklist step can be skipped and leave no
 * trace, an assertion cannot.
 *
 * WHY BYTE-IDENTITY IS THE WEAKEST OF THE THREE CHECKS, and must run last.
 * Byte-identity is a STRONGER match when both runs fail the same way than
 * when both succeed: a crash truncates at a deterministic point, while a
 * healthy corpus drifts continuously (Claude Code writes to
 * `~/.claude/projects` while this runs). The comparison is most confident
 * exactly when it is most wrong. Everything below exists to establish that
 * there are two REAL, DISTINCT, COMPLETE scans before their bytes are allowed
 * to mean anything.
 *
 * THE THREE FIELDS ARE NOT REDUNDANT, and a guard written against any one of
 * them alone passes on the store that is most misleading. See
 * `CorpusStats.unfinishedScanRuns` in `src/store/types.ts` for the full
 * argument; in brief:
 *
 *   - `lastScanRunId === null`  -> no scan has EVER finished.
 *   - `unfinishedScanRuns > 0`  -> some scan started and DIED. A store can
 *     have an old finished run (healthy-looking id, healthy-looking
 *     timestamp) sitting over rows half-overwritten by a newer crashed one.
 *   - `lastScanRunId` UNCHANGED between two dumps -> no scan ran BETWEEN
 *     them, so a byte comparison is diffing one state against itself. This is
 *     the same fence `corpus verify`'s check 8 uses, borrowed deliberately.
 *
 * `lastScanFinishedAt` is never a fence here. `finishRun` stamps millisecond
 * resolution, so two runs completing inside the same millisecond share it —
 * unreachable on the real corpus, routine on the near-empty stores a dry run
 * uses, i.e. broken exactly where it would get exercised.
 *
 * SCOPE. This script asserts criteria 1 and 3b. It does NOT draw the label
 * sample (criterion 3a's byte-identical redraw) — that is `label sample`'s
 * own path and `ateam-eiv`'s next step, gated on this exiting 0.
 *
 * USAGE
 *   node scripts/evidence-run.mjs --db data/evidence.db [--full] [--source <path>]
 *
 * EXIT CODES mirror the CLI's own vocabulary (`src/domain/errors.ts`) so a
 * caller does not have to learn two:
 *   0  every assertion held; the run is admissible as evidence
 *   1  the script itself broke (spawn failure, unparseable JSON)
 *   2  usage error
 *   3  an assertion failed; the run is NOT evidence
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI = resolve(REPO_ROOT, 'src', 'cli', 'index.ts')

const EXIT_OK = 0
const EXIT_FATAL = 1
const EXIT_USAGE = 2
const EXIT_CHECK_FAILED = 3

/**
 * The snapshot assertions, as a PURE FUNCTION over two parsed `corpus stats
 * --json` dumps and their exit codes.
 *
 * WHY THIS IS EXTRACTED RATHER THAN INLINED, which is the whole reason it is
 * exported. Every check below is observable only on an input the happy path
 * cannot construct. A clean two-scan run always produces distinct run ids and
 * `unfinishedScanRuns === 0`, so on that input a correct fence and a fence
 * replaced by the literal `false` emit BYTE-IDENTICAL output — a mutant of the
 * central check survives every assertion an end-to-end test can make, because
 * the state it catches never occurs when things work. Verified: it did survive,
 * before this was extracted.
 *
 * A driver that spawns real scans therefore cannot test the thing this script
 * exists to do. Taking two snapshots as plain data lets the tests hand it the
 * 2026-08-06 store directly — two dumps of one crashed state — which is the
 * only input on which these checks say anything at all.
 *
 * Returns `{ failures, lines }` rather than printing, so the caller owns
 * output and the tests read verdicts instead of scraping a terminal.
 */
export function assertSnapshots({
  scan1Status,
  scan2Status,
  stats1Status,
  stats2Status,
  stats1,
  stats2,
}) {
  const failures = []
  const lines = []

  const fail = (check, detail) => {
    failures.push({ check, detail })
    lines.push({ verdict: 'FAIL', check, detail })
  }
  const pass = (check, detail) => {
    lines.push({ verdict: 'ok', check, detail })
  }

  const exitCheck = (label, status) => {
    if (status !== EXIT_OK) {
      fail(label, `exited ${String(status)} — the load did not complete`)
    } else {
      pass(label)
    }
  }

  exitCheck('scan 1 exits 0', scan1Status)
  exitCheck('stats 1 exits 0', stats1Status)
  exitCheck('scan 2 exits 0', scan2Status)
  exitCheck('stats 2 exits 0', stats2Status)

  for (const [n, stats] of [
    ['1', stats1],
    ['2', stats2],
  ]) {
    if (stats.unfinishedScanRuns !== 0) {
      fail(
        `stats ${n} unfinishedScanRuns === 0`,
        `${String(stats.unfinishedScanRuns)} scan run(s) started and never finished`,
      )
    } else {
      pass(`stats ${n} unfinishedScanRuns === 0`)
    }

    if (stats.lastScanRunId === null) {
      fail(`stats ${n} lastScanRunId non-null`, 'no scan has ever completed against this store')
    } else {
      pass(`stats ${n} lastScanRunId non-null`, `run ${String(stats.lastScanRunId)}`)
    }
  }

  /**
   * THE FENCE. Two dumps of one scan state prove nothing — `corpus verify`
   * check 8's rule, applied to the procedure instead of the code. If scan 2
   * silently no-opped or died before `finishRun`, every content field would
   * match perfectly and the byte comparison would "pass" having compared a
   * store against itself. That is the 2026-08-06 failure exactly.
   */
  if (stats1.lastScanRunId !== null && stats2.lastScanRunId !== null) {
    if (stats1.lastScanRunId === stats2.lastScanRunId) {
      fail(
        'lastScanRunId differs between runs',
        `both dumps report run ${String(stats1.lastScanRunId)} — no scan ran between them`,
      )
    } else {
      pass(
        'lastScanRunId differs between runs',
        `${String(stats1.lastScanRunId)} then ${String(stats2.lastScanRunId)}`,
      )
    }
  }

  /**
   * Only now do the bytes mean anything. Compared field by field so a mismatch
   * names what moved. The two run-identity fields are EXPECTED to differ —
   * they identify the run, not its contents — and were asserted above, which
   * is the only place they carry meaning.
   */
  const RUN_IDENTITY_FIELDS = new Set(['lastScanRunId', 'lastScanFinishedAt'])
  const drifted = []
  for (const key of Object.keys(stats1)) {
    if (RUN_IDENTITY_FIELDS.has(key)) continue
    const a = JSON.stringify(stats1[key])
    const b = JSON.stringify(stats2[key])
    if (a !== b) drifted.push({ key, a, b })
  }

  if (drifted.length > 0) {
    for (const { key, a, b } of drifted) {
      fail(`${key} identical across runs`, `${a} then ${b}`)
    }
  } else {
    pass('every content field identical across runs')
  }

  return { failures, lines, drifted }
}

/**
 * A snapshot of every `.jsonl` mtime under `root`, as `path -> mtimeMs`.
 *
 * Separated from the comparison so `corpusIsSettled` can be tested by handing
 * it two synthetic snapshots — the same reason `assertSnapshots` is extracted.
 * A settle check that can only be exercised by racing a real filesystem is a
 * check nobody can prove works.
 */
export function snapshotMtimes(root, walk = defaultWalk) {
  const snapshot = new Map()
  for (const path of walk(root)) {
    try {
      snapshot.set(path, statSync(path).mtimeMs)
    } catch {
      // A file that vanished between listing and stat is itself movement, and
      // `compareMtimes` sees its absence from one side. Skipping is correct.
    }
  }
  return snapshot
}

/** Paths present in exactly one snapshot, or whose mtime moved. */
export function compareMtimes(before, after) {
  const changed = []
  for (const [path, mtime] of after) {
    if (!before.has(path) || before.get(path) !== mtime) changed.push(path)
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.push(path)
  }
  return changed
}

function defaultWalk(root) {
  const found = []
  const visit = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.name.endsWith('.jsonl')) found.push(path)
    }
  }
  visit(root)
  return found
}

/**
 * Whether the corpus held still across a short sample.
 *
 * `sleepMs` is a busy wait rather than a timer because this script is
 * synchronous throughout — `execFileSync`, `statSync` — and introducing an
 * async boundary here for two seconds would restructure the whole driver for
 * no gain.
 */
export function corpusIsSettled(root, sampleMs = 2000, walk = defaultWalk) {
  const before = snapshotMtimes(root, walk)
  const until = Date.now() + sampleMs
  while (Date.now() < until) {
    /* deliberate busy wait; see doc comment */
  }
  const after = snapshotMtimes(root, walk)
  const changed = compareMtimes(before, after)
  return { settled: changed.length === 0, changed }
}

/** Rendering is the caller's job; `assertSnapshots` returns verdicts as data. */
function render(lines) {
  for (const { verdict, check, detail } of lines) {
    if (verdict === 'FAIL') {
      process.stdout.write(`  FAIL  ${check}\n        ${detail}\n`)
    } else {
      process.stdout.write(`  ok    ${check}${detail ? ` — ${detail}` : ''}\n`)
    }
  }
}

/**
 * Run the CLI and return `{ status, stdout }` WITHOUT throwing on non-zero.
 *
 * `execFileSync` is used rather than a shell pipeline on purpose: a pipeline
 * reports the exit status of its LAST stage, so `ateam corpus stats --json |
 * head` exits 0 even when `stats` exited 3. That is the same class of bug this
 * whole script exists to prevent, and it is easy to reintroduce by "just
 * piping to jq" — hence no shell anywhere in this file.
 */
function runCli(args) {
  try {
    const stdout = execFileSync('node', ['--experimental-strip-types', CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    return { status: 0, stdout }
  } catch (err) {
    if (typeof err.status !== 'number') {
      process.stderr.write(`evidence-run: could not spawn the CLI: ${String(err.message)}\n`)
      process.exit(EXIT_FATAL)
    }
    return { status: err.status, stdout: typeof err.stdout === 'string' ? err.stdout : '' }
  }
}

const DEFAULT_SETTLE_MS = 2000

function parseArgs(argv) {
  let db
  let source
  let full = false
  let settleMs = DEFAULT_SETTLE_MS
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--full') full = true
    else if (arg === '--db') {
      db = argv[i + 1]
      i += 1
    } else if (arg === '--source') {
      source = argv[i + 1]
      i += 1
    } else if (arg === '--settle-ms') {
      settleMs = Number(argv[i + 1])
      i += 1
      if (!Number.isFinite(settleMs) || settleMs < 0) {
        process.stderr.write('evidence-run: --settle-ms must be a non-negative number\n')
        process.exit(EXIT_USAGE)
      }
    } else {
      process.stderr.write(`evidence-run: unexpected argument ${arg}\n`)
      process.exit(EXIT_USAGE)
    }
  }
  if (!db) {
    process.stderr.write('evidence-run: --db is required\n')
    process.exit(EXIT_USAGE)
  }
  return { db, source, full, settleMs }
}

/**
 * The driver. Guarded so the module can be imported for its `assertSnapshots`
 * export without scanning anything — see that function's doc comment for why
 * the checks are only testable when driven with synthetic snapshot pairs.
 */
function main(argv) {
  const { db, source, full, settleMs } = parseArgs(argv)

  /**
   * A FRESH store is mandatory, not a convenience.
   *
   * `unfinishedScanRuns` is deliberately NOT self-healing: nothing clears the
   * NULL `finished_at` rows a crash leaves behind, because deciding that a
   * later run fully overwrote an earlier one's damage is not something the
   * store can actually establish (a crashed `--full` run leaves depth-3/5 rows
   * a later default-depth scan never revisits). So a store that has EVER
   * crashed can never again produce an admissible evidence run, and scanning
   * into one would fail the assertions in a way that looks like a fresh
   * failure. Refusing up front names the real cause. This is `ateam-8ml`'s
   * remedy, taken as a procedure rather than as a feature.
   */
  if (existsSync(resolve(REPO_ROOT, db))) {
    process.stderr.write(
      `evidence-run: ${db} already exists.\n\n` +
        'The evidence run requires a store that has never been scanned. A store\n' +
        'that crashed once carries its unfinished scan_runs rows forever\n' +
        '(CorpusStats.unfinishedScanRuns is deliberately not self-healing), so\n' +
        'every later run against it is inadmissible regardless of how it goes.\n\n' +
        'Point --db at a new path.\n',
    )
    return EXIT_USAGE
  }

  const scanArgs = ['corpus', 'scan', '--db', db]
  if (full) scanArgs.push('--full')
  if (source) scanArgs.push('--source', source)
  const statsArgs = ['corpus', 'stats', '--db', db, '--json']

  process.stdout.write(`evidence-run: ${db}${full ? ' --full' : ''}\n\n`)

  const parseStats = (raw, which) => {
    try {
      return JSON.parse(raw.stdout)
    } catch {
      process.stderr.write(`evidence-run: stats ${which} did not emit parseable JSON\n`)
      process.exit(EXIT_FATAL)
    }
  }

  /**
   * REFUSE TO START IF THE CORPUS IS MOVING.
   *
   * Added after run #2 (2026-08-06) burned a full `--full` scan pair and then
   * failed criterion 3b because four transcripts across three projects were
   * appended to mid-run — including the session orchestrating the run itself.
   * Every drifted field moved consistently with 9 appended user records, so
   * the instrument was correct and the input was moving; the run was simply
   * not evidence.
   *
   * Two samples ~2s apart, because one is not enough: a single mtime scan
   * cannot distinguish "a session wrote 90 seconds ago and has now stopped"
   * from "a session is writing right now". Sampling twice and comparing is
   * what makes the difference observable.
   *
   * Checked BEFORE scanning rather than after, because the cost asymmetry is
   * severe: detecting this up front costs two seconds, detecting it afterwards
   * costs two full-corpus scans and leaves an operator reading a drift report
   * that looks like a defect. The prior operator note said "no active Claude
   * Code session", which reads as "close the one you are in" — the real rule
   * is no sessions ANYWHERE on the machine, and a person cannot reliably check
   * that by memory.
   */
  const corpusRoot = source ?? resolve(homedir(), '.claude', 'projects')
  // `--settle-ms 0` skips the wait. Tests pass it so the end-to-end cases do
  // not each pay two seconds; an operator has no reason to, and the default
  // stands at the value the real check needs.
  const settleCheck = corpusIsSettled(corpusRoot, settleMs)
  if (!settleCheck.settled) {
    process.stderr.write(
      `evidence-run: the corpus is being written to right now.\n\n` +
        `${String(settleCheck.changed.length)} file(s) changed during a 2-second sample:\n` +
        settleCheck.changed.map((path) => `  ${path}\n`).join('') +
        '\nA scan pair taken over a moving corpus fails criterion 3b for a reason\n' +
        'that is not a defect. Quit Claude Code in EVERY project — not just this\n' +
        'one — and re-run. Verify with:\n\n' +
        "  find ~/.claude/projects -name '*.jsonl' -newermt '-2 minutes' | wc -l\n",
    )
    return EXIT_USAGE
  }

  process.stdout.write('scan 1\n')
  const scan1 = runCli(scanArgs)
  const stats1Raw = runCli(statsArgs)
  const stats1 = parseStats(stats1Raw, '1')

  // Criterion 3b: "corpus scan run twice produces identical row counts".
  process.stdout.write('\nscan 2\n')
  const scan2 = runCli(scanArgs)
  const stats2Raw = runCli(statsArgs)
  const stats2 = parseStats(stats2Raw, '2')

  const { failures, lines, drifted } = assertSnapshots({
    scan1Status: scan1.status,
    scan2Status: scan2.status,
    stats1Status: stats1Raw.status,
    stats2Status: stats2Raw.status,
    stats1,
    stats2,
  })

  process.stdout.write('\nassertions\n')
  render(lines)

  if (drifted.length > 0) {
    process.stdout.write(
      '\n  NOTE: the corpus grows while this runs. If the drifted fields are all\n' +
        '  file/session counts moving UP by a small amount, a live Claude Code\n' +
        '  session wrote to ~/.claude/projects mid-run. Re-run from a plain\n' +
        '  terminal with no active session rather than reinterpreting this.\n',
    )
  }

  /**
   * Criterion 1 is REPORTED, never asserted. The spec requires agreement with
   * a `find` run executed AT THE SAME TIME; a count hardcoded here would be
   * stale the day after it was written — the corpus measured 2493 files on
   * 2026-08-03 and 2863 three days later. An assertion against a moving number
   * fails for the wrong reason, which is the same family of defect as one that
   * passes for the wrong reason.
   */
  process.stdout.write('\ncriterion 1 — compare against an independent find, run NOW\n')
  process.stdout.write(`  filesSeen           ${String(stats2.filesSeen)}\n`)
  process.stdout.write(`  filesParsed         ${String(stats2.filesParsed)}\n`)
  process.stdout.write(`  filesParsedDepth1   ${String(stats2.filesParsedDepth1)}\n`)
  process.stdout.write(`  sessions            ${String(stats2.sessions)}\n`)
  process.stdout.write(`  projects            ${String(stats2.projects)}\n`)
  process.stdout.write(
    '\n  find ~/.claude/projects -name "*.jsonl" | wc -l                # vs filesSeen\n' +
      '  find ~/.claude/projects -maxdepth 2 -name "*.jsonl" | wc -l    # vs filesParsedDepth1\n' +
      '  Criterion 1 wants agreement within 1%.\n',
  )

  process.stdout.write('\n')
  if (failures.length > 0) {
    process.stdout.write(
      `evidence-run: ${String(failures.length)} assertion(s) failed. This run is NOT evidence.\n`,
    )
    return EXIT_CHECK_FAILED
  }
  process.stdout.write('evidence-run: all assertions held. Admissible as evidence.\n')
  return EXIT_OK
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
