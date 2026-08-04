#!/usr/bin/env node
/**
 * Blocks private data from being committed.
 *
 * The corpus is three weeks of the author's real prompts and this repo is
 * public. Every other failure in M0 is recoverable; this one is not —
 * retrofitting privacy onto a pushed history does not work. So it is mechanical
 * rather than a rule someone remembers.
 *
 * WHAT IT BLOCKS, and the distinction that makes it usable: private *data*,
 * not the strings that *describe* private data. `/Users/tlj/.claude/projects`
 * appearing in a code sample or an ADR is documentation; the same string
 * inside a committed `.jsonl` is a leak. Without that distinction the guard
 * flags its own design documents, and a guard that cries wolf gets bypassed —
 * which is worse than not having one.
 *
 *   pnpm guard              # staged files (pre-commit)
 *   pnpm guard --all        # every tracked file (CI)
 *   pnpm guard <paths...>   # explicit
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { extname, relative, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')

/**
 * Paths that may never be committed, whatever they contain.
 *
 * Tests receive the path's segments, not a string, so a rule cannot be
 * defeated by how the path happens to be expressed — an absolute path, or one
 * relative to a subdirectory, matches exactly as a repo-relative one does.
 */
const FORBIDDEN_PATHS = [
  {
    test: (segments) => segments.includes('data'),
    why: 'data/ holds the labeled evaluation set, extracted fingerprints and generated reports — all verbatim private prompts',
  },
  {
    test: (segments) => /\.(db|sqlite|sqlite3)(-wal|-shm)?$/.test(segments.at(-1) ?? ''),
    why: 'a database file contains the scanned corpus',
  },
  {
    test: (segments) =>
      (segments.at(-1) ?? '').endsWith('.jsonl') &&
      !segments.includes('fixtures') &&
      !segments.includes('.beads'),
    why: 'JSONL outside fixtures/ is corpus transcript data',
  },
]

/**
 * Content that indicates real corpus data rather than a description of it.
 *
 * Deliberately narrow. Broad patterns here produce false positives on the
 * project's own documentation, and a guard that fires on prose gets disabled.
 */
const FORBIDDEN_CONTENT = [
  {
    id: 'api-key',
    exemptible: false, // a key is never documentation
    pattern: /sk-ant-[A-Za-z0-9_-]{10,}/,
    why: 'an Anthropic API key',
  },
  {
    id: 'real-path',
    exemptible: true,
    // A transcript line, not a mention of one. Requires a co-occurring
    // transcript key so that a docstring or test showing the record SHAPE
    // does not trip it — that false positive would push an agent to
    // --no-verify, which removes every gate rather than one.
    pattern:
      /"cwd"\s*:\s*"\/Users\/[^"]*"[\s\S]{0,400}?"(parentUuid|sessionId|toolUseResult|requestId)"/,
    why: 'a record carrying a real filesystem path alongside transcript keys',
  },
  {
    id: 'transcript-record',
    exemptible: true,
    // The corpus's actual payload is prompt text, and it need not contain a
    // cwd at all. Match the record SHAPE instead: a parentUuid beside a
    // message body appears in transcripts and essentially nowhere else.
    pattern: /"parentUuid"\s*:\s*("[0-9a-f-]{36}"|null)[\s\S]{0,400}?"message"\s*:/,
    why: 'a transcript record — parentUuid beside a message body is corpus content',
  },
  {
    id: 'transcript-record',
    exemptible: true,
    pattern: /"toolUseResult"\s*:/,
    why: 'a transcript record — toolUseResult appears only in corpus content',
  },
]

/**
 * Fixtures must be synthetic. Enforced structurally so that "someone pasted a
 * real record in as a fixture" is impossible rather than merely discouraged —
 * fixtures are hand-built from real shapes, which is exactly the moment the
 * temptation arises.
 */
const FIXTURE_RULES = [
  {
    id: 'fixture-uuid',
    exemptible: true,
    // Any UUID that is not in the 00000000- namespace.
    pattern: /\b(?!00000000-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    why: 'fixture UUIDs must start 00000000- so real records cannot be pasted in',
  },
  {
    id: 'fixture-cwd',
    exemptible: true,
    pattern: /"cwd"\s*:\s*"(?!\/home\/fixture)/,
    why: 'fixture cwd paths must sit under /home/fixture',
  },
]

/**
 * The guard's own test file necessarily contains synthetic examples of every
 * pattern the guard blocks — that is what makes it a test. Excluded by PATH
 * rather than by weakening a rule or adding an exemption, because the API-key
 * rule is deliberately non-exemptible and should stay that way.
 *
 * Deliberately one exact path, not a glob over `tests/`.
 */
const SELF_TEST = 'tests/integration/privacy-guard.test.ts'

/** Files whose content is not scanned — binary, or generated. */
const SKIP_CONTENT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.woff2'])

/**
 * A match may opt out of ONE content rule with an inline marker naming it:
 *
 *   privacy-guard:allow-real-path — documentation example
 *
 * Deliberately per-rule and requiring a reason, so an exemption is a visible,
 * reviewable line in the diff rather than a silent config entry.
 *
 * THE MARKER IS SCOPED TO THE LINES THE MATCH SPANS, not to the whole file.
 * File-wide was the obvious reading and it is wrong in a way that gets worse
 * over time: one marker on line 1 of a fixture would disable the rule for
 * every line ever appended to it afterwards. Verified before this was fixed —
 * a record carrying real prompt text with a sanitized uuid and cwd was blocked
 * without the marker and reported CLEAN with it, which is precisely how a
 * fixture gets extended and precisely the leak no other rule catches.
 *
 * `matchStart`/`matchEnd` are byte offsets into the full text. A rule whose
 * pattern spans lines (the transcript rules use `[\s\S]{0,400}?` to find a
 * `parentUuid` near a `message` key) is exempted only if the marker sits
 * within the span it actually matched.
 */
function allowsRule(text, ruleId, matchStart, matchEnd) {
  const lineStart = text.lastIndexOf('\n', matchStart) + 1
  const lineEndIndex = text.indexOf('\n', matchEnd)
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex
  const span = text.slice(lineStart, lineEnd)
  return new RegExp(`privacy-guard:allow-${ruleId}`).test(span)
}

/**
 * Every match of `pattern` in `text`, with its offsets.
 *
 * All matches, not just the first: with per-match exemptions, stopping at
 * match one would let an exempted line hide an unexempted leak further down.
 */
function allMatches(pattern, text) {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  )
  const found = []
  let match
  while ((match = global.exec(text)) !== null) {
    found.push({ value: match[0], start: match.index, end: match.index + match[0].length })
    // A zero-length match would spin forever.
    if (match[0].length === 0) global.lastIndex += 1
  }
  return found
}

/** Records a violation for each match not exempted on its own line. */
function checkRule(rule, text, relativePath, violations) {
  for (const match of allMatches(rule.pattern, text)) {
    if (rule.exemptible && allowsRule(text, rule.id, match.start, match.end)) continue
    violations.push({
      path: relativePath,
      why: rule.why,
      sample: match.value.slice(0, 60),
    })
    // One report per rule per file is enough to fail the commit; more would
    // bury the signal under a thousand lines for a leaked transcript.
    return
  }
}

/** Path segments, so rules match regardless of how a path is expressed. */
function segmentsOf(path) {
  return path.split(/[\\/]/).filter(Boolean)
}

/** True when any path segment is `fixtures`, wherever the path is rooted. */
function isUnderFixtures(path) {
  return segmentsOf(path).includes('fixtures')
}

function listStaged() {
  const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  return out.split('\n').filter(Boolean)
}

function listTracked() {
  const out = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
  return out.split('\n').filter(Boolean)
}

/**
 * Reads the content that will actually be COMMITTED.
 *
 * In staged mode that is the index, not the worktree. Reading from disk is a
 * real hole rather than a nicety: `git add -p`, or staging a file and then
 * editing it, lets a clean worktree copy pass the guard while the index
 * carries a leak. Verified before this was fixed — the guard reported clean
 * and the commit contained private data.
 */
function readContent(path, fromIndex) {
  if (fromIndex) {
    try {
      return execFileSync('git', ['show', `:${path}`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
      })
    } catch {
      // Not in the index (e.g. an explicit path outside the staged set).
      // Fall through to the worktree rather than reporting clean.
    }
  }

  const absolute = resolve(REPO_ROOT, path)
  if (!statSync(absolute).isFile()) {
    throw new Error(`not a regular file: ${path}`)
  }
  return readFileSync(absolute, 'utf8')
}

function check(paths, fromIndex) {
  const violations = []

  for (const path of paths) {
    const relativePath = relative(REPO_ROOT, resolve(REPO_ROOT, path))
    const segments = segmentsOf(relativePath).filter((s) => s !== '..')

    for (const rule of FORBIDDEN_PATHS) {
      if (rule.test(segments)) {
        violations.push({ path: relativePath, why: rule.why })
      }
    }

    if (SKIP_CONTENT.has(extname(relativePath))) continue
    if (relativePath === SELF_TEST) continue

    // A guard must never treat "I could not look" as "clean". Anything
    // unreadable is a violation, not an absence.
    let text
    try {
      text = readContent(relativePath, fromIndex)
    } catch (error) {
      violations.push({
        path: relativePath,
        why: `could not be read, so it cannot be cleared: ${String(error instanceof Error ? error.message : error)}`,
      })
      continue
    }

    for (const rule of FORBIDDEN_CONTENT) {
      checkRule(rule, text, relativePath, violations)
    }

    // Segment match, not a string prefix. `relative()` from the repo root to a
    // path outside it yields `../../fixtures/...`, and a `startsWith` check
    // would silently skip the synthetic-namespace rules — the most important
    // ones — for any absolute path or any invocation from a subdirectory.
    if (isUnderFixtures(relativePath)) {
      for (const rule of FIXTURE_RULES) {
        // Exemptible, because a fixture may legitimately need a second
        // UUID-shaped field. Without an escape hatch an agent's only option is
        // --no-verify, which removes every gate rather than one.
        checkRule(rule, text, relativePath, violations)
      }
    }
  }

  return violations
}

const args = process.argv.slice(2)
const staged = !args.includes('--all') && args.length === 0
const paths = args.includes('--all') ? listTracked() : args.length > 0 ? args : listStaged()

const violations = check(paths, staged)

if (violations.length > 0) {
  process.stderr.write('\nprivacy guard: refusing to commit private data\n\n')
  for (const violation of violations) {
    process.stderr.write(`  ${violation.path}\n    ${violation.why}\n`)
    if (violation.sample) process.stderr.write(`    found: ${violation.sample}\n`)
    process.stderr.write('\n')
  }
  process.stderr.write(
    'This repo is public and the corpus is private. If a match is a documentation\n' +
      'example rather than real data, add a `privacy-guard:allow-real-path` comment\n' +
      'with a reason — visible in the diff, not hidden in config.\n\n',
  )
  process.exit(1)
}

process.stderr.write(`privacy guard: ${String(paths.length)} file(s) clean\n`)
