# ADR-0001: Toolchain for M0

Status: **accepted, with one open item** — the lint strategy resolves in Phase 0.2 · Date: 2026-08-03

The spec's tech stack table (`docs/specs/m0-corpus-seed-fingerprint.md`) carries the same versions for readers who only open the spec. **This ADR is the source of truth**; if the two ever disagree, the spec is stale and should be corrected to match.

## Context

The M0 spec named TypeScript 5.x and Node 22 LTS. Both were checked against the npm registry and the local machine on 2026-08-03 and both are stale. The versions matter more than usual here because TypeScript 7 changes which tsconfig options are legal, not merely which are recommended.

## Decision

| Concern | Choice | Verified |
|---|---|---|
| Language | TypeScript **7.0.2** | `npm view typescript dist-tags` → `latest: 7.0.2` |
| Runtime | Node **24.19.0** | `node --version` |
| Package manager | pnpm **10.18.3** | `pnpm --version` |
| Database | `better-sqlite3` **13.0.2** | `engines.node >=22`; N-API prebuilds, installs in <1s on Node 24 |
| Validation | `zod` **4.4.3** | measured 5× cheaper than `JSON.parse` on 16,519 real records |
| Tests | `vitest` **4.1.10** | |
| Lint | `eslint` **10.8.0** | |
| Property tests | `fast-check` (dev only) | added beyond the spec's dependency list — see Consequences |

TypeScript 7.0 is the Go-native rewrite, stable since July 2026. Three consequences bind us:

- `strict`, `module: esnext`, and `types: []` are now **defaults**.
- `moduleResolution: node10`, `baseUrl`, `target: es5`, and `downlevelIteration` are **hard errors**, not warnings. Any tsconfig copied from a pre-2026 template fails immediately.
- TS 7.0 ships **no programmatic API**. It arrives in 7.1 (`next` is already publishing `7.1.0-dev` builds).

### Why `better-sqlite3` over the built-in `node:sqlite`

`node:sqlite` in Node 24 is more capable than its reputation — WAL, prepared statements, `iterate()`, UDFs, aggregates, sessions, `serialize()`. It was measured at 369k rows/s against better-sqlite3's 416k, a ~13% gap that is irrelevant at our scale. Two things decided it:

1. `node:sqlite` is Stability **1.2 (Release Candidate)** — still formally experimental and exempt from semver, so it may break in a minor release.
2. It has **no `.transaction()` helper**. We would hand-roll `BEGIN`/`COMMIT` with no savepoint nesting and no automatic rollback-on-throw. Since batched transactions are the one performance decision that matters here (un-batched inserts are ~100× slower), the helper is not a convenience.

The widely-reported Node 24 native-module friction with better-sqlite3 was **v11.x**, and is obsolete. v13.0.2 uses N-API and ships prebuilds inside the npm tarball for 8 platforms; a clean install on Node 24.19.0 took 798ms with no compilation. Do not pin below v13.

## The typescript-eslint problem

`typescript-eslint@8.66.0` declares `peerDependencies: { typescript: ">=4.8.4 <6.1.0" }`. We are on 7.0.2, and TS 7.0 has no programmatic API for the type-aware rules to call. The `@typescript/typescript6` compat package (v6.0.2) exists for exactly this and must run side-by-side.

Resolution ladder, **timeboxed to 45 minutes** in Phase 0.2:

1. **Preferred** — install `@typescript/typescript6@6.0.2` alongside, point typescript-eslint's parser at it via a pnpm override while `tsc` stays on 7.0.2. Accept that lint-time and build-time type semantics may diverge slightly.
2. **Fallback A** — syntactic-only linting (parser, no `projectService`). Compensate by maximising compiler strictness, which is unaffected. Loses `no-floating-promises`-class rules; `no-explicit-any` still works because it needs no type information.
3. **Fallback B** — ESLint core rules plus Prettier.

Whichever rung lands is recorded here when Phase 0.2 closes.

**Rung reached: _(to be filled by Phase 0.2)_**

The milestone is never blocked by this. Lint is a quality gate; `pnpm typecheck` under real TypeScript 7.0.2 is the authoritative type gate and is non-negotiable.

**Revisit trigger:** TypeScript 7.1 release (restores the programmatic API). At that point re-attempt rung 1 and delete whichever fallback is in force.

## Consequences

- `erasableSyntaxOnly` bans `enum` and `namespace`. Design uses union types and const objects instead. This keeps the source directly runnable under Node's native type-stripping — cheap discipline now, real optionality later.
- `noPropertyAccessFromIndexSignature` is deliberately **not** enabled. It is noisy against loosely-typed JSON payloads, which is most of what the corpus reader touches.
- `fast-check` is a dependency addition beyond the spec's list, so it is called out here per the spec's "ask first" boundary. It is dev-only with no runtime footprint, and it is justified by **two** tests, not five:
  - **Copy-on-write** — mandated by the spec, and the milestone's only "Never" (never overwrite a revision) that has no other enforcement beyond the SQLite triggers. Hand-rolled generators are where property tests go to die.
  - **Parser totality** — arbitrary bytes never throw; every input maps to `parsed | skipped(diagnostic)`. This is the "1.2GB with corrupt lines must not halt a scan" requirement expressed as a law rather than a handful of examples.

  Three candidates were considered and dropped. *Sampling determinism* needs one test that runs `label sample --seed 42` twice and diffs — which criterion 3 already specifies. *Token partition invariance* over generated integers tests that addition is associative. *Tree-walk laws* are better served by the bidirectional differential (build root→leaf in production, walk leaf→root in the test, require agreement) on real branched fixtures. An honest two-test justification is more persuasive than an inflated five.
- The spec's example Zod snippet used `z.string().uuid()` and `z.string().datetime()` — Zod 3 idioms; Zod 4 spells them `z.uuid()` and `z.iso.datetime()`. **The snippet has been corrected in place**, along with a substantive bug in its filter logic (it treated array content as non-human, dropping 7 real prompts). An ADR footnote saying "this code sample is wrong but otherwise fine" would be worse than fixing the sample, because the sample is what gets copied.
