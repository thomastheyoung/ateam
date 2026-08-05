import { execFile } from 'node:child_process'

/**
 * The single subprocess choke point for the LLM layer.
 *
 * `eslint.config.js` restricts `node:child_process` (and its dynamic-import
 * escape hatch) everywhere else in `src/`, so this file is the only place
 * that restriction is lifted.
 *
 * BE PRECISE ABOUT WHAT IS AND IS NOT ENFORCED, because the difference is
 * exactly the sort of thing a charter comment is tempted to overstate.
 * MECHANICAL, checked by eslint:
 *   - every other file under `src/` cannot import `node:child_process` at
 *     all, so no other module can acquire a "run an arbitrary command" power
 *     directly. `execFile('rm', ['-rf', ...])` reachable from a module that
 *     handles corpus text would defeat `corpus/fs.ts`'s read-only guarantee
 *     just as completely as a stray `writeFileSync` would (see
 *     src/corpus/fs.ts:10-11: "a module that never imports `node:fs` cannot
 *     write, move, or delete anything, by construction rather than by
 *     discipline") — this file closes the same class of hole for subprocess
 *     execution.
 * CONVENTIONAL, and therefore a review obligation rather than a guarantee:
 *   - that this file stays narrow. The override is a blanket
 *     `no-restricted-imports: off`, so nothing stops this module from growing
 *     a second export, or a `shell: true` call, or a helper that composes a
 *     command string. Nothing enforces the ARGV-array-only, no-shell,
 *     input-on-stdin discipline below except this paragraph and the reviewer
 *     reading it. Keep this module a dumb pipe: it decides nothing about
 *     retries, parsing, or logging, and it should never grow to.
 */

/**
 * How the command's callback fired, beyond the raw exit code. `execFile`
 * collapses at least three distinct situations into "the callback got an
 * `error` object with partial output attached", and a caller that cannot
 * tell them apart draws the wrong conclusion from every one of them:
 *
 *   - `'exited'` — the process ran to completion (or was killed by a signal
 *     `execFile` was not asked to send, in which case `code` may still be
 *     unreliable — see `runCommand`'s doc comment on `killed`).
 *   - `'timed-out'` — killed by us for exceeding `timeoutMs`. `stdout` is
 *     whatever had been buffered at the moment of the kill, not a real
 *     response — a caller reading it as one would see truncated JSON and
 *     reasonably (and wrongly) conclude the model returned malformed output.
 *   - `'output-truncated'` — the child wrote more than `maxBuffer` bytes.
 *     Node kills it and still calls back with an `error`, but this is a
 *     DIFFERENT failure from a timeout: the process was going to finish, we
 *     just refused to keep buffering. `stdout` is truncated, not absent, and
 *     it must not be parsed as if it were the whole response.
 *
 * One discriminant rather than two booleans (`timedOut` + `truncated`) so a
 * caller is forced through an exhaustive `switch` instead of being able to
 * check one flag, forget the other, and silently fall into the "normal exit
 * with weird output" case for whichever one it forgot.
 */
export type CommandOutcome = 'exited' | 'timed-out' | 'output-truncated'

/** What came back from a spawned command. */
export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
  readonly outcome: CommandOutcome
}

/**
 * Runs `argv[0]` with `argv.slice(1)` as arguments, writes `input` to its
 * stdin and closes it, and resolves once the process exits or is killed for
 * running past `timeoutMs`.
 *
 * ARGV ARRAY, NEVER A SHELL STRING. `execFile` (as opposed to `exec`) passes
 * `argv` straight to the OS's process-creation syscall — no shell parses it,
 * `shell: true` is never set, and there is no string interpolation step for
 * an attacker-controlled value to escape. This is what makes a prompt
 * containing backticks or `$(...)` or `; rm -rf ~` structurally inert: those
 * are shell metacharacters, and with no shell in the loop there is nothing to
 * interpret them. Do not add a `shell: true` option here, and do not add a
 * sibling function that builds a command string — that would silently
 * reintroduce the hole this function exists to close.
 *
 * `input` GOES ON STDIN, NEVER IN `argv`. This is a PRIVACY requirement, not
 * a convenience: the caller passes private corpus text, and `argv` is visible
 * in the process table to any local process via `ps` (or `/proc`) for as
 * long as the child runs — stdin is not. Argv also has an OS-level length
 * limit (`E2BIG`) that a multi-KB prompt can plausibly hit; stdin has none
 * that matters here.
 *
 * A non-zero exit code is NOT thrown as an exception — it comes back in
 * `code`. This module does not decide what is retryable; the caller does.
 * (Measured fact motivating this: `claude -p` returns exit 0 WITH an error
 * payload when the CLI is not logged in, so exit code alone is not a health
 * signal a choke point this narrow could evaluate correctly anyway.)
 *
 * THROWS SYNCHRONOUSLY, not via a rejected promise, when `argv` is empty.
 * That is deliberate: an empty `argv` is a caller bug (a malformed call
 * site), not a runtime failure of the command that was supposed to run, and
 * `RangeError` is how this codebase's other constructors signal "you called
 * me wrong" (cf. `invariant` in `domain/errors.ts`, which throws rather than
 * returning a rejected anything). The cost is real and worth stating: a
 * caller that only attaches `.catch()` to the returned promise will NOT see
 * this — `runCommand(argv, input, ms).catch(h)` never reaches `h` for an
 * empty `argv`, because the throw happens before any promise exists to
 * attach to. Call sites must use `await` inside `try`/`catch` (which every
 * caller in this codebase already does, per the house error-handling
 * convention), not bare `.catch()` chaining.
 */
export function runCommand(
  argv: readonly string[],
  input: string,
  timeoutMs: number,
): Promise<CommandResult> {
  const [command, ...args] = argv
  if (command === undefined) {
    throw new RangeError('runCommand: argv must have at least one element (the binary).')
  }

  return new Promise((resolvePromise) => {
    const child = execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        // A classification response is bounded (CLASSIFICATION_MAX_TOKENS in
        // schema.ts is small); 64 MiB is not sized to that; it is sized to
        // "large enough that a well-behaved child never hits it, small enough
        // that a runaway child cannot hold unbounded memory open". Node kills
        // the child on overflow and still invokes the callback with an
        // `error` — surfaced below as `outcome: 'output-truncated'`, not a
        // normal exit, because `stdout` at that point is a prefix, not a
        // response.
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        // execFile's `timeout` sends SIGTERM and still calls back with
        // partial stdout rather than rejecting — see CommandOutcome's doc
        // comment. `killed === true` alone is what Node sets on a timeout
        // kill; the signal string is NOT pinned here on purpose; an earlier
        // version also required `signal === 'SIGTERM'`, but that only holds
        // because SIGTERM is the current default `killSignal` — a future
        // caller passing a different `killSignal` (not exposed by this
        // function today, but the option exists on `execFile`) would silently
        // stop being detected by a signal-pinned check. Note the residual gap
        // this still cannot see: a child that traps or ignores the kill
        // signal keeps running past `timeoutMs` with `killed` never set to
        // true by Node — this function has no way to distinguish that from a
        // slow-but-live process, and does not try to.
        const killed =
          error !== null &&
          typeof error === 'object' &&
          'killed' in error &&
          (error as { killed?: boolean }).killed === true

        const rawCode = error === null ? null : (error as { code?: unknown }).code

        // maxBuffer overflow reports a distinct string code rather than
        // setting `killed` — Node's own source names it
        // ERR_CHILD_PROCESS_STDIO_MAXBUFFER. Checked before the generic
        // string-code fallback below so it gets its own outcome instead of
        // being lumped in with "did not exit cleanly".
        const outputTruncated = rawCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'

        const outcome: CommandOutcome = killed
          ? 'timed-out'
          : outputTruncated
            ? 'output-truncated'
            : 'exited'

        // A non-zero exit surfaces through `error.code` (the child's exit
        // code) rather than the callback failing to receive stdout/stderr —
        // execFile still hands both back. `error.code` can also be a string
        // (e.g. 'ENOENT' when the binary does not exist, or the maxBuffer
        // code above), which is not a process exit code at all; treat
        // anything non-numeric as -1 so the caller sees "did not exit
        // cleanly" rather than a wrong number.
        const code = typeof rawCode === 'number' ? rawCode : error === null ? 0 : -1

        resolvePromise({ stdout, stderr, code, outcome })
      },
    )

    // The child's own stdin: write the prompt, then close so the process
    // sees EOF and can proceed past a blocking read. `end()` both writes and
    // closes in one call.
    //
    // AN 'error' LISTENER IS MANDATORY HERE, not optional hardening. If the
    // child exits (or otherwise closes its read end) before a large `input`
    // finishes draining into it, the stdin stream emits 'error' with EPIPE.
    // A Writable with no 'error' listener throws that as an UNCAUGHT
    // EXCEPTION — verified on this machine (Node v24.19.0): an 8MB write to
    // `node -e 'process.exit(0)'`'s stdin killed the PARENT process, and
    // because the crash happens outside the executor, `resolvePromise` above
    // never runs — the returned promise simply never settles, so the
    // caller's `withRetry` never gets a chance to retry. This is not a rare
    // edge case for this codebase's actual traffic: the doc comment above
    // argues for stdin BECAUSE prompts are multi-KB, and `claude -p` exits
    // immediately on a bad flag or missing auth, so the longer the prompt the
    // MORE likely the write is still in flight when the child exits.
    //
    // Swallowing the error (rather than rethrowing or logging) is correct
    // specifically because the `execFile` callback above still fires with the
    // child's real exit code and whatever output it produced before closing
    // its end — an EPIPE here does not lose information the callback would
    // otherwise have delivered. Do not "fix" this into a rethrow; that
    // reintroduces the crash this comment exists to prevent.
    //
    // The listener MUST be attached BEFORE `end()`. `end()` can begin writing
    // synchronously, so registering afterwards leaves a window in which the
    // stream is already writing with no handler — and an EPIPE landing in that
    // window is still an uncaught exception. This ordering is the whole fix;
    // the comment above is not.
    child.stdin?.on('error', () => {
      // Deliberately empty. See above: the execFile callback carries the real
      // outcome, so there is nothing to report here and nothing to lose.
    })
    child.stdin?.end(input, 'utf8')
  })
}
