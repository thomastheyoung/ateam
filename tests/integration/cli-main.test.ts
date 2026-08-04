import { describe, expect, it, vi } from 'vitest'
import { main } from '../../src/cli/index.ts'
import { EXIT_FATAL, EXIT_USAGE } from '../../src/domain/errors.ts'
import { makeTempDbPath } from '../helpers/tmp.ts'

/**
 * Exercises the exported `main()` DIRECTLY, in-process — no subprocess, since
 * `tests/setup.ts`'s HOME sandbox and fetch guard would not apply to one.
 *
 * `main([])` -> 2 is CI's own assertion (`.github/workflows/verify.yml`'s
 * "Built CLI starts" step, which runs the BUILT `dist/cli/index.js`). Pinning
 * it here too means a regression is caught by `pnpm test`, long before a
 * build and a separate CI step would surface it.
 */

function captureStreams(): {
  readonly stderr: () => string
  readonly stdout: () => string
  readonly restore: () => void
} {
  const stderrChunks: string[] = []
  const stdoutChunks: string[] = []
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(String(chunk))
      return true
    })
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(String(chunk))
      return true
    })
  return {
    stderr: () => stderrChunks.join(''),
    stdout: () => stdoutChunks.join(''),
    restore: () => {
      stderrSpy.mockRestore()
      stdoutSpy.mockRestore()
    },
  }
}

describe('main: bare and malformed invocations return EXIT_USAGE', () => {
  it('main([]) -> 2 — the CI-asserted bare invocation', async () => {
    const streams = captureStreams()
    try {
      await expect(main([])).resolves.toBe(EXIT_USAGE)
    } finally {
      streams.restore()
    }
  })

  it("main(['bogus']) -> 2", async () => {
    const streams = captureStreams()
    try {
      await expect(main(['bogus'])).resolves.toBe(EXIT_USAGE)
    } finally {
      streams.restore()
    }
  })

  it("main(['corpus']) with no subcommand -> 2", async () => {
    const streams = captureStreams()
    try {
      await expect(main(['corpus'])).resolves.toBe(EXIT_USAGE)
    } finally {
      streams.restore()
    }
  })

  it("main(['corpus','scan','--since','garbage']) -> 2, the regression test for the exit-code design", async () => {
    // THE REGRESSION TEST FOR THE WHOLE EXIT-CODE DESIGN: `parseScanArgs`
    // validates `--since` BEFORE any store opens (app/args.ts's own doc
    // comment). If validation ever drifts back inside the generator — i.e.
    // `scanCorpus`'s own `shouldParse` invariant catching it instead — this
    // flips to 1, because by then a database would already be open.
    const streams = captureStreams()
    try {
      const code = await main(['corpus', 'scan', '--since', 'garbage', '--db', makeTempDbPath()])
      expect(code).toBe(EXIT_USAGE)
    } finally {
      streams.restore()
    }
  })
})

describe('main: a well-formed but failing invocation returns EXIT_FATAL', () => {
  it("main(['corpus','scan','--source','<nonexistent>']) -> 1, with io-failure on stderr", async () => {
    // Pins the deliberate 1-vs-2 boundary: a malformed FLAG is exit 2, a
    // well-formed path that happens not to exist is exit 1 (errors.ts:66-72).
    const streams = captureStreams()
    try {
      const code = await main([
        'corpus',
        'scan',
        '--source',
        '/nonexistent/ateam-cli-main-test-root',
        '--db',
        makeTempDbPath(),
      ])
      expect(code).toBe(EXIT_FATAL)
      expect(streams.stderr()).toContain('io-failure')
    } finally {
      streams.restore()
    }
  })
})
