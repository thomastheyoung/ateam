import { describe, expect, it, vi } from 'vitest'
import { createClassifierFor } from '../../src/llm/runner.ts'
import type { ClassifierDeps, Runner, RunnerTransport } from '../../src/llm/runner.ts'
import type { PromptBatch } from '../../src/domain/index.ts'

/**
 * Exercises `createClassifierFor` — the transport-agnosticism seam cim.41
 * exists to build (runner.ts:130-181's doc comment). Before this file,
 * `runner.ts` measured at 14% coverage with lines 162-179 (the ENTIRE
 * switch) uncovered: the seam the whole plan's architecture rests on had no
 * test proving any of its three cases behaves as documented.
 *
 * `deps.runCommand` is a fake — no test here spawns a subprocess, same
 * discipline as llm-cli-classifier.test.ts.
 */

const RUNNER_ID = 'test-runner'

function runnerFor(transport: RunnerTransport): Runner {
  return { id: RUNNER_ID, transport, model: 'claude-haiku-4-5' }
}

function happyEnvelope(): Record<string, unknown> {
  return {
    is_error: false,
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: { 'claude-haiku-4-5-20251001': { canonicalModel: 'claude-haiku-4-5-20251001' } },
    structured_output: {
      isFeedback: false,
      tier: null,
      crossProject: null,
      dimension: null,
      polarity: null,
      confidence: 0.9,
    },
  }
}

function fakeDeps(): ClassifierDeps {
  return {
    runCommand: vi.fn().mockResolvedValue({
      stdout: JSON.stringify(happyEnvelope()),
      stderr: '',
      code: 0,
      outcome: 'exited' as const,
    }),
    sleep: () => Promise.resolve(),
    random: () => 0,
  }
}

function batch(items: readonly { readonly id: string; readonly text: string }[]): PromptBatch {
  return { sourcePath: '<test>', items }
}

describe('createClassifierFor — claude-cli', () => {
  it('returns a working Classifier that actually classifies via the injected runCommand', async () => {
    const deps = fakeDeps()
    const classifier = await createClassifierFor(runnerFor('claude-cli'), deps)

    const result = await classifier.classify(batch([{ id: 'item-1', text: 'hello' }]), {
      model: 'claude-haiku-4-5',
    })

    expect(result.labels).toHaveLength(1)
    expect(result.labels[0]?.promptUuid).toBe('item-1')
    expect(deps.runCommand).toHaveBeenCalledTimes(1)
  })
})

describe('createClassifierFor — codex-cli', () => {
  it('throws, and the message names the transport rather than being generic', async () => {
    const deps = fakeDeps()

    await expect(createClassifierFor(runnerFor('codex-cli'), deps)).rejects.toThrow(/codex-cli/)
  })

  it('never calls runCommand — the throw happens before any invocation is attempted', async () => {
    const deps = fakeDeps()

    await expect(createClassifierFor(runnerFor('codex-cli'), deps)).rejects.toThrow()
    expect(deps.runCommand).not.toHaveBeenCalled()
  })
})

describe('createClassifierFor — anthropic-api', () => {
  it('throws, and the message names the transport rather than being generic', async () => {
    const deps = fakeDeps()

    await expect(createClassifierFor(runnerFor('anthropic-api'), deps)).rejects.toThrow(
      /anthropic-api/,
    )
  })

  it('never calls runCommand — the throw happens before any invocation is attempted', async () => {
    const deps = fakeDeps()

    await expect(createClassifierFor(runnerFor('anthropic-api'), deps)).rejects.toThrow()
    expect(deps.runCommand).not.toHaveBeenCalled()
  })
})

describe('createClassifierFor — codex-cli and anthropic-api produce DISTINCT messages', () => {
  it('does not reuse the same error message text for both unimplemented transports', async () => {
    const deps = fakeDeps()

    const codexError: unknown = await createClassifierFor(runnerFor('codex-cli'), deps).catch(
      (e: unknown) => e,
    )
    const apiError: unknown = await createClassifierFor(runnerFor('anthropic-api'), deps).catch(
      (e: unknown) => e,
    )

    expect(codexError).toBeInstanceOf(Error)
    expect(apiError).toBeInstanceOf(Error)
    const codexMessage = (codexError as Error).message
    const apiMessage = (apiError as Error).message
    expect(codexMessage).not.toBe(apiMessage)
    expect(codexMessage).toContain('codex-cli')
    expect(apiMessage).toContain('anthropic-api')
  })
})

describe('createClassifierFor — exhaustiveness (the never-checked default)', () => {
  it('is exercised as far as the type system permits: an unknown transport value at the runtime boundary still throws rather than silently returning undefined', async () => {
    // The `never`-checked default in runner.ts:177-180 is, by construction,
    // unreachable for any value TypeScript accepts as a RunnerTransport —
    // that is the entire point of the exhaustiveness idiom (a NEW union
    // member is what is supposed to make `pnpm typecheck` fail here, not a
    // runtime test). What a runtime test CAN still prove is the one gap the
    // type system does not close: a value arriving from OUTSIDE type-checked
    // code (JSON.parse from a config file, a stale value serialized before a
    // RunnerTransport member was removed, etc.) hits the same default branch
    // and throws instead of silently falling through — asserted here via a
    // deliberate `as RunnerTransport` cast past the compiler, the same way a
    // caller reading an untrusted transport string from disk would arrive at
    // this function with a value the type system already vouched for but
    // reality did not.
    const bogusRunner = {
      ...runnerFor('claude-cli'),
      transport: 'bogus-transport',
    } as unknown as Runner
    const deps = fakeDeps()

    await expect(createClassifierFor(bogusRunner, deps)).rejects.toThrow(
      /Unhandled RunnerTransport/,
    )
    expect(deps.runCommand).not.toHaveBeenCalled()
  })
})
