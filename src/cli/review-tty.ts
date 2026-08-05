/**
 * `label review`'s real terminal adapter — a `ReviewInput` (`src/label/review.ts`)
 * backed by `node:readline` over `process.stdin`/`process.stdout`.
 *
 * BINDING ONLY. This file decides nothing: it does not know what EOF means to
 * a review session, does not classify errors, and does not touch the store.
 * All of that lives in `src/app/review-io.ts`'s `translateAskError` and
 * `src/app/review.ts`'s catch — see those modules' doc comments. `src/cli/**`
 * is excluded from coverage (`vitest.config.ts:11`), which is exactly why the
 * decision-making was pulled out into `src/app/` rather than written here.
 *
 * THE MECHANISM, verified on this machine's Node v24.19.0 (bd ateam-cim.39,
 * comment 2026-08-05 15:43, D2): `rl.question(prompt)` on a stream EOF
 * neither resolves nor rejects — it hangs forever, an unsettled top-level
 * await. The fix is `rl.question(prompt, { signal })` with an `AbortController`
 * aborted from the readline interface's own `'close'` event: that rejects
 * with an `AbortError` (`code: 'ABORT_ERR'`), which `translateAskError` turns
 * into `ReviewAborted`. This is the only mechanism verified to work; do not
 * "simplify" back to a signal-less `question()` call.
 *
 * `node:readline` is unrestricted in `eslint.config.js`; no dependency added.
 */
import { createInterface } from 'node:readline/promises'
import type { ReviewInput } from '../label/review.ts'
import { translateAskError } from '../app/review-io.ts'

export interface TtyReviewInput extends ReviewInput {
  /** Restores terminal echo and releases stdin. Safe to call more than once. */
  close(): void
}

export function createTtyReviewInput(): TtyReviewInput {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ac = new AbortController()
  rl.on('close', () => {
    ac.abort()
  })

  return {
    async ask(promptText: string): Promise<string> {
      try {
        return await rl.question(promptText, { signal: ac.signal })
      } catch (error) {
        translateAskError(error)
      }
    },
    close(): void {
      rl.close()
    },
  }
}
