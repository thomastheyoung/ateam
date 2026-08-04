import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as corpusFs from '../../src/corpus/fs.ts'
import { listDir, readFileBytes, statFile } from '../../src/corpus/fs.ts'
import { makeTempDir, writeTempFile, writeTempFileIn } from '../helpers/tmp.ts'

/**
 * `src/corpus/fs.ts` is the only importer of node:fs in the whole codebase —
 * eslint enforces that everywhere else, including in this test file (there is
 * no exemption for `tests/integration/`, only for `tests/setup.ts` and
 * `tests/helpers/*.ts`). Fixture files are built through tests/helpers/tmp.ts
 * and assertions go through `corpus/fs.ts` itself, so this file never reaches
 * for `node:fs` directly.
 */

describe('listDir', () => {
  it('lists files and directories with correct kind flags', () => {
    const dir = makeTempDir('fs-listdir')
    writeTempFileIn(dir, 'session.jsonl', '{}\n')
    writeTempFileIn(dir, 'subagents/.keep', '')

    const entries = listDir(dir)
    const byName = new Map(entries.map((e) => [e.name, e]))

    expect(byName.get('session.jsonl')).toEqual({
      name: 'session.jsonl',
      isDirectory: false,
      isFile: true,
    })
    expect(byName.get('subagents')).toEqual({
      name: 'subagents',
      isDirectory: true,
      isFile: false,
    })
  })

  it('throws for a non-existent directory (a genuine I/O failure, not corpus data)', () => {
    const dir = join(makeTempDir('fs-missing'), 'does-not-exist')
    expect(() => listDir(dir)).toThrow()
  })
})

describe('statFile', () => {
  it('reports the exact byte size of the file written', () => {
    const contents = '{"a":1}\n'
    const path = writeTempFile('f.jsonl', contents, 'fs-stat')

    const stats = statFile(path)
    expect(stats.sizeBytes).toBe(Buffer.byteLength(contents, 'utf8'))
    expect(stats.mtimeMs).toBeGreaterThan(0)
  })

  it('reports zero size for an empty file', () => {
    const path = writeTempFile('empty.jsonl', '', 'fs-stat-empty')
    expect(statFile(path).sizeBytes).toBe(0)
  })
})

describe('readFileBytes', () => {
  it('reads back exact byte content', () => {
    const path = writeTempFile('f.jsonl', 'line one\nline two\n', 'fs-read')
    const bytes = readFileBytes(path)
    expect(bytes.toString('utf8')).toBe('line one\nline two\n')
  })

  it('reads binary-safe content, including bytes that are not valid UTF-8', () => {
    const dir = makeTempDir('fs-binary')
    const raw = Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x0a, 0x02])
    const path = writeTempFileIn(dir, 'f.bin', raw)

    const bytes = readFileBytes(path)
    expect(Buffer.compare(bytes, raw)).toBe(0)
  })

  it('reads an empty file as a zero-length buffer', () => {
    const path = writeTempFile('empty.jsonl', '', 'fs-empty')
    const bytes = readFileBytes(path)
    expect(bytes.length).toBe(0)
  })

  it('throws for a non-existent file (a genuine I/O failure)', () => {
    const path = join(makeTempDir('fs-missing-read'), 'nope.jsonl')
    expect(() => readFileBytes(path)).toThrow()
  })
})

describe('read-only intent', () => {
  it('exposes no write, delete, or move operation', () => {
    // A structural guard against re-adding a write path to the one module
    // allowed to import node:fs: the module's exports are enumerated and
    // none may match a mutating verb. This is intentionally coarse — it is
    // not a substitute for code review, but it does mean an accidental
    // `export function writeFileBytes` fails a test rather than shipping
    // silently.
    const mutatingNames = /write|delete|unlink|\brm\b|rename|move|append|truncate|chmod|chown/i
    const offending = Object.keys(corpusFs).filter((name) => mutatingNames.test(name))
    expect(offending).toEqual([])
  })
})
