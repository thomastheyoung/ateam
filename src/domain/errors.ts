/**
 * Error strategy: two zones, with the boundary expressed in types rather than
 * convention.
 *
 * ZONE 1 — corpus data is untrusted, so surprises are VALUES. A corrupt line,
 * an unknown record type, a missing leaf: each becomes a `ScanAnomaly` in the
 * scan stream. `scanCorpus` throws nothing for data problems. Downstream code
 * physically cannot catch a corpus exception because none is thrown, so it has
 * to consume anomalies — which is exactly why `corpus stats` can report them.
 *
 * ZONE 2 — our data is trusted, so violations are FATAL. A hash mismatch on a
 * fingerprint revision or a Zod failure on our own JSON means an invariant we
 * control has broken, and continuing would produce quietly wrong output.
 *
 * The whole policy reduces to one rule an agent can apply without thinking:
 * `safeParse` for corpus bytes, `parse` for our bytes.
 */

export type FatalCode =
  /** SQLite integrity: hash mismatch, foreign key failure, pragma failure. */
  | 'store-corruption'
  /** A migration failed to apply. */
  | 'migration-failure'
  /** A CoW revision read back with a payload hash that does not match. */
  | 'revision-integrity'
  /** Zod `.parse()` failed on data we wrote — a payload, a label file, config. */
  | 'our-schema-violation'
  /** Corpus root missing, database unwritable, permissions. */
  | 'io-failure'
  /** Classifier retries and escalation exhausted past the failure budget. */
  | 'llm-exhausted'
  /** A required invariant was violated in a way that indicates a bug. */
  | 'invariant-violation'

/**
 * Propagates uncaught to `cli/main`, which prints `code: message` and exits 1.
 * No other module catches it — catching a `FatalError` to continue is always
 * wrong, because it means proceeding with data known to be broken.
 */
export class FatalError extends Error {
  readonly code: FatalCode

  constructor(code: FatalCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = 'FatalError'
    this.code = code
  }
}

/** Narrowing helper, since `instanceof` across module boundaries is enough here. */
export function isFatalError(error: unknown): error is FatalError {
  return error instanceof FatalError
}

/**
 * Asserts an invariant we control. Use for conditions that indicate a bug
 * rather than bad input — a corpus surprise is an anomaly, not an assertion
 * failure.
 */
export function invariant(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new FatalError('invariant-violation', message)
  }
}

/**
 * Exit codes. `2` for usage rather than `1` so a caller can distinguish
 * "you invoked this wrongly" from "it ran and failed".
 */
export const EXIT_OK = 0
export const EXIT_FATAL = 1
export const EXIT_USAGE = 2

/**
 * `corpus verify` found a real disagreement — a THIRD outcome, distinct from
 * both codes above. `2` means "you invoked this wrongly" and `1` means "it
 * ran and failed" (this file's own framing, immediately above); a failed
 * verify check is neither. The harness ran to completion, every input was
 * well-formed, and the corpus still disagrees with the code — that is the
 * result `corpus verify` exists to detect (docs/protocols/report-scoring.md:66,
 * "exits non-zero", not "exits 1"). Reusing `EXIT_FATAL` would make a genuine
 * SQLite corruption indistinguishable, on exit code alone, from a
 * human-prompt rate that measured 9% instead of the expected [2%, 8%] band —
 * one is "something broke", the other is "the corpus disagrees", and a CI
 * script branching on exit code needs to tell them apart. Reusing
 * `EXIT_USAGE` is plainly wrong: nothing about a failed check is a malformed
 * invocation.
 */
export const EXIT_CHECK_FAILED = 3
