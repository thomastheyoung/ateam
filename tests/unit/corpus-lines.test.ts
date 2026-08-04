import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LineSplitter, splitLines } from '../../src/corpus/lines.ts'

describe('splitLines', () => {
  it('splits a whole buffer on LF', () => {
    const lines = splitLines(Buffer.from('a\nb\nc', 'utf8'))
    expect(lines.map((l) => l.text)).toEqual(['a', 'b', 'c'])
    expect(lines.map((l) => l.lineNumber)).toEqual([1, 2, 3])
  })

  it('handles a final line with no trailing newline', () => {
    const lines = splitLines(Buffer.from('a\nb\nc-no-newline', 'utf8'))
    expect(lines.map((l) => l.text)).toEqual(['a', 'b', 'c-no-newline'])
  })

  it('handles a trailing newline with nothing after it', () => {
    const lines = splitLines(Buffer.from('a\nb\n', 'utf8'))
    expect(lines.map((l) => l.text)).toEqual(['a', 'b'])
  })

  it('strips CRLF', () => {
    const lines = splitLines(Buffer.from('a\r\nb\r\n', 'utf8'))
    expect(lines.map((l) => l.text)).toEqual(['a', 'b'])
  })

  it('drops empty lines', () => {
    const lines = splitLines(Buffer.from('a\n\nb\n\n\nc', 'utf8'))
    expect(lines.map((l) => l.text)).toEqual(['a', 'b', 'c'])
  })

  it('handles an entirely empty buffer', () => {
    expect(splitLines(Buffer.alloc(0))).toEqual([])
  })

  it('handles a buffer of only newlines', () => {
    expect(splitLines(Buffer.from('\n\n\n', 'utf8'))).toEqual([])
  })

  it('preserves multi-byte UTF-8 content within a single push', () => {
    const text = '日本語のテスト 🎉 emoji and café'
    const lines = splitLines(Buffer.from(`${text}\n`, 'utf8'))
    expect(lines.map((l) => l.text)).toEqual([text])
  })
})

describe('LineSplitter — chunked feeding', () => {
  it('reassembles lines split across push() calls', () => {
    const splitter = new LineSplitter()
    const out = [
      ...splitter.push(Buffer.from('hel', 'utf8')),
      ...splitter.push(Buffer.from('lo\nwor', 'utf8')),
      ...splitter.push(Buffer.from('ld\n', 'utf8')),
    ]
    expect(out.map((l) => l.text)).toEqual(['hello', 'world'])
  })

  it('numbers lines sequentially across chunk boundaries', () => {
    const splitter = new LineSplitter()
    const out = [
      ...splitter.push(Buffer.from('a\nb\n', 'utf8')),
      ...splitter.push(Buffer.from('c\nd\n', 'utf8')),
    ]
    expect(out.map((l) => l.lineNumber)).toEqual([1, 2, 3, 4])
  })

  it('finish() flushes a carry with no trailing newline', () => {
    const splitter = new LineSplitter()
    splitter.push(Buffer.from('a\npartial', 'utf8'))
    const last = splitter.finish()
    expect(last?.text).toBe('partial')
  })

  it('finish() returns null when the last push ended exactly on a newline', () => {
    const splitter = new LineSplitter()
    splitter.push(Buffer.from('a\n', 'utf8'))
    expect(splitter.finish()).toBeNull()
  })

  it('finish() is idempotent-safe: a second call after flush returns null', () => {
    const splitter = new LineSplitter()
    splitter.push(Buffer.from('a\npartial', 'utf8'))
    splitter.finish()
    expect(splitter.finish()).toBeNull()
  })

  /**
   * The property this test exists to prove: a multi-byte UTF-8 character
   * split across a chunk boundary must decode correctly, not as replacement
   * characters. This only holds if the inter-chunk carry stays a `Buffer` —
   * decoding the first chunk's dangling partial sequence to a string (even
   * transiently) would corrupt it, because `Buffer#toString('utf8')` silently
   * substitutes U+FFFD for an incomplete trailing sequence rather than
   * erroring. That failure is invisible on ASCII input, which is exactly why
   * it needs a dedicated, non-property test in addition to the fuzz below.
   */
  it('reassembles a multi-byte UTF-8 character torn across a chunk boundary', () => {
    const text = '日本語 🎉 café — em dash'
    const encoded = Buffer.from(`${text}\n`, 'utf8')

    // Split at every possible byte offset and confirm the line always comes
    // back correct, including offsets that land mid-character.
    for (let cut = 1; cut < encoded.length; cut++) {
      const splitter = new LineSplitter()
      const first = splitter.push(encoded.subarray(0, cut))
      const second = splitter.push(encoded.subarray(cut))
      const all = [...first, ...second]
      expect(
        all.map((l) => l.text),
        `cut at byte ${String(cut)}`,
      ).toEqual([text])
    }
  })

  it('a chunk boundary landing exactly inside a 4-byte emoji sequence still decodes correctly', () => {
    // U+1F389 PARTY POPPER is 4 bytes in UTF-8: F0 9F 8E 89.
    const emoji = '🎉'
    const buf = Buffer.from(`${emoji}\n`, 'utf8')
    expect(buf.length).toBe(5) // 4 bytes + LF

    for (let cut = 1; cut <= 3; cut++) {
      const splitter = new LineSplitter()
      const out = [...splitter.push(buf.subarray(0, cut)), ...splitter.push(buf.subarray(cut))]
      expect(out.map((l) => l.text)).toEqual([emoji])
    }
  })
})

describe('parser totality (property test)', () => {
  /**
   * fast-check feeds arbitrary byte sequences — not just plausible JSONL —
   * through the splitter. The spec names this explicitly: a line splitter
   * that throws on some byte pattern turns one corrupt line in a 1.2GB corpus
   * into a halted scan, which is exactly the failure ADR-0004's error
   * strategy exists to prevent at this layer. Nothing here asserts the
   * *content* of what comes back — only that the function always returns.
   */
  it('never throws on arbitrary bytes, fed as a single buffer', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 4096 }), (bytes) => {
        expect(() => splitLines(Buffer.from(bytes))).not.toThrow()
      }),
    )
  })

  it('never throws on arbitrary bytes, fed in arbitrary chunks', () => {
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 0, maxLength: 256 }), { minLength: 0, maxLength: 16 }),
        (chunks) => {
          const splitter = new LineSplitter()
          expect(() => {
            for (const chunk of chunks) splitter.push(Buffer.from(chunk))
            splitter.finish()
          }).not.toThrow()
        },
      ),
    )
  })

  it('every returned line has a positive, strictly increasing line number', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 4096 }), (bytes) => {
        const lines = splitLines(Buffer.from(bytes))
        for (let i = 1; i < lines.length; i++) {
          const prev = lines[i - 1]
          const cur = lines[i]
          if (prev && cur) expect(cur.lineNumber).toBeGreaterThan(prev.lineNumber)
        }
      }),
    )
  })
})
