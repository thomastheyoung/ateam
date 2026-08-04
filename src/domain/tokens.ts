/**
 * Token accounting.
 *
 * Usage is four numbers, never one. Measured over the full corpus:
 *
 *   model              input        output      cache_write     cache_read
 *   claude-opus-4-8    3,170,107    18,955,386  134,667,809     5,765,728,654
 *   claude-opus-5         30,566    11,150,089   64,204,319     4,167,860,540
 *   claude-opus-4-7       28,327     4,057,258   60,295,335       235,699,735
 *
 * Cache reads exceed raw input by roughly 350x. Reporting `input` alone as
 * "tokens consumed" understates the corpus by three orders of magnitude, with
 * nothing to crash — which is why `corpus verify` asserts cacheRead > input as
 * a tripwire, and why this module exists rather than letting each caller do
 * its own arithmetic.
 */

/** The four token counts from an assistant record's `usage` object. */
export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheCreation: number
  readonly cacheRead: number
}

export const ZERO_USAGE: TokenUsage = {
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheCreation: a.cacheCreation + b.cacheCreation,
    cacheRead: a.cacheRead + b.cacheRead,
  }
}

export function sumUsage(items: Iterable<TokenUsage>): TokenUsage {
  let total = ZERO_USAGE
  for (const item of items) total = addUsage(total, item)
  return total
}

/**
 * Per-model billing multipliers, relative to that model's base input rate.
 *
 * These are ratios, not prices. Prices change and are not what the report
 * claims; the ratios are structural properties of how the API bills, and they
 * are what turns four raw counts into one comparable figure.
 */
export interface BillingRates {
  /** Output tokens, relative to input. Opus tier: $25/$5. */
  readonly outputMultiplier: number
  /** Cache writes, relative to input. */
  readonly cacheCreationMultiplier: number
  /** Cache reads, relative to input. */
  readonly cacheReadMultiplier: number
}

/**
 * Bumped whenever the table below changes, and printed on every report, so a
 * figure can always be traced to the weights that produced it.
 */
export const RATES_VERSION = '2026-08-03'

const OPUS_TIER: BillingRates = {
  outputMultiplier: 5, // $25 output / $5 input
  cacheCreationMultiplier: 1.25,
  cacheReadMultiplier: 0.1,
}

/**
 * Every model observed in the corpus is Opus-tier, so the table is currently
 * uniform. It is still a table: the corpus spans model generations, a Sonnet
 * or Haiku entry would have different ratios, and a single hardcoded constant
 * would silently misprice the first non-Opus record.
 */
const RATES_BY_MODEL: Readonly<Record<string, BillingRates>> = {
  'claude-opus-5': OPUS_TIER,
  'claude-opus-4-8': OPUS_TIER,
  'claude-opus-4-7': OPUS_TIER,
  'claude-opus-4-6': OPUS_TIER,
}

/**
 * The fallback for a model not in the table — a future model, or the
 * `<synthetic>` pseudo-model that appears 17 times in the corpus with all-zero
 * usage.
 *
 * Falling back rather than throwing is deliberate: an unknown model must not
 * fail a scan, for the same reason an unknown record type must not. Callers
 * that care can ask `isKnownModel` and report the shortfall.
 */
export const FALLBACK_RATES: BillingRates = OPUS_TIER

export function isKnownModel(model: string): boolean {
  return model in RATES_BY_MODEL
}

export function ratesFor(model: string): BillingRates {
  return RATES_BY_MODEL[model] ?? FALLBACK_RATES
}

/**
 * Billable-equivalent tokens: the four counts collapsed into one number, in
 * units of that model's input tokens.
 *
 * This is the report's canonical figure. It is a *weighted* sum — with cache
 * reads at 350x the raw input volume and billing at 0.1x, an unweighted total
 * would be dominated by the cheapest component and would say nothing useful.
 *
 * The raw four columns stay in the store. This is presentation.
 */
export function billableEquivalent(usage: TokenUsage, model: string): number {
  const rates = ratesFor(model)
  return (
    usage.input +
    usage.output * rates.outputMultiplier +
    usage.cacheCreation * rates.cacheCreationMultiplier +
    usage.cacheRead * rates.cacheReadMultiplier
  )
}
