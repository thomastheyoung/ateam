import type { TokenUsage } from '../domain/index.ts'

/**
 * The transport-agnosticism seam.
 *
 * A `Runner` names a `(transport, model)` pair; call sites name a ROLE
 * (e.g. "the bulk classifier"), never a transport. This is what lets
 * `codex-cli`, `anthropic-api`, and eventually a local OpenAI-compatible
 * endpoint join WITHOUT TOUCHING ANY CALL SITE — `app/machine-pass.ts`,
 * `app/args.ts`, and friends keep referring to a `Runner` by role and never
 * learn a new transport exists.
 *
 * That guarantee is scoped to call sites, not to this file. `Runner` today
 * has no field for a base URL, an API key, or any other transport-specific
 * connection detail — `model: string` and `transport: RunnerTransport` are
 * enough for the three transports declared so far, all of which resolve
 * "how do I reach it" from ambient state (a CLI on `PATH`, an env var). A
 * local HTTP model breaks that: `http://localhost:11434` (or wherever) is
 * not ambient, so adding that transport WILL require widening this
 * interface, not just adding a union member elsewhere. This file is not
 * exempt from the change `RunnerTransport`'s doc comment promises callers
 * they are exempt from.
 *
 * NOT IN `src/domain/`, even though these types are shared vocabulary the
 * way `TokenUsage` is. Two independent reasons:
 *
 *   1. ADR-0004 (docs/adr/0004-domain-contracts.md:13) freezes `src/domain/`
 *      as of Phase 0.3: "Changing anything here after fan-out requires
 *      stopping the affected agents." `RunnerTransport` names subprocess
 *      binaries (`claude`, `codex`) — that is infrastructure, not corpus
 *      vocabulary. Compare what domain/ actually holds: `TokenUsage`,
 *      `Prompt`, `Claim`, `SampleSpec` — facts about the corpus and the
 *      labeling process, not facts about how a process happens to be
 *      invoked on this machine.
 *   2. `RunnerReport.costUsd` would contradict `domain/tokens.ts:55-62` on
 *      its own terms if it lived in the frozen layer: that module holds
 *      BILLING RATIOS, not prices, precisely because "Prices change and are
 *      not what the report claims." A USD figure sitting next to that
 *      comment, in the same frozen directory, would be exactly the kind of
 *      figure the comment argues against keeping there.
 *
 * `src/llm/` already imports from `domain/` (see `llm/types.ts:1`), so
 * `RunnerReport` carrying a `TokenUsage` introduces no cycle — every consumer
 * of this module (the CLI classifier, `app/machine-pass.ts`, `app/args.ts`)
 * sits above `llm/` already.
 */

/**
 * How a runner reaches a model. Open to local/self-hosted without touching
 * call sites (see this module's doc comment for the limit of that claim).
 *
 * Adding a member here is MEANT to break every exhaustive `switch` on
 * `RunnerTransport` at `tsc` time — `createClassifierFor`'s dispatch uses the
 * `never`-checked-default idiom (`app/verify-types.ts:217`) for exactly this
 * reason. The first person to add `'local-http'` and watch `pnpm typecheck`
 * fail across every such switch should read that as the design working
 * exactly as built, not as a problem with the change: the compiler is naming
 * every site that needs a decision for the new transport, which is strictly
 * better than those sites silently falling through to a default case.
 */
export type RunnerTransport = 'claude-cli' | 'codex-cli' | 'anthropic-api'

/**
 * A named model endpoint. `id` is what a call site and a provenance record
 * refer to; nothing downstream knows or cares which transport backs it.
 */
export interface Runner {
  readonly id: string // e.g. 'classifier-bulk'
  readonly transport: RunnerTransport
  readonly model: string // as REQUESTED, not as later confirmed
  readonly maxConcurrency?: number
  readonly timeoutMs?: number
}

/**
 * What a runner reported about itself AFTER executing — verified, not
 * asserted.
 *
 * `modelCanonical` and `costUsd` are NULLABLE BY DESIGN, and the null is load
 * doing real work, not a placeholder. `claude -p --output-format json`
 * reports both a canonical model id and a total cost in its envelope; a
 * local model behind an OpenAI-compatible endpoint reports neither, because
 * there is no billing relationship and no "canonical" alias to resolve to.
 * `null` is the honest value for "this transport does not measure that",
 * distinct from `0` or the requested string. Collapsing the absent case into
 * a fabricated value would make an INDETERMINATE measurement look like a
 * clean one — the same principle `scripts/privacy-guard.mjs:265-273` states
 * for its own "could not look" case: "could not look" is not "clean". A
 * `costUsd: 0` for a local model would be a TRUE statement (it really did
 * cost nothing) that nonetheless reads as a measurement was taken; `null`
 * cannot be misread that way.
 */
export interface RunnerReport {
  readonly runnerId: string
  readonly transport: RunnerTransport
  readonly modelRequested: string
  readonly modelCanonical: string | null
  readonly usage: TokenUsage
  readonly costUsd: number | null
}

/**
 * Default timeout for a single runner invocation.
 *
 * A `claude -p` call over one classification prompt measured ~1.8s on this
 * machine (see `ateam-cim.41`'s description). This constant is not tuned to
 * that figure directly — it has to tolerate a slow or rate-limited call
 * without hanging a ~200-item run indefinitely, and a rate-limit backoff can
 * legitimately take tens of seconds. 30s is roughly 15x the measured
 * baseline: generous enough to absorb a genuinely slow response, short
 * enough that a truly hung spawn does not stall a bulk run past the point a
 * retry would have already succeeded.
 */
export const DEFAULT_RUNNER_TIMEOUT_MS = 30_000
