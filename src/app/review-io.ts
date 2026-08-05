/**
 * EOF translation for `label review`'s input adapter.
 *
 * `src/cli/review-tty.ts` (owned by another agent) wires `node:readline/promises`
 * so that its `'close'` event (Ctrl-D, or the stream simply ending) aborts an
 * in-flight `rl.question(prompt, { signal })` call, which rejects with an
 * `AbortError` carrying `code: 'ABORT_ERR'`. That is a Node/readline
 * implementation detail, not a concept `src/app/review.ts` should know about —
 * this module is the one seam that translates it into something the use-case
 * layer can reason about: `ReviewAborted`.
 *
 * Why this lives in `src/app/` and not `src/cli/`: `src/cli/**` is excluded
 * from coverage (`vitest.config.ts`), and the translation below is exactly the
 * kind of one-branch mistake that exclusion would hide. Get the narrowing
 * wrong — treat a real I/O failure as "the labeler pressed Ctrl-D" — and a
 * session ends early while LOOKING like a clean exit, with the same shape as
 * the corrupted-EOF-handling bug this module exists to prevent (bd
 * ateam-cim.39, comment 2026-08-05 15:43, defect D1/D2).
 */

/**
 * Sentinel meaning "the input stream closed (EOF / Ctrl-D) while `label
 * review` was waiting on an answer."
 *
 * Not a `FatalError` (`src/domain/errors.ts`): nothing broke. It is not a
 * `UsageError` either: the invocation was fine, the labeler just stopped
 * mid-session, which is an expected way for a long hand-labeling task to end.
 * `src/app/review.ts` catches this specifically and reports a clean exit.
 */
export class ReviewAborted extends Error {
  constructor() {
    super('input stream closed (EOF) while waiting for an answer')
    this.name = 'ReviewAborted'
  }
}

/**
 * Node's `AbortError`, as thrown by `readline`'s `question(prompt, { signal
 * }))` when the supplied `AbortSignal` fires. Node does not export a class for
 * this — callers narrow on the `code` field, the same discipline
 * `isNodeIoError` uses for errno-shaped errors (`src/cli/corpus.ts:266-288`).
 */
function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code: unknown = (error as { code?: unknown }).code
  return code === 'ABORT_ERR'
}

/**
 * Narrow-translate-explicit-rethrow, mirroring `isNodeIoError`'s discipline in
 * `src/cli/corpus.ts:266-288`: check for the ONE shape this function knows how
 * to handle, translate exactly that, and rethrow everything else completely
 * untouched.
 *
 * The rethrow is the point, not an afterthought. `src/cli/review-tty.ts`'s
 * `question()` call can fail for reasons that have nothing to do with EOF — a
 * broken pipe, a bug in our own adapter code raising a plain `TypeError` — and
 * every one of those must surface as itself. If this function instead mapped
 * "anything readline's question() throws" to `ReviewAborted`, a swallowed EIO
 * or a coding mistake would be laundered into "the labeler pressed Ctrl-D":
 * the session would end, `src/app/review.ts` would report a clean exit 0, and
 * the real failure would leave no trace. That is strictly worse than crashing,
 * because it looks like success.
 *
 * Returns `never`: every path either throws `ReviewAborted` or rethrows
 * `error`. There is no value this function could hand back to a caller.
 */
export function translateAskError(error: unknown): never {
  if (isAbortError(error)) {
    throw new ReviewAborted()
  }
  throw error
}
