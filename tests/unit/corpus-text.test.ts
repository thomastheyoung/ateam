import { describe, expect, it } from 'vitest'
import {
  extractText,
  humanPromptText,
  promptSha256,
  type PromptFields,
  toPromptSource,
} from '../../src/corpus/text.ts'

/**
 * The filter test table.
 *
 * The spec's reasoning, kept here because it is what stops this file from
 * being "expanded" into a cross-product later: an exhaustive 6 x 3 x 3 would
 * be 54 rows, and 43 of those combinations do not occur in the corpus. Testing
 * them asserts that a three-way AND behaves like a three-way AND, 43 times.
 *
 * So the table is the 11 combinations that actually occur — each carrying its
 * measured frequency, which makes it documentation of what the corpus contains
 * as well as a test — plus the constructed cells that discriminate between a
 * correct implementation and a plausibly-wrong one.
 */

interface TableRow {
  readonly promptSource: string | undefined
  readonly originKind: string | undefined
  readonly content: string | readonly unknown[]
  /** Measured occurrences in the depth-1 corpus, or null for constructed rows. */
  readonly count: number | null
  readonly human: boolean
  readonly why: string
}

const textBlock = (text: string): unknown => ({ type: 'text', text })
const imageBlock = (): unknown => ({ type: 'image', source: { type: 'base64', data: 'AA==' } })
const toolResult = (): unknown => ({ type: 'tool_result', tool_use_id: 'x', content: 'ok' })

/** The 11 combinations measured in the corpus on 2026-08-03. */
const CORPUS_ROWS: readonly TableRow[] = [
  {
    promptSource: undefined,
    originKind: undefined,
    content: [toolResult()],
    count: 24631,
    human: false,
    why: 'the tool-result bulk — user role, no human',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: 'refactor this module',
    count: 853,
    human: true,
    why: 'the ordinary typed prompt',
  },
  {
    promptSource: 'system',
    originKind: 'task-notification',
    content: 'a background task finished',
    count: 563,
    human: false,
    why: 'machine-authored notification',
  },
  {
    promptSource: 'sdk',
    originKind: undefined,
    content: 'sdk-issued instruction',
    count: 388,
    human: false,
    why: 'sdk is machine-authored',
  },
  {
    promptSource: undefined,
    originKind: undefined,
    content: [toolResult(), textBlock('tool output follows')],
    count: 119,
    human: false,
    why: 'array with text but no source or origin',
  },
  {
    promptSource: 'suggestion_accepted',
    originKind: 'human',
    content: 'yes, do that',
    count: 101,
    human: true,
    why: 'accepting a suggestion is a human act',
  },
  {
    promptSource: undefined,
    originKind: undefined,
    content: 'bare string, no metadata',
    count: 101,
    human: false,
    why: 'no source and no origin',
  },
  {
    promptSource: 'system',
    originKind: undefined,
    content: 'system-issued text',
    count: 25,
    human: false,
    why: 'system is machine-authored',
  },
  {
    promptSource: 'queued',
    originKind: 'human',
    content: 'and then run the tests',
    count: 13,
    human: true,
    why: 'a queued prompt was still typed by a person',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: [textBlock('can you extract the content from this image?'), imageBlock()],
    count: 7,
    human: true,
    why: 'THE PASTED-SCREENSHOT CASE — 0.72% of recall lives here',
  },
  {
    promptSource: 'sdk',
    originKind: 'human',
    content: [textBlock('sdk-issued with a human origin'), imageBlock()],
    count: 3,
    human: false,
    why: 'THE DISCRIMINATING CELL — origin says human, source says sdk. AND, not OR',
  },
]

/**
 * Constructed rows. These do not occur in the corpus; they exist because they
 * separate a correct three-way AND from implementations that pass every real
 * row by accident.
 */
const CONSTRUCTED_ROWS: readonly TableRow[] = [
  {
    promptSource: 'typed',
    originKind: 'task-notification',
    content: 'typed source, non-human origin',
    count: null,
    human: false,
    why: 'the discriminating cell mirrored — trusting promptSource alone fails here',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: [imageBlock()],
    count: null,
    human: false,
    why: 'human origin and source, but the array carries no text block',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: '',
    count: null,
    human: false,
    why: 'empty string content is not a prompt',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: '   \n\t  ',
    count: null,
    human: false,
    why: 'whitespace-only content trims to empty',
  },
  {
    promptSource: 'typed',
    originKind: 'human',
    content: [],
    count: null,
    human: false,
    why: 'an empty array carries no text',
  },
  {
    promptSource: 'x-future-source',
    originKind: 'human',
    content: 'a source Claude Code has not shipped yet',
    count: null,
    human: false,
    why: 'an unknown source is not human — tolerated, not promoted',
  },
  {
    promptSource: undefined,
    originKind: 'human',
    content: 'human origin, no source at all',
    count: null,
    human: false,
    why: 'an absent source is not human — the AND needs all three, not two',
  },
]

function label(row: TableRow): string {
  const source = row.promptSource ?? '<absent>'
  const origin = row.originKind ?? '<absent>'
  const shape = typeof row.content === 'string' ? 'string' : `array[${String(row.content.length)}]`
  const freq = row.count === null ? 'constructed' : `n=${String(row.count)}`
  return `${source} / ${origin} / ${shape} (${freq}) — ${row.why}`
}

const fields = (row: TableRow): PromptFields => ({
  promptSource: row.promptSource,
  originKind: row.originKind,
  content: row.content,
})

describe('humanPromptText — the filter table', () => {
  describe('combinations measured in the corpus', () => {
    for (const row of CORPUS_ROWS) {
      it(`${row.human ? 'accepts' : 'rejects'}: ${label(row)}`, () => {
        const result = humanPromptText(fields(row))
        expect(result === null).toBe(!row.human)
      })
    }
  })

  describe('constructed discriminating cells', () => {
    for (const row of CONSTRUCTED_ROWS) {
      it(`${row.human ? 'accepts' : 'rejects'}: ${label(row)}`, () => {
        const result = humanPromptText(fields(row))
        expect(result === null).toBe(!row.human)
      })
    }
  })

  it('accepts exactly four of the eleven measured combinations', () => {
    const accepted = CORPUS_ROWS.filter((row) => humanPromptText(fields(row)) !== null)
    expect(accepted).toHaveLength(4)
    expect(accepted.map((row) => row.promptSource)).toEqual([
      'typed',
      'suggestion_accepted',
      'queued',
      'typed',
    ])
  })

  it('accounts for 974 human prompts across the measured rows', () => {
    // The census the spec's 3.63% rate is computed from. If a future edit to
    // the table changes which rows are human, this catches it as arithmetic
    // rather than as a subtly different percentage downstream.
    const humanCount = CORPUS_ROWS.filter((row) => humanPromptText(fields(row)) !== null).reduce(
      (sum, row) => sum + (row.count ?? 0),
      0,
    )
    expect(humanCount).toBe(974)
  })

  it('returns the extracted text, not merely a verdict', () => {
    const text = humanPromptText({
      promptSource: 'typed',
      originKind: 'human',
      content: [textBlock('first'), imageBlock(), textBlock('second')],
    })
    expect(text).toBe('first\nsecond')
  })
})

describe('extractText — the shared join and trim rule', () => {
  it('joins text blocks in document order with a newline', () => {
    expect(extractText([textBlock('a'), textBlock('b'), textBlock('c')])).toBe('a\nb\nc')
  })

  it('preserves document order when non-text blocks are interleaved', () => {
    expect(extractText([textBlock('a'), imageBlock(), textBlock('b')])).toBe('a\nb')
  })

  it('trims the joined result, not each block', () => {
    // Trimming per-block would yield 'a\nb'; trimming the join preserves the
    // interior padding. The distinction is invisible until a label hash
    // disagrees, so it is pinned here.
    expect(extractText([textBlock('  a  '), textBlock('  b  ')])).toBe('a  \n  b')
  })

  it('trims string content', () => {
    expect(extractText('  hello  ')).toBe('hello')
  })

  it('treats empty and whitespace-only as not-a-prompt', () => {
    expect(extractText('')).toBeNull()
    expect(extractText('   ')).toBeNull()
    expect(extractText([])).toBeNull()
    expect(extractText([textBlock('   ')])).toBeNull()
  })

  it('ignores blocks whose text is not a string', () => {
    expect(extractText([{ type: 'text', text: 42 }, textBlock('real')])).toBe('real')
  })

  it('ignores null and primitive entries without throwing', () => {
    expect(extractText([null, undefined, 7, 'raw', textBlock('kept')])).toBe('kept')
  })

  it('preserves unicode and newlines inside a block verbatim', () => {
    // Corpus text is untrusted and arbitrary. Normalizing it here would change
    // the bytes a label hash covers.
    const messy = 'héllo\n\tworld 🎉 — em-dash'
    expect(extractText(messy)).toBe(messy)
  })
})

describe('toPromptSource', () => {
  it('passes through every value the domain union names', () => {
    expect(toPromptSource('typed')).toBe('typed')
    expect(toPromptSource('queued')).toBe('queued')
    expect(toPromptSource('suggestion_accepted')).toBe('suggestion_accepted')
    expect(toPromptSource('sdk')).toBe('sdk')
    expect(toPromptSource('system')).toBe('system')
  })

  it('maps an absent field to unknown', () => {
    // prompts.prompt_source is NOT NULL, so an absent field must become some
    // string. Pinning it here stops three agents choosing '', 'absent', and
    // 'unknown' independently.
    expect(toPromptSource(undefined)).toBe('unknown')
  })

  it('maps an unrecognized value to unknown rather than throwing', () => {
    // Claude Code adds these between versions. A hard failure on a new source
    // would turn a routine upgrade into an outage, which is the same rule that
    // governs unknown record types.
    expect(toPromptSource('x-future-source')).toBe('unknown')
    expect(toPromptSource('')).toBe('unknown')
  })

  it('agrees with the filter about which sources are human', () => {
    // The two must not drift: if a source is narrowed to something the filter
    // rejects, the record silently stops being a human prompt.
    const humanSources = ['typed', 'queued', 'suggestion_accepted']
    for (const source of humanSources) {
      expect(toPromptSource(source)).toBe(source)
      expect(humanPromptText({ promptSource: source, originKind: 'human', content: 'x' })).toBe('x')
    }
  })
})

describe('promptSha256', () => {
  it('is the sha-256 of the utf-8 bytes, lowercase hex', () => {
    // Pinned against a known vector so a future change to the digest encoding
    // is caught here rather than by every label row failing at once.
    expect(promptSha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('hashes the empty string without throwing', () => {
    expect(promptSha256('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('distinguishes texts differing only in trailing whitespace', () => {
    expect(promptSha256('a')).not.toBe(promptSha256('a '))
  })

  it('agrees across the extraction boundary', () => {
    // The alignment that `labels.prompt_sha256` depends on: the normalizer
    // stores extractText's output and label/ hashes it. Hashing the raw
    // content instead would differ, and nothing downstream would say so.
    const content = [textBlock('  padded  '), imageBlock()]
    const extracted = extractText(content)
    expect(extracted).not.toBeNull()
    expect(promptSha256(extracted ?? '')).toBe(promptSha256('padded'))
  })
})
