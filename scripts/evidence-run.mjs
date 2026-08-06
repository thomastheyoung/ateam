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
 * Pins the file set before scanning and scans that set twice, so the machine
 * does NOT have to be idle — see the pin block in `main` for why demanding a
 * quiet corpus was both unsatisfiable and the wrong measurement.
 *
 * EXIT CODES mirror the CLI's own vocabulary (`src/domain/errors.ts`) so a
 * caller does not have to learn two:
 *   0  every assertion held; the run is admissible as evidence
 *   1  the script itself broke (spawn failure, unparseable JSON)
 *   2  usage error
 *   3  an assertion failed; the run is NOT evidence
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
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
   * names what moved.
   *
   * TWO CLASSES OF FIELD ARE EXCLUDED, for different reasons, and conflating
   * them is how this check would start failing for things it was never asking
   * about.
   *
   * RUN IDENTITY (`lastScanRunId`, `lastScanFinishedAt`) identifies the run,
   * not its contents, and is EXPECTED to differ — it was asserted above, which
   * is the only place it carries meaning.
   *
   * INVENTORY (`filesSeen`, and `filesSeenToParsedRatio` which is derived from
   * it as `filesSeen / filesParsed`) counts every file the WALK found,
   * deliberately ungated by the manifest: criterion 1 compares `filesSeen`
   * against an independent `find` that sees everything, so gating discovery to
   * fix 3b would break 1. On a live machine a new transcript can appear between
   * the two scans and `filesSeen` moves by one — observed, 2908 then 2909 —
   * which says the corpus grew, not that the scanner is nondeterministic.
   * Criterion 3b asks for identical ROW counts from parsed content, and that is
   * what the pin makes answerable.
   */
  const RUN_IDENTITY_FIELDS = new Set(['lastScanRunId', 'lastScanFinishedAt'])
  const INVENTORY_FIELDS = new Set(['filesSeen', 'filesSeenToParsedRatio'])
  const drifted = []
  const inventoryDrift = []
  for (const key of Object.keys(stats1)) {
    if (RUN_IDENTITY_FIELDS.has(key)) continue
    const a = JSON.stringify(stats1[key])
    const b = JSON.stringify(stats2[key])
    if (a === b) continue
    if (INVENTORY_FIELDS.has(key)) inventoryDrift.push({ key, a, b })
    else drifted.push({ key, a, b })
  }

  if (drifted.length > 0) {
    for (const { key, a, b } of drifted) {
      fail(`${key} identical across runs`, `${a} then ${b}`)
    }
  } else {
    pass('every parsed-content field identical across runs')
  }

  // REPORTED, never silently dropped. An excluded field that moves is exactly
  // the criterion 1 signal an operator is about to check against `find`, and
  // "the corpus grew by one file mid-run" is worth seeing when they do.
  for (const { key, a, b } of inventoryDrift) {
    pass(`${key} moved (inventory, not parsed content)`, `${a} then ${b}`)
  }

  return { failures, lines, drifted, inventoryDrift }
}

/**
 * A snapshot of every `.jsonl` mtime under `root`, as `path -> mtimeMs`.
 *
 * Separated from the comparison so the pin/re-check pair can be tested by
 * handing it two synthetic snapshots — the same reason `assertSnapshots` is
 * extracted. A drift check that can only be exercised by racing a real
 * filesystem is a check nobody can prove works.
 */
/** A file's current byte length, or 0 if it vanished between listing and stat. */
export function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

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

function parseArgs(argv) {
  let db
  let source
  let full = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--full') full = true
    else if (arg === '--db') {
      db = argv[i + 1]
      i += 1
    } else if (arg === '--source') {
      source = argv[i + 1]
      i += 1
    } else {
      process.stderr.write(`evidence-run: unexpected argument ${arg}\n`)
      process.exit(EXIT_USAGE)
    }
  }
  if (!db) {
    process.stderr.write('evidence-run: --db is required\n')
    process.exit(EXIT_USAGE)
  }
  return { db, source, full }
}

/**
 * The driver. Guarded so the module can be imported for its `assertSnapshots`
 * export without scanning anything — see that function's doc comment for why
 * the checks are only testable when driven with synthetic snapshot pairs.
 */
function main(argv) {
  const { db, source, full } = parseArgs(argv)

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
   * PIN THE INPUT INSTEAD OF DEMANDING A QUIET MACHINE.
   *
   * The earlier version of this script refused to start whenever any `.jsonl`
   * under the corpus root was being written. That was correct about the hazard
   * and wrong about the remedy: `~/.claude/projects` is written to whenever
   * Claude Code runs ANYWHERE on the machine, which is continuously, and which
   * is the entire reason this corpus is worth analysing. A precondition nobody
   * can satisfy is not a guard — it is a blocker that gets bypassed, and a
   * bypassed guard is worse than none because it manufactures the belief that
   * something was checked.
   *
   * It also measured the wrong thing. Criterion 3b asks that "corpus scan run
   * twice produces identical row counts" — a determinism property of the
   * SCANNER over a FIXED INPUT. Two scans of different inputs say nothing about
   * the scanner, which is exactly why run #2's drift was not a defect. So the
   * input is fixed rather than the world stopped: capture the file set now,
   * scan that set twice, and report anything that moved as excluded from the
   * comparison rather than silently dropping it.
   */
  const corpusRoot = source ? resolve(REPO_ROOT, source) : resolve(homedir(), '.claude', 'projects')
  const pinnedBefore = snapshotMtimes(corpusRoot)
  if (pinnedBefore.size === 0) {
    process.stderr.write(`evidence-run: no .jsonl files found under ${corpusRoot}\n`)
    return EXIT_USAGE
  }
  // `<path>\t<byte length>`. The LENGTH is what closes the residual case:
  // pinning paths alone still lets a file that GREW between the two scans be
  // read at two lengths, which is what the first pinned run on the real corpus
  // hit — five drifting fields fell to one, and the one left was this.
  const manifestPath = resolve(REPO_ROOT, `${db}.manifest`)
  writeFileSync(
    manifestPath,
    [...pinnedBefore.keys()]
      .sort()
      .map((path) => `${path}\t${String(sizeOf(path))}`)
      .join('\n'),
  )
  scanArgs.push('--manifest', manifestPath)
  process.stdout.write(`pinned ${String(pinnedBefore.size)} files\n\n`)

  process.stdout.write('scan 1\n')
  const scan1 = runCli(scanArgs)
  const stats1Raw = runCli(statsArgs)
  const stats1 = parseStats(stats1Raw, '1')

  // Criterion 3b: "corpus scan run twice produces identical row counts".
  process.stdout.write('\nscan 2\n')
  const scan2 = runCli(scanArgs)
  const stats2Raw = runCli(statsArgs)
  const stats2 = parseStats(stats2Raw, '2')

  /**
   * WHAT MOVED WHILE WE SCANNED — reported, never silently swallowed.
   *
   * A pinned file that was appended to between scan 1 and scan 2 is still in
   * the manifest, so both scans read it — at different lengths. Its identity
   * is `(path, size, mtime)`, not path alone, precisely so this is visible: a
   * path-only comparison would call a grown file "the same file" and readmit
   * the drift invisibly, which is worse than the bug being fixed.
   *
   * These files ARE named and counted. A run that quietly excluded them would
   * report a subset as if it were the whole pinned set — the shape of
   * `ateam-2y8`, where a partial store read as authoritative.
   */
  const pinnedAfter = snapshotMtimes(corpusRoot)
  const movedDuringRun = compareMtimes(pinnedBefore, pinnedAfter).filter((path) =>
    pinnedBefore.has(path),
  )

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

  if (movedDuringRun.length > 0) {
    process.stdout.write(
      `\n  ${String(movedDuringRun.length)} pinned file(s) were written to DURING the run:\n` +
        movedDuringRun.map((path) => `    ${path}\n`).join('') +
        '  Both scans read these, at different lengths. If the assertions above\n' +
        '  passed anyway, the drift landed outside what the counts measure; if\n' +
        '  they failed, re-run — these files are why.\n',
    )
  } else if (drifted.length > 0) {
    process.stdout.write(
      '\n  NOTE: no pinned file moved, so this drift is NOT corpus growth. Two\n' +
        '  scans of an identical input disagreeing is the scanner being\n' +
        '  nondeterministic, which is a real criterion 3b failure. Do not re-run\n' +
        '  and hope; this one is a defect.\n',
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
