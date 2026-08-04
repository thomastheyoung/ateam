import { describe, expect, it, vi } from 'vitest'
import {
  computeBackoffMs,
  exceedsFailureBudget,
  isRetryableStatus,
  mapWithConcurrency,
  RetryExhaustedError,
  withRetry,
} from '../../src/llm/retry.ts'

describe('isRetryableStatus', () => {
  it('treats 429 and 529 as retryable', () => {
    expect(isRetryableStatus(429)).toBe(true)
    expect(isRetryableStatus(529)).toBe(true)
  })

  it('treats everything else, including undefined, as not retryable', () => {
    expect(isRetryableStatus(400)).toBe(false)
    expect(isRetryableStatus(401)).toBe(false)
    expect(isRetryableStatus(500)).toBe(false)
    expect(isRetryableStatus(undefined)).toBe(false)
  })
})

describe('computeBackoffMs', () => {
  it('grows exponentially with attempt number, before jitter', () => {
    // random() pinned to 1 so the jitter multiplier is a no-op and the
    // exponential growth is directly observable.
    const random = () => 1
    const options = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 100_000 }
    expect(computeBackoffMs(0, options, random)).toBe(100)
    expect(computeBackoffMs(1, options, random)).toBe(200)
    expect(computeBackoffMs(2, options, random)).toBe(400)
    expect(computeBackoffMs(3, options, random)).toBe(800)
  })

  it('caps at maxDelayMs regardless of attempt', () => {
    const random = () => 1
    const options = { maxAttempts: 20, baseDelayMs: 1000, maxDelayMs: 5000 }
    expect(computeBackoffMs(10, options, random)).toBe(5000)
  })

  it('scales linearly with the injected random source (full jitter)', () => {
    // Full jitter multiplies the capped exponential by a uniform [0,1) draw,
    // so it must range across the entire window rather than a fixed floor —
    // that is precisely what desynchronizes concurrent retries. Pin random()
    // to two different values and confirm both land inside [0, capped].
    const options = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 100_000 }
    expect(computeBackoffMs(2, options, () => 0)).toBe(0)
    expect(computeBackoffMs(2, options, () => 0.5)).toBe(2000)
  })
})

describe('withRetry', () => {
  it('returns the first successful result without retrying', async () => {
    const fn = vi.fn().mockResolvedValue('ok')
    const result = await withRetry(fn, () => true, { sleep: () => Promise.resolve() })
    expect(result).toBe('ok')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('retries retryable errors up to maxAttempts, then throws RetryExhaustedError', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('429'))
    const sleeps: number[] = []
    await expect(
      withRetry(fn, () => true, {
        maxAttempts: 3,
        baseDelayMs: 10,
        maxDelayMs: 100,
        random: () => 1,
        sleep: (ms) => {
          sleeps.push(ms)
          return Promise.resolve()
        },
      }),
    ).rejects.toThrow(RetryExhaustedError)
    expect(fn).toHaveBeenCalledTimes(3)
    // Two sleeps between three attempts, not three.
    expect(sleeps).toHaveLength(2)
  })

  it('does not retry when shouldRetry returns false', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('400 bad request'))
    await expect(withRetry(fn, () => false, { sleep: () => Promise.resolve() })).rejects.toThrow(
      RetryExhaustedError,
    )
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('succeeds on a later attempt after transient failures', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('529')).mockResolvedValueOnce('recovered')
    const result = await withRetry(fn, () => true, { sleep: () => Promise.resolve() })
    expect(result).toBe('recovered')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('wraps the final error as the cause of RetryExhaustedError', async () => {
    const cause = new Error('529 overloaded')
    const fn = vi.fn().mockRejectedValue(cause)
    try {
      await withRetry(fn, () => true, { maxAttempts: 1, sleep: () => Promise.resolve() })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(RetryExhaustedError)
      expect((error as RetryExhaustedError).cause).toBe(cause)
      expect((error as RetryExhaustedError).attempts).toBe(1)
    }
  })
})

describe('mapWithConcurrency', () => {
  it('preserves input order regardless of completion order', async () => {
    const delays = [30, 10, 20]
    const results = await mapWithConcurrency([0, 1, 2], 3, async (item) => {
      await new Promise((resolve) => setTimeout(resolve, delays[item]))
      return item
    })
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : undefined))).toEqual([0, 1, 2])
  })

  it('never exceeds the concurrency limit', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const items = Array.from({ length: 10 }, (_, i) => i)
    await mapWithConcurrency(items, 3, async (item) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return item
    })
    expect(maxInFlight).toBeLessThanOrEqual(3)
  })

  it('captures per-item rejection without failing the whole batch', async () => {
    const results = await mapWithConcurrency([1, 2, 3], 2, (item) => {
      if (item === 2) return Promise.reject(new Error('item 2 failed'))
      return Promise.resolve(item * 10)
    })
    expect(results[0]).toEqual({ status: 'fulfilled', value: 10 })
    expect(results[1]?.status).toBe('rejected')
    expect(results[2]).toEqual({ status: 'fulfilled', value: 30 })
  })

  it('handles an empty item list', async () => {
    const results = await mapWithConcurrency([], 4, () => Promise.resolve('unreachable'))
    expect(results).toEqual([])
  })

  it('clamps concurrency to at least 1', async () => {
    const results = await mapWithConcurrency([1], 0, (item) => Promise.resolve(item))
    expect(results).toEqual([{ status: 'fulfilled', value: 1 }])
  })
})

describe('exceedsFailureBudget', () => {
  it('is within budget at exactly the threshold', () => {
    // 5/100 = 0.05, not > 0.05 — the boundary is exclusive.
    expect(exceedsFailureBudget(5, 100, 0.05)).toBe(false)
  })

  it('exceeds budget just over the threshold', () => {
    expect(exceedsFailureBudget(6, 100, 0.05)).toBe(true)
  })

  it('treats zero total as within budget rather than NaN', () => {
    expect(exceedsFailureBudget(0, 0, 0.05)).toBe(false)
  })

  it('flags total failure', () => {
    expect(exceedsFailureBudget(10, 10, 0.05)).toBe(true)
  })
})
