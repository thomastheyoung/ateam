import { EXIT_CHECK_FAILED, EXIT_FATAL, EXIT_OK } from '../domain/errors.ts'
import type { FirstRunOutcome } from './first-run.ts'

/**
 * Maps a `FirstRunOutcome` to the process exit code — RULING 5.
 *
 *  - `no-revision` / `invalid-claims` -> `EXIT_FATAL` (1). Both are "our own
 *    store contains something an invariant we control says should not exist":
 *    `no-revision` means `fingerprint extract` was never run (the CLI throws
 *    `FatalError('our-schema-violation')`-shaped guidance pointing at it, same
 *    zone-2 posture `errors.ts` describes for a Zod failure on our own JSON);
 *    `invalid-claims` means a claim in the store fails `validateClaim`, which
 *    is a bug in the extractor that wrote it, not a disagreement between two
 *    independently-computed artifacts.
 *  - `run-invalid` / `refs-failed` -> `EXIT_CHECK_FAILED` (3). Both are
 *    RECONCILIATION failures between two artifacts that each parsed fine on
 *    their own (the claim, and the prompt store) but disagree — same shape as
 *    `corpus verify`'s exit 3 (`errors.ts`'s own doc comment on
 *    `EXIT_CHECK_FAILED`: "the harness ran to completion... and the corpus
 *    still disagrees"). A CI script branches on 1 vs 3 to tell "this is a bug"
 *    from "re-extract and try again" — collapsing the two onto one code would
 *    destroy that distinction for every caller.
 *  - `rendered` -> `EXIT_OK` (0), regardless of pass or whether
 *    `--verify-refs` was requested at all (`refChecks === undefined` is a
 *    legal, successful "not asked").
 */
export function firstRunExitCode(outcome: FirstRunOutcome): number {
  switch (outcome.kind) {
    case 'no-revision':
    case 'invalid-claims':
      return EXIT_FATAL
    case 'run-invalid':
    case 'refs-failed':
      return EXIT_CHECK_FAILED
    case 'rendered':
      return EXIT_OK
  }
}
