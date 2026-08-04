import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Mechanizes the two "never"s in docs/specs/m0-corpus-seed-fingerprint.md:
 * no test reads ~/.claude/projects, and no test calls the Anthropic API.
 *
 * Both are enforced rather than promised, because both failure modes are
 * silent on the author's machine — the corpus is right there, and a real API
 * key is in the environment. A test that accidentally depends on either would
 * pass locally while reading private data or spending money.
 *
 * EVERYTHING HERE RUNS AT MODULE SCOPE, DELIBERATELY. Vitest evaluates
 * `setupFiles` before it imports test modules, but `beforeAll` callbacks run
 * *after* that import. So a module-scope constant in a test or source file —
 *
 *     const CORPUS_ROOT = join(homedir(), '.claude', 'projects')
 *
 * which is the natural way to write it, and what src/corpus/ needs — would
 * capture the REAL home directory if this setup were wrapped in `beforeAll`.
 * That was the original bug: the guard was bypassed silently and the test
 * suite still passed green. Do not move this into a hook.
 */

/** Deliberately unusable. Exported so tests assert on the constant, not a copy. */
export const TEST_API_KEY = 'test-key-must-never-be-used'

export class NetworkForbiddenError extends Error {
  constructor(detail: string) {
    super(
      `Test attempted a network call (${detail}). The classifier sits behind an interface with a recorded-fixture implementation; use createFixtureClassifier.`,
    )
    this.name = 'NetworkForbiddenError'
  }
}

export class CorpusAccessError extends Error {
  constructor(path: string) {
    super(
      `Test attempted to open the real corpus (${path}). Tests run against fixtures/ only — see tests/helpers/fixtures.ts.`,
    )
    this.name = 'CorpusAccessError'
  }
}

/**
 * The real corpus path, captured BEFORE HOME is redirected, so the guard below
 * knows what to refuse. Exported so the isolation test can prove the guard
 * fires without having to reconstruct the path itself.
 */
export const REAL_CORPUS_ROOT = join(process.env.HOME ?? '~', '.claude', 'projects')

// Point HOME at an empty temp dir. Anything resolving `~/.claude/projects`
// finds nothing rather than the author's real 1.2GB of history.
const sandboxHome = fs.mkdtempSync(join(tmpdir(), 'ateam-test-home-'))
process.env.HOME = sandboxHome
process.env.USERPROFILE = sandboxHome

/**
 * Runtime guard on the real corpus path, layered under the HOME redirect.
 *
 * The redirect handles code that resolves `~` at call time. This handles the
 * case it cannot: a module that captured the real path before setup ran, or
 * one that hardcodes it. Wrapping the read entry points means an actual access
 * throws rather than silently succeeding — which matters because the failure
 * being prevented (reading, or worse writing, the author's live history) has
 * no undo.
 */
function guardCorpusReads(): void {
  const wrapped = ['readFileSync', 'openSync', 'readdirSync', 'createReadStream'] as const
  for (const name of wrapped) {
    const original = fs[name] as (...args: readonly unknown[]) => unknown
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
    ;(fs as any)[name] = (...args: readonly unknown[]): unknown => {
      const target = args[0]
      if (typeof target === 'string' && target.startsWith(REAL_CORPUS_ROOT)) {
        throw new CorpusAccessError(target)
      }
      return original(...args)
    }
  }
}

guardCorpusReads()

/** The sandbox HOME, so tests can assert against it rather than re-deriving it. */
export const SANDBOX_HOME = sandboxHome

// A real key in the environment would otherwise let an accidental live call
// succeed. Replace it with a value that cannot authenticate.
process.env.ANTHROPIC_API_KEY = TEST_API_KEY

// Fail loudly on any network attempt rather than letting it succeed. The error
// names the destination so a stray call is diagnosable from the message alone.
//
// This closes the common path, not every path: a client that captures `fetch`
// at construction time still holds the original if it was constructed before
// this file ran. Module-scope execution is what makes that window small.
globalThis.fetch = (input: Parameters<typeof fetch>[0]): Promise<Response> => {
  let destination: string
  if (typeof input === 'string') {
    destination = input
  } else if (input instanceof URL) {
    destination = input.href
  } else {
    destination = input.url
  }
  return Promise.reject(new NetworkForbiddenError(destination))
}
