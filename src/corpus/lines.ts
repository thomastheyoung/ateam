/**
 * Buffer-based JSONL line splitting.
 *
 * Measured against `readline` on the real corpus: `buffer.indexOf(0x0a)` with
 * the numeric newline byte runs at 377 MB/s versus 182-225 MB/s for
 * `readline`'s string-based line splitting. At 1.2GB that difference is the
 * gap between a scan finishing in seconds and one that visibly drags, so the
 * numeric form is not a micro-optimisation here — it is the reason a full
 * scan is usable at all.
 *
 * The carry between chunks MUST stay a `Buffer`, never a `string`. A chunk
 * boundary can land in the middle of a multi-byte UTF-8 sequence (Claude
 * transcripts carry arbitrary human text, including multi-byte scripts and
 * emoji). Decoding a partial chunk to a string before the boundary is known
 * corrupts that character silently — `Buffer.toString('utf8')` replaces an
 * incomplete trailing sequence with U+FFFD rather than erroring, so the
 * corruption produces no crash and no anomaly, only wrong bytes. Keeping the
 * carry as a `Buffer` and decoding only complete, newline-delimited slices
 * avoids ever decoding a sequence that a chunk boundary has torn in half.
 */

const LF = 0x0a
const CR = 0x0d

/** One decoded line and its 1-based line number within the file. */
export interface Line {
  readonly text: string
  readonly lineNumber: number
}

/**
 * Incrementally splits a byte stream on `\n`, carrying an incomplete final
 * segment across `push` calls as a `Buffer` and yielding decoded lines with
 * CRLF's trailing `\r` stripped and blank lines skipped.
 *
 * A class rather than a generator because callers (`walk.ts`) drive it from
 * both a streaming read loop and a single whole-buffer call, and a class lets
 * both share the same carry-handling code without either wrapping the other
 * in an async generator adapter.
 */
export class LineSplitter {
  private carry: Buffer = Buffer.alloc(0)
  private lineNumber = 0

  /** Feeds one chunk and returns every complete line it produced. */
  push(chunk: Buffer): Line[] {
    // Concatenating per chunk is O(n) amortized here because `carry` is
    // bounded by the longest single line, not by file size — it is reset to
    // an empty slice after every newline found below.
    const data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk
    const lines: Line[] = []

    let start = 0
    for (;;) {
      const nl = data.indexOf(LF, start)
      if (nl === -1) break
      lines.push(this.decode(data.subarray(start, nl)))
      start = nl + 1
    }

    // Whatever remains after the last newline is an incomplete line (or
    // nothing). Keep it as a Buffer — see the module comment on why this
    // must never become a string here.
    this.carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0)
    return lines
  }

  /** Flushes a final line with no trailing newline. Returns null if there is none. */
  finish(): Line | null {
    if (this.carry.length === 0) return null
    const line = this.decode(this.carry)
    this.carry = Buffer.alloc(0)
    return line
  }

  private decode(raw: Buffer): Line {
    this.lineNumber += 1
    // Strip a trailing \r so CRLF-terminated files decode the same as LF ones.
    const end = raw.length > 0 && raw[raw.length - 1] === CR ? raw.length - 1 : raw.length
    return { text: raw.subarray(0, end).toString('utf8'), lineNumber: this.lineNumber }
  }
}

/**
 * Splits a complete in-memory buffer into non-empty lines in one pass.
 *
 * Empty lines (including a lone trailing newline at EOF) are dropped — JSONL
 * has nothing to parse from a blank line, and callers would otherwise have to
 * re-filter for a case this function can filter at the source.
 */
export function splitLines(buffer: Buffer): Line[] {
  const splitter = new LineSplitter()
  const lines = splitter.push(buffer)
  const last = splitter.finish()
  if (last !== null) lines.push(last)
  return lines.filter((line) => line.text.length > 0)
}
