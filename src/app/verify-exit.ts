import { EXIT_CHECK_FAILED, EXIT_OK } from '../domain/errors.ts'
import type { VerifyReport } from './verify-types.ts'

/**
 * Maps a `VerifyReport` to `corpus verify`'s process exit code.
 *
 * A DECISION, not I/O — pulled out of `src/cli/corpus.ts` specifically so it
 * can be unit-tested directly against hand-built `VerifyReport` literals,
 * rather than only reachable through an in-process CLI run. `src/cli/**` is
 * excluded from coverage (`vitest.config.ts`) and capped at ~100 lines
 * (this file's own module comment on why `src/app/` exists), so the one
 * piece of `corpus verify`'s CLI wiring with actual branching — "which of
 * three exit codes does this report deserve" — belongs here, not there.
 *
 * THREE WAYS TO FAIL, none of them optional:
 *
 *   1. Any check's `status === 'fail'` — the corpus disagrees with the code.
 *   2. Any check's `status === 'indeterminate'` — an UNCOMPUTABLE check is
 *      not a passing check. `runVerify`'s own doc comment on `CheckOutcome`
 *      is explicit that `indeterminate` is a THIRD verdict, not a subspecies
 *      of `pass` — a harness that let every check silently degrade to
 *      "could not tell" and still exited 0 would report a green run for a
 *      corpus it never actually looked at.
 *   3. Non-empty `invalidity`, even when every check reads `pass` — see
 *      `VerifyReport.invalidity`'s own doc comment: "the M0 exit criteria
 *      should never be satisfied by a report whose invalidity array is
 *      non-empty, no matter how many individual checks read pass." Nine
 *      PASSes computed under a voided premise (a reader-version mismatch, an
 *      undetected mid-run mutation) are not evidence, so this function
 *      checks `invalidity` FIRST and unconditionally, before it ever looks
 *      at `checks` — a report that is invalid does not get a second chance
 *      to pass on the strength of its per-check verdicts.
 *
 * All three collapse to the SAME exit code, `EXIT_CHECK_FAILED` — a caller
 * scripting against this CLI needs "trustworthy evidence or not", and none of
 * the three sub-reasons changes what action a caller takes (re-run, inspect,
 * do not close M0). Distinguishing them further is `renderVerify`'s job (the
 * text/JSON report body), not the exit code's.
 */
export function verifyExitCode(report: VerifyReport): number {
  if (report.invalidity.length > 0) {
    return EXIT_CHECK_FAILED
  }
  for (const outcome of Object.values(report.checks)) {
    if (outcome.status === 'fail' || outcome.status === 'indeterminate') {
      return EXIT_CHECK_FAILED
    }
  }
  return EXIT_OK
}
