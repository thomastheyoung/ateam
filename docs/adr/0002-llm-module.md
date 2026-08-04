# ADR-0002: A dedicated `src/llm/` module

Status: accepted · Date: 2026-08-03 · Adds a seventh directory to the "Project structure" section of `docs/specs/m0-corpus-seed-fingerprint.md`

## Context

The spec's project structure lists six directories under `src/`: `corpus/`, `store/`, `label/`, `fingerprint/`, `report/`, `cli/`. It also states that classifier calls sit "behind an interface with a recorded-fixture implementation for tests" — but does not say where that interface lives.

Two modules need it. `label/` runs the machine pre-label pass over the sampled prompts. `fingerprint/` needs it for the style categories that cannot be computed with SQL. Putting the classifier in either one means the other imports across a peer boundary, or the retry and concurrency logic gets copy-pasted.

The measured cost profile makes this more than tidiness. The entire local pipeline runs in **~5–7 seconds** for 1.2GB (2.7s read and parse, 0.6s Zod, 1–3s SQLite insert). One classification run over 2,000 prompts takes **minutes**. Essentially all wall-clock time and all of the operational risk live in the LLM layer, so the machinery that manages it — caching, bounded concurrency, retry, escalation, cost accounting — is the part of M0 most worth building well and worth building once.

## Decision

`src/llm/` exists as a seventh module.

```
src/llm/
  types.ts      Classifier interface, ClassifyResult, ClassificationFailure
  client.ts     Live implementation over @anthropic-ai/sdk
  recorded.ts   Fixture replay implementation, used by every test
  retry.ts      Backoff, jitter, failure budget
```

**Exposes** a single interface with two implementations:

```ts
export interface Classifier {
  /**
   * `batch` must be a PromptBatch loaded from a file on disk — see
   * "The network boundary is structural" below. There is deliberately no
   * overload taking a bare array of prompts; that would let a caller stream
   * the store straight to the API.
   */
  classify(batch: PromptBatch, opts?: ClassifyOptions): Promise<ClassifyResult>
  costSummary(): LlmCostSummary
}
```

**Hides** `client.messages.parse()` with `zodOutputFormat()`, the cached system prompt carrying the taxonomy, the cache-minimum length guard, concurrency limiting, retry with backoff and jitter on 429/529/timeout, confidence-based escalation from the bulk model to the adjudication model, and token and cost tracking.

## Design constraints this module carries

**Structured outputs, not tool-use, not prefill.** Assistant-turn prefill returns HTTP 400 on every current model. Tool-use for JSON is the dated pattern. `output_config.format` is the current mechanism, and in TypeScript the recommended path is `client.messages.parse()` with `zodOutputFormat(schema)` from `@anthropic-ai/sdk/helpers/zod` — which reuses Zod, already a dependency for the JSONL boundary. One schema vocabulary, both boundaries.

**A cache-minimum length guard.** The taxonomy goes in a cached system prompt with `cache_control: {type: 'ephemeral'}`. The minimum cacheable prefix differs by model and is **not monotonic across generations**: Haiku 4.5 needs 4,096 tokens, Sonnet 5 needs 1,024, Opus 5 needs 512. A system prompt below its model's minimum **silently does not cache** — no error, `cache_creation_input_tokens: 0`, and the cost multiplies across every call in the run. The client checks the taxonomy's token count against the target model's minimum and warns.

**Per-item failures are values; a failure rate is fatal.** One malformed response must not kill a 200-prompt run, so failures arrive in `ClassifyResult.failures` rather than as exceptions. But silently returning 40% fewer labels than requested would corrupt the evaluation set, which is _our_ data — so exceeding a failure budget (default 5%) raises `FatalError('llm-exhausted')`.

**Regular Messages API, not the Batches API.** Batches are 50% cheaper but asynchronous, with a 24-hour expiry and 29-day result retention. That is the wrong shape for an interactive CLI. At 200–2,000 short prompts, concurrent regular calls finish in minutes.

**The network boundary is structural, not procedural.** The classifier's entry point accepts a `PromptBatch` that must come from a file on disk produced by `label sample` — reviewable before sending, never a live query against the store. This makes the spec's boundary ("the _set_ of prompts sent is explicit and reviewable, never 'the whole corpus, implicitly'") a type signature rather than a rule someone remembers. The payload carries prompt text and a batch-local id only: no `cwd`, no git branch, no session ids, no timestamps, because paths and branch names are themselves sensitive.

## Consequences

- `label/` and `fingerprint/` both depend on `llm/`; `llm/` depends only on `domain/`.
- Every test uses `createFixtureClassifier`. No test reaches the network — enforced in `tests/setup.ts` by replacing `globalThis.fetch` with a throwing stub, so a test that reaches the real SDK dies loudly instead of spending money and leaking prompts.
- The spec's `src/` tree in "Project structure" gains one entry.
