import { describe, expect, it } from 'vitest'
import { runCommand } from '../../src/llm/subprocess.ts'

/**
 * `src/llm/subprocess.ts` is the one module allowed to spawn a subprocess,
 * and until this file it had no test at all — it could have been deleted and
 * the suite would still have gone green. Both C1 (an unhandled EPIPE killing
 * the parent) and C2 (`maxBuffer` overflow misreported as a normal exit)
 * were real, verified defects that a single targeted test each would have
 * caught before merge.
 *
 * This does NOT violate the "no test spawns a subprocess" discipline
 * `tests/setup.ts:99-110` states for `fetch` and the classifier tests apply
 * via an injected `runCommand` fake. That discipline exists so a test of
 * CODE ABOVE the choke point cannot accidentally reach the network or a real
 * corpus. `subprocess.ts` IS the choke point — it cannot be tested by faking
 * itself, the same way `corpus/fs.ts` is exercised directly rather than
 * through a fake filesystem. Precedent: `tests/integration/privacy-guard.
 * test.ts` already spawns `node scripts/privacy-guard.mjs` and is named
 * explicitly in `eslint.config.js`'s exemption list for exactly this reason.
 *
 * Every child here is `node -e '<script>'` — hermetic, touches no corpus,
 * no network, and needs nothing beyond the Node binary already running this
 * suite.
 */

describe('runCommand', () => {
  it('round-trips stdout, stderr, and a zero exit code on the happy path', async () => {
    const result = await runCommand(
      ['node', '-e', "process.stdout.write('out'); process.stderr.write('err')"],
      '',
      5000,
    )
    expect(result.stdout).toBe('out')
    expect(result.stderr).toBe('err')
    expect(result.code).toBe(0)
    expect(result.outcome).toBe('exited')
  })

  it('delivers input on the stdin of the child — the core privacy claim', async () => {
    // Echoes whatever it reads on stdin straight back to stdout.
    const result = await runCommand(
      ['node', '-e', 'process.stdin.on("data", (d) => process.stdout.write(d))'],
      'private corpus text, verbatim',
      5000,
    )
    expect(result.stdout).toBe('private corpus text, verbatim')
  })

  it('never places input in argv — the other half of the privacy claim', async () => {
    // Node exposes the full argv (including what execFile passed) via
    // process.argv. If `input` ever leaked into argv, it would show up here.
    const secret = 'sk-should-never-appear-in-process-table'
    const result = await runCommand(
      ['node', '-e', 'process.stdout.write(JSON.stringify(process.argv))'],
      secret,
      5000,
    )
    expect(result.stdout).not.toContain(secret)
  })

  it('reports a non-zero exit code without flagging it as timed out or truncated', async () => {
    const result = await runCommand(['node', '-e', 'process.exit(3)'], '', 5000)
    expect(result.code).toBe(3)
    expect(result.outcome).toBe('exited')
  })

  it('flags a slow child as timed-out rather than returning partial stdout as if real', async () => {
    const result = await runCommand(
      ['node', '-e', "process.stdout.write('partial'); setTimeout(() => process.exit(0), 5000)"],
      '',
      200,
    )
    expect(result.outcome).toBe('timed-out')
    // The partial write is real bytes on the wire, not fabricated — the
    // POINT is that `outcome` tells the caller not to trust it as a
    // complete response, not that the field is emptied out.
    expect(result.stdout).toBe('partial')
  }, 10000)

  it('flags a maxBuffer overflow as output-truncated, not a normal exit', async () => {
    // Writes a fixed 1MB buffer on an interval rather than growing/repeating
    // a string each iteration — the latter (tried first) makes the CHILD's
    // own V8 heap blow up and SIGABRT after several seconds, which reaches
    // `runCommand`'s timeout/OOM path instead of exercising maxBuffer at all.
    // A pre-allocated Buffer written on a 1ms interval crosses runCommand's
    // 64MB maxBuffer in well under a second with no extra allocation, so the
    // maxBuffer kill — not the timeout, not a child crash — is what fires.
    // `timeoutMs` is generous (10s) so the maxBuffer kill always wins that
    // race; a tight timeout here would make the two outcomes indistinguishable
    // by which one happens to fire first.
    const result = await runCommand(
      [
        'node',
        '-e',
        'const chunk = Buffer.alloc(1024 * 1024, 0x78); setInterval(() => process.stdout.write(chunk), 1)',
      ],
      '',
      10_000,
    )
    expect(result.outcome).toBe('output-truncated')
  }, 15000)

  it('reports a missing binary through the string-error-code branch', async () => {
    const result = await runCommand(['this-binary-does-not-exist-anywhere'], '', 5000)
    expect(result.code).toBe(-1)
    expect(result.outcome).toBe('exited')
  })

  it('resolves rather than crashing the parent when a large input meets an immediately-exiting child', async () => {
    // The C1 regression: without an 'error' listener on the stdin Writable, a
    // large write to a child that has already exited emits EPIPE with no
    // handler, which Node throws as an UNCAUGHT EXCEPTION in the PARENT.
    //
    // ASSERTING ONLY THAT THIS RESOLVES IS NOT ENOUGH, and that is not a
    // hypothetical: an earlier version of this test did exactly that, reported
    // 9/9 GREEN, and the EPIPE was still escaping the whole time — Vitest
    // surfaced it separately as "Unhandled Errors ... 1 error" with its own
    // warning that this "might cause false positive tests". The crash happens
    // asynchronously, AFTER the execFile callback has already resolved the
    // promise, so the awaited value is correct either way and the assertions
    // below cannot see the difference.
    //
    // So the uncaught exception is captured directly. `process.on(
    // 'uncaughtException')` takes precedence over Vitest's own handler while
    // it is attached, which both makes the assertion possible and keeps the
    // failure inside this test rather than as a run-level error someone reads
    // past.
    const uncaught: unknown[] = []
    const capture = (error: unknown): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', capture)
    try {
      const bigInput = 'x'.repeat(8 * 1024 * 1024) // 8MB, matching the measured repro
      const result = await runCommand(['node', '-e', 'process.exit(0)'], bigInput, 5000)
      expect(result.code).toBe(0)
      expect(result.outcome).toBe('exited')

      // The EPIPE fires on a later tick than the execFile callback, so yield
      // before asserting or this passes by simply not having waited for it.
      await new Promise((r) => setTimeout(r, 100))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', capture)
    }
  })

  it('throws a synchronous RangeError for an empty argv', () => {
    expect(() => runCommand([], '', 5000)).toThrow(RangeError)
  })
})
