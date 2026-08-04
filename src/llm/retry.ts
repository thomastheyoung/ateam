/**
 * Retry, backoff, concurrency, and the failure budget.
 *
 * This module has no Anthropic SDK dependency — it operates on plain
 * predicates and promises so it can be unit-tested without a client, and so
 * client.ts and recorded.ts (which never retries — fixtures don't fail
 * transiently) can share only what they actually share.
 */

/** 429 (rate limit), 529 (overloaded), and transport timeouts are retryable. Everything else is not. */
export function isRetryableStatus(status: number | undefined): boolean {
  return status === 429 || status === 529
}

export interface RetryOptions {
  readonly maxAttempts: number
  /** Base delay in ms before the first retry. Doubles each subsequent attempt. */
  readonly baseDelayMs: number
  /** Ceiling on the backoff delay, before jitter is applied. */
  readonly maxDelayMs: number
  /** Injectable for tests; defaults to `Math.random`. */
  readonly random?: () => number
  /** Injectable for tests; defaults to a real `setTimeout`-based sleep. */
  readonly sleep?: (ms: number) => Promise<void>
}

const DEFAULT_RETRY: RetryOptions = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Full jitter: delay = random(0, min(maxDelayMs, base * 2^attempt)).
 *
 * Without jitter, every one of N concurrent requests that hits a 429 at the
 * same moment computes the identical backoff and retries in the same
 * instant — a synchronized wave that immediately re-triggers the rate limit
 * it was backing off from. Full jitter (as opposed to "equal jitter", which
 * keeps a deterministic floor) spreads retries across the whole window,
 * which is what actually de-synchronizes a batch of concurrent classifier
 * calls under load.
 */
export function computeBackoffMs(
  attempt: number,
  options: RetryOptions,
  random: () => number,
): number {
  const exponential = options.baseDelayMs * 2 ** attempt
  const capped = Math.min(exponential, options.maxDelayMs)
  return random() * capped
}

export class RetryExhaustedError extends Error {
  readonly attempts: number
  override readonly cause: unknown

  constructor(attempts: number, cause: unknown) {
    super(`Retry exhausted after ${String(attempts)} attempt(s)`, { cause })
    this.name = 'RetryExhaustedError'
    this.attempts = attempts
    this.cause = cause
  }
}

/**
 * Runs `fn` with exponential backoff and full jitter on errors `shouldRetry`
 * accepts. Throws `RetryExhaustedError` (wrapping the last error) once
 * `maxAttempts` is reached.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean,
  options: Partial<RetryOptions> = {},
): Promise<T> {
  const resolved: RetryOptions = { ...DEFAULT_RETRY, ...options }
  const random = resolved.random ?? Math.random
  const sleep = resolved.sleep ?? realSleep

  let lastError: unknown
  for (let attempt = 0; attempt < resolved.maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (!shouldRetry(error) || attempt === resolved.maxAttempts - 1) {
        break
      }
      const delay = computeBackoffMs(attempt, resolved, random)
      await sleep(delay)
    }
  }
  throw new RetryExhaustedError(resolved.maxAttempts, lastError)
}

/**
 * Runs `items` through `fn` with at most `concurrency` in flight at once.
 * Results preserve input order regardless of completion order. A rejected
 * `fn` call does not cancel its siblings — the caller decides what a
 * per-item failure means (see ClassificationFailure in types.ts); this is
 * plain concurrency control, not error policy.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length) as PromiseSettledResult<R>[]
  let nextIndex = 0

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      const item = items[index] as T
      try {
        const value = await fn(item, index)
        results[index] = { status: 'fulfilled', value }
      } catch (error) {
        results[index] = { status: 'rejected', reason: error }
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

/**
 * Whether a failure count over a total exceeds the budget. `total === 0` is
 * defined as within budget (nothing failed because nothing ran) rather than
 * NaN from a 0/0 division.
 */
export function exceedsFailureBudget(failures: number, total: number, budget: number): boolean {
  if (total === 0) return false
  return failures / total > budget
}
