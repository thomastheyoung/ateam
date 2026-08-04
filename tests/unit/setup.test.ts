import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { attemptRead, pathExists } from '../helpers/fixtures.ts'
import { CorpusAccessError, REAL_CORPUS_ROOT, SANDBOX_HOME, TEST_API_KEY } from '../setup.ts'

/**
 * Verifies the guarantees in tests/setup.ts rather than assuming them.
 *
 * THE MODULE-SCOPE CONSTANTS BELOW ARE THE POINT. An earlier version of this
 * file resolved homedir() inside each `it()` body — the one timing where the
 * guard is always active — and so passed green while module-scope code in any
 * other file saw the author's real 1.2GB corpus. A guard's test has to
 * exercise the timing that breaks it, not the timing it was written for.
 */
const HOME_AT_IMPORT = homedir()
const CORPUS_AT_IMPORT = join(HOME_AT_IMPORT, '.claude', 'projects')
const CORPUS_VISIBLE_AT_IMPORT = pathExists(CORPUS_AT_IMPORT)

describe('test isolation', () => {
  it('sandboxes HOME before test modules are imported', () => {
    expect(HOME_AT_IMPORT).toBe(SANDBOX_HOME)
    expect(HOME_AT_IMPORT).toContain('ateam-test-home-')
  })

  it('hides the real corpus from import-time code', () => {
    expect(CORPUS_VISIBLE_AT_IMPORT).toBe(false)
  })

  it('still sandboxes HOME inside test bodies', () => {
    expect(homedir()).toBe(SANDBOX_HOME)
  })

  it('rejects any network call', async () => {
    await expect(fetch('https://api.anthropic.com/v1/messages')).rejects.toThrow(
      /Test attempted a network call/,
    )
  })

  it('replaces any real API key in the environment', () => {
    expect(process.env.ANTHROPIC_API_KEY).toBe(TEST_API_KEY)
  })

  // Defence in depth under the HOME redirect: this catches the case ordering
  // cannot, where a module captured or hardcoded the real path.
  it('throws on any read of the real corpus path', () => {
    expect(() => attemptRead(join(REAL_CORPUS_ROOT, 'any-session.jsonl'))).toThrow(
      CorpusAccessError,
    )
  })
})
