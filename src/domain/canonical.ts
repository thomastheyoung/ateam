/**
 * Canonical JSON.
 *
 * Fingerprint revisions are serialized exactly once, at append time, and read
 * back as the same bytes. That is what makes the copy-on-write property test
 * hold — "after 50 extractions, every prior revision reads back byte-identical"
 * — against the failure modes that normally sink it: a serializer upgrade,
 * object key ordering changing between runs, or float formatting drift.
 *
 * Reads never re-serialize. If they did, byte identity would depend on this
 * function never changing, which is a much weaker guarantee than storing the
 * bytes and verifying their hash.
 */

/** Recursively sorts object keys so the same value always yields the same text. */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)

  const entries = Object.entries(value as Record<string, unknown>)
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const result: Record<string, unknown> = {}
  for (const [key, entryValue] of entries) {
    if (entryValue === undefined) continue // JSON.stringify would drop it anyway
    result[key] = canonicalize(entryValue)
  }
  return result
}

/** Deterministic JSON: sorted keys, no whitespace, UTF-8. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

/** The bytes actually stored, so callers cannot accidentally re-encode. */
export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8')
}
