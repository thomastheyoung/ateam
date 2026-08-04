import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeTempFile } from '../helpers/tmp.ts'

/**
 * The privacy guard is the only thing standing between three weeks of private
 * prompts and a public repository, and it is the one failure in M0 with no
 * undo. So its logic is tested rather than trusted.
 *
 * Both directions matter equally. A guard that misses a leak is useless; a
 * guard that fires on its own documentation gets disabled, which is worse than
 * not having one — it manufactures the belief that something was checked.
 */

const GUARD = resolve(import.meta.dirname, '..', '..', 'scripts', 'privacy-guard.mjs')

interface GuardResult {
  readonly blocked: boolean
  readonly output: string
}

function runGuard(...paths: readonly string[]): GuardResult {
  try {
    const output = execFileSync('node', [GUARD, ...paths], { encoding: 'utf8', stdio: 'pipe' })
    return { blocked: false, output }
  } catch (error) {
    const shaped = error as { stderr?: string; stdout?: string }
    return { blocked: true, output: `${shaped.stderr ?? ''}${shaped.stdout ?? ''}` }
  }
}

/** Writes a file into a temp dir and returns its path. */
function tempFile(name: string, contents: string): string {
  return writeTempFile(name, contents, 'guard')
}

describe('privacy guard', () => {
  describe('blocks', () => {
    it('an Anthropic API key', () => {
      const path = tempFile('config.ts', 'const key = "sk-ant-api03-AbCdEfGhIjKlMnOpQr"\n')
      const result = runGuard(path)
      expect(result.blocked).toBe(true)
      expect(result.output).toContain('API key')
    })

    it('a record body carrying a real home path alongside transcript keys', () => {
      // A transcript line pasted into source. The rule requires a co-occurring
      // transcript key, so a docstring showing the record SHAPE does not trip
      // it — see the "allows" block below. That false positive matters as much
      // as a miss, because it pushes an agent toward --no-verify.
      const path = tempFile(
        'paste.ts',
        'const r = {"cwd":"/Users/someone/local/x","sessionId":"abc","type":"user"}\n',
      )
      const result = runGuard(path)
      expect(result.blocked).toBe(true)
      expect(result.output).toContain('transcript keys')
    })

    it('prompt text with no cwd at all', () => {
      // The corpus's actual payload is prompt text, which need not carry a
      // path. Matching only on `cwd` left the main thing unguarded.
      const path = tempFile(
        'dump.md',
        '{"parentUuid":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","message":{"role":"user","content":"private"}}\n',
      )
      const result = runGuard(path)
      expect(result.blocked).toBe(true)
      expect(result.output).toContain('transcript record')
    })

    it('an API key even when the file carries a path exemption', () => {
      // Exemptions are per-rule. A blanket opt-out would let one comment
      // disable checks it was never meant to touch.
      const path = tempFile(
        'cfg.ts',
        '// privacy-guard:allow-real-path — docs\nconst k = "sk-ant-api03-AAAAAAAAAAAAAAAA"\n',
      )
      expect(runGuard(path).output).toContain('API key')
    })
  })

  describe('allows', () => {
    it('a documentation example naming the corpus path', () => {
      // This case is not hypothetical: the path appears in ADR-0001 quoting
      // the evidence of a real defect, and a naive grep would have refused the
      // commit that introduced the guard itself.
      const path = tempFile(
        'notes.md',
        'The corpus lives at /Users/tlj/.claude/projects and is read-only.\n',
      )
      expect(runGuard(path).blocked).toBe(false)
    })

    it('source code that discusses the encoded project-directory format', () => {
      const path = tempFile(
        'ids.ts',
        '/** e.g. `-Users-tlj-local-ateam` */\nexport type P = string\n',
      )
      expect(runGuard(path).blocked).toBe(false)
    })
  })

  describe('fixture namespace', () => {
    /** Fixtures are matched by path segment, so they must live under fixtures/. */
    function fixtureFile(name: string, contents: string): string {
      return writeTempFile(`fixtures/corpus/${name}`, contents, 'guard-repo')
    }

    it('rejects a UUID outside the synthetic namespace', () => {
      // The realistic leak: hand-building a fixture by copying a real record,
      // which is exactly when the temptation arises.
      const path = fixtureFile(
        'leak.jsonl',
        '{"uuid":"c5fff792-5459-4a59-b276-1269a444cec3","type":"user"}\n',
      )
      const result = runGuard(path)
      expect(result.blocked).toBe(true)
      expect(result.output).toContain('00000000-')
    })

    it('accepts a synthetic UUID', () => {
      const path = fixtureFile(
        'ok.jsonl',
        '{"uuid":"00000000-0000-0000-0000-000000000001","type":"user"}\n',
      )
      expect(runGuard(path).blocked).toBe(false)
    })

    it('rejects a cwd outside /home/fixture', () => {
      const path = fixtureFile('bad-cwd.jsonl', '{"cwd":"/Users/real/project","type":"user"}\n')
      expect(runGuard(path).blocked).toBe(true)
    })
  })

  it('reports every violation at once rather than stopping at the first', () => {
    // A guard that reports one problem per run turns a cleanup into N commits.
    const a = tempFile('a.ts', 'const k = "sk-ant-api03-AAAAAAAAAAAAAAAA"\n')
    const b = tempFile('b.ts', 'const k = "sk-ant-api03-BBBBBBBBBBBBBBBB"\n')
    const result = runGuard(a, b)
    expect(result.blocked).toBe(true)
    expect(result.output).toContain('a.ts')
    expect(result.output).toContain('b.ts')
  })

  it('does not report a file it could not read as clean', () => {
    // "I could not look" is not "clean". An earlier version swallowed every
    // read error and exited 0, so a typo'd path reported safe.
    expect(runGuard('/nope/does/not/exist.ts').blocked).toBe(true)
  })
})
