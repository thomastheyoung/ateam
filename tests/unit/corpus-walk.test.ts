import { describe, expect, it } from 'vitest'
import { asProjectDir, asSessionId, FatalError } from '../../src/domain/index.ts'
import { mapWithConcurrency, sessionIdFromFile, walkCorpus } from '../../src/corpus/walk.ts'
import { join } from 'node:path'
import { makeTempDir, withUnreadableDir, writeTempFileIn } from '../helpers/tmp.ts'

/**
 * These tests build their own JSONL trees via tests/helpers/tmp.ts rather
 * than waiting on fixtures/ or corpus/schema.ts — both owned by a different
 * agent and possibly not landed yet. walk.ts never parses file contents, so
 * an empty file is a perfectly good fixture for it.
 *
 * node:fs stays restricted here too (eslint enforces it on every test file
 * except tests/setup.ts and tests/helpers/*.ts), so fixture trees are built
 * exclusively through writeTempFileIn, whose recursive mkdir handles nesting
 * under one shared root.
 */

describe('walkCorpus — depth derivation', () => {
  it('classifies a depth-1 file as a session with no parent', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1.jsonl')

    const { files, anomalies } = walkCorpus(root)

    expect(anomalies).toEqual([])
    expect(files).toHaveLength(1)
    const [file] = files
    expect(file?.depth).toBe(1)
    expect(file?.kind).toBe('session')
    expect(file?.parentSessionId).toBeNull()
    expect(file?.projectDir).toBe(asProjectDir('proj-a'))
  })

  it('classifies a depth-3 file as a subagent transcript with a derived parent session', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1/subagents/agent-x.jsonl')

    const { files, anomalies } = walkCorpus(root)

    expect(anomalies).toEqual([])
    expect(files).toHaveLength(1)
    const [file] = files
    expect(file?.depth).toBe(3)
    expect(file?.kind).toBe('subagent')
    expect(file?.parentSessionId).toBe(asSessionId('session-1'))
  })

  it('classifies a depth-5 nested subagent transcript', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1/subagents/agent-x/subagents/agent-y.jsonl')

    const { files, anomalies } = walkCorpus(root)

    expect(anomalies).toEqual([])
    expect(files).toHaveLength(1)
    expect(files[0]?.depth).toBe(5)
    expect(files[0]?.kind).toBe('subagent')
  })

  it('records unexpected-depth as an anomaly, never fatal', () => {
    const root = makeTempDir('walk')
    // Depth 2: not a shape the corpus is known to produce.
    writeTempFileIn(root, 'proj-a/weird/file.jsonl')

    expect(() => walkCorpus(root)).not.toThrow()
    const { files, anomalies } = walkCorpus(root)

    expect(files).toHaveLength(1)
    expect(files[0]?.depth).toBe(2)
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]?.kind).toBe('unexpected-depth')
    expect(anomalies[0]?.field).toBe('depth')
  })

  it('discovers files at every depth unconditionally (no --full gate in the walker)', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1.jsonl')
    writeTempFileIn(root, 'proj-a/session-1/subagents/agent-x.jsonl')
    writeTempFileIn(root, 'proj-a/session-1/subagents/agent-x/subagents/agent-y.jsonl')

    const { files } = walkCorpus(root)
    expect(files).toHaveLength(3)
    expect(files.map((f) => f.depth).sort()).toEqual([1, 3, 5])
  })

  it('ignores non-.jsonl files', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1.jsonl')
    writeTempFileIn(root, 'proj-a/README.md')
    writeTempFileIn(root, 'proj-a/.DS_Store')

    const { files } = walkCorpus(root)
    expect(files).toHaveLength(1)
  })

  it('handles multiple projects and multiple sessions per project', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/s1.jsonl')
    writeTempFileIn(root, 'proj-a/s2.jsonl')
    writeTempFileIn(root, 'proj-b/s3.jsonl')

    const { files } = walkCorpus(root)
    expect(files).toHaveLength(3)
    const projects = new Set(files.map((f) => f.projectDir))
    expect(projects).toEqual(new Set([asProjectDir('proj-a'), asProjectDir('proj-b')]))
  })

  it('returns an empty result for an empty root, without throwing', () => {
    const root = makeTempDir('walk')
    expect(walkCorpus(root)).toEqual({ files: [], anomalies: [] })
  })

  it('does not throw when the root itself does not exist', () => {
    // ENOENT: corpus data being absent, which is a value not an exception.
    const root = join(makeTempDir('walk'), 'does-not-exist')
    expect(() => walkCorpus(root)).not.toThrow()
    expect(walkCorpus(root)).toEqual({ files: [], anomalies: [] })
  })

  it('throws io-failure on an unreadable directory rather than undercounting', () => {
    // The distinction that makes the catch above safe. A vanished directory is
    // corpus data; a directory we are FORBIDDEN to read is our side failing,
    // and swallowing it silently drops files from the count with no anomaly.
    //
    // That matters because criterion 1 gates M0 on `corpus stats` agreeing
    // with an independent `find` within 1%: `find` warns and keeps going, so
    // an unreadable subtree stays in its total while disappearing from ours.
    // The symptom is a mismatch with no cause attached, and the tempting fix
    // is loosening the tolerance.
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1.jsonl', '')
    writeTempFileIn(root, 'proj-locked/session-2.jsonl', '')

    // Returns false under a root user, where permission bits deny nothing —
    // asserting there would test the environment, not the walker.
    withUnreadableDir(join(root, 'proj-locked'), () => {
      expect(() => walkCorpus(root)).toThrow(FatalError)
      expect(() => walkCorpus(root)).toThrow(/cannot list directory/)
    })
  })

  it('captures size and mtime from the filesystem', () => {
    const root = makeTempDir('walk')
    writeTempFileIn(root, 'proj-a/session-1.jsonl', '{"a":1}\n')

    const { files } = walkCorpus(root)
    expect(files[0]?.sizeBytes).toBeGreaterThan(0)
    expect(files[0]?.mtimeMs).toBeGreaterThan(0)
  })
})

describe('sessionIdFromFile', () => {
  it('derives the session id from the basename, per the measured invariant', () => {
    expect(sessionIdFromFile('/a/b/c/session-abc.jsonl')).toBe(asSessionId('session-abc'))
  })
})

describe('mapWithConcurrency', () => {
  it('applies fn to every item and preserves count', async () => {
    const items = Array.from({ length: 20 }, (_, i) => i)
    const results = await mapWithConcurrency(items, (n) => Promise.resolve(n * 2))
    expect(results.sort((a, b) => a - b)).toEqual(items.map((n) => n * 2))
  })

  it('respects the concurrency bound', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const items = Array.from({ length: 30 }, (_, i) => i)

    await mapWithConcurrency(
      items,
      async (n) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight--
        return n
      },
      4,
    )

    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  it('propagates a rejection from fn', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], (n) => {
        if (n === 2) return Promise.reject(new Error('boom'))
        return Promise.resolve(n)
      }),
    ).rejects.toThrow('boom')
  })

  it('handles an empty item list', async () => {
    const results = await mapWithConcurrency<number, number>([], (n) => Promise.resolve(n))
    expect(results).toEqual([])
  })
})
