/**
 * Reads stdin to EOF, whole, before returning.
 *
 * `corpus verify`'s documented shape is `ateam corpus stats --json | ateam
 * corpus verify` (spec:487) — one JSON document arrives as a byte stream, and
 * `admitStatsInput` (app/verify-stats-input.ts) needs the WHOLE thing before
 * `JSON.parse` can even be attempted. Reading to EOF first, then handing the
 * complete string onward, is what "do not interleave" (this task's own
 * instruction) means concretely: nothing here starts walking the corpus or
 * running a check against a partial buffer.
 *
 * `node:process`/the stream API, not `node:fs` — stdin is a pipe, not a file,
 * and `fs.ts`'s restriction is specifically about corpus FILES; this module
 * is exempt from that restriction by not needing it in the first place.
 */
export async function readStdin(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = []
  // `for await` over a Node `Readable` yields `any` per @types/node — Node's
  // own stream typings do not parameterize the async iterator by the stream's
  // encoding mode. Widening to `unknown` immediately, then narrowing with
  // `Buffer.isBuffer`, is what keeps this file `no-unsafe-*`-clean: stdin with
  // no explicit encoding set yields `Buffer` chunks, and `String(chunk)` on a
  // non-string, non-Buffer value would silently stringify something
  // malformed rather than failing.
  for await (const rawChunk of stream) {
    const chunk: unknown = rawChunk
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}
