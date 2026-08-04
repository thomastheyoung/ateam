# ADR-0001: Toolchain for M0

Status: **accepted** · Date: 2026-08-03 · Lint strategy resolved in Phase 0.2 (rung 1 — see below)

The spec's tech stack table (`docs/specs/m0-corpus-seed-fingerprint.md`) carries the same versions for readers who only open the spec. **This ADR is the source of truth**; if the two ever disagree, the spec is stale and should be corrected to match.

## Context

The M0 spec named TypeScript 5.x and Node 22 LTS. Both were checked against the npm registry and the local machine on 2026-08-03 and both are stale. The versions matter more than usual here because TypeScript 7 changes which tsconfig options are legal, not merely which are recommended.

## Decision

| Concern | Choice | Verified |
| --- | --- | --- |
| Language | TypeScript **7.0.2** | `npm view typescript dist-tags` → `latest: 7.0.2` |
| Runtime | Node **24.19.0** | `node --version` |
| Package manager | pnpm **10.18.3** | `pnpm --version` |
| Database | `better-sqlite3` **13.0.2** | `engines.node >=22`; N-API prebuilds, installs in <1s on Node 24 |
| Validation | `zod` **4.4.3** | measured 5× cheaper than `JSON.parse` on 16,519 real records |
| Tests | `vitest` **4.1.10** |  |
| Lint | `eslint` **10.8.0** |  |
| Property tests | `fast-check` (dev only) | added beyond the spec's dependency list — see Consequences |

TypeScript 7.0 is the Go-native rewrite, stable since July 2026. Three consequences bind us:

- `strict`, `module: esnext`, and `types: []` are now **defaults**.
- `moduleResolution: node10`, `baseUrl`, `target: es5`, and `downlevelIteration` are **hard errors**, not warnings. Any tsconfig copied from a pre-2026 template fails immediately.
- TS 7.0 ships **no programmatic API**. It arrives in 7.1 (`next` is already publishing `7.1.0-dev` builds).

### Why `better-sqlite3` over the built-in `node:sqlite`

`node:sqlite` in Node 24 is more capable than its reputation — WAL, prepared statements, `iterate()`, UDFs, aggregates, sessions, `serialize()`. It was measured at 369k rows/s against better-sqlite3's 416k, a ~13% gap that is irrelevant at our scale. Two things decided it:

1. `node:sqlite` is Stability **1.2 (Release Candidate)** — still formally experimental and exempt from semver, so it may break in a minor release.
2. It has **no `.transaction()` helper**. We would hand-roll `BEGIN`/`COMMIT` with no savepoint nesting and no automatic rollback-on-throw. Since batched transactions are the one performance decision that matters here (un-batched inserts are ~100× slower), the helper is not a convenience.

The widely-reported Node 24 native-module friction with better-sqlite3 was **v11.x**, and is obsolete — v13.0.2 uses N-API, which is ABI-stable across Node majors. Do not pin below v13.

On this machine it nonetheless **compiled from source** via node-gyp rather than using a prebuild (macOS arm64, Node 24.19.0), taking ~9s for the whole install. That is fine — it works, and the compile is a one-time cost — but it means a prebuild is not guaranteed and CI needs a working toolchain. If that becomes a problem, `--build-from-source=false` plus a cache is the escape hatch.

## The typescript-eslint problem

`typescript-eslint@8.66.0` declares `peerDependencies: { typescript: ">=4.8.4 <6.1.0" }`. We are on 7.0.2, and TS 7.0 has no programmatic API for the type-aware rules to call. The `@typescript/typescript6` compat package (v6.0.2) exists for exactly this and must run side-by-side.

Resolution ladder, **timeboxed to 45 minutes** in Phase 0.2:

1. **Preferred** — run `@typescript/typescript6@6.0.2` side-by-side so typescript-eslint gets a TS 6 API while `tsc` stays on 7.0.2.
2. **Fallback A** — syntactic-only linting (parser, no `projectService`). Compensate by maximising compiler strictness, which is unaffected. Loses `no-floating-promises`-class rules; `no-explicit-any` still works because it needs no type information.
3. **Fallback B** — ESLint core rules plus Prettier.

### Outcome: rung 1, in ~12 of the 45 minutes

Full type-aware linting works. Verified by a probe file: `no-floating-promises` fires, which is the rule the fallbacks would have lost and which cannot work without type information.

**The mechanism is a name alias, and it reads backwards.** In `package.json`:

```jsonc
"@typescript/native": "npm:typescript@7.0.2",        // TS 7 — what tsc runs
"typescript": "npm:@typescript/typescript6@6.0.2",   // TS 6 — what tools import
```

typescript-eslint does a bare `require("typescript")` and throws on major ≥ 7 (the check is at `typescript-eslint/dist/index.js:45`). So the fix is to point the _name_ `typescript` at the compat package — which redirects every tool needing the programmatic API at once, with no per-tool configuration. TS 7 then installs under a different name and keeps its own `tsc` binary; the compat package renames its binary to `tsc6`, so both coexist:

| Command          | Runs                                              |
| ---------------- | ------------------------------------------------- |
| `pnpm exec tsc`  | 7.0.2 — used by `pnpm build` and `pnpm typecheck` |
| `pnpm exec tsc6` | 6.0.3                                             |

**Do not "fix" the inversion.** `"typescript": "npm:@typescript/typescript6"` looks like a downgrade and is not: it is what makes lint rules run at all, while the authoritative type gate is `tsc` at 7.0.2. This is the officially documented approach from the TypeScript 7.0 announcement, not a workaround invented here. The same note is repeated at the top of `eslint.config.js`, where someone is most likely to encounter it.

**What did not work**, recorded so it is not retried: pnpm `overrides` scoped per-consumer (`"typescript-eslint>typescript": "npm:@typescript/typescript6@6.0.2"`, and the same for each `@typescript-eslint/*` package). The override resolved but the tool still loaded 7.0.2 — resolution here happens at the package-name level, not the dependency-edge level.

**Consequence to keep in mind:** lint-time type semantics are TS 6's, build-time are TS 7's. They can in principle diverge. `pnpm typecheck` under real TypeScript 7.0.2 is the authoritative gate; a lint rule disagreeing with the compiler is a lint bug, not a type error.

**Revisit trigger:** TypeScript 7.1, which restores the programmatic API ([typescript-eslint#10940](https://github.com/typescript-eslint/typescript-eslint/issues/10940) tracks support). At that point collapse the alias back to a plain `"typescript": "7.1.x"` and delete `@typescript/native`.

## Consequences

- `erasableSyntaxOnly` bans `enum` and `namespace`. Design uses union types and const objects instead. This keeps the source directly runnable under Node's native type-stripping — cheap discipline now, real optionality later. Verified: `export enum Color {}` fails with TS1294.
- **Two tsconfigs, deliberately.** `tsconfig.json` drives the build and includes only `src/**`, because anything it includes gets compiled into `dist/`. `tsconfig.eslint.json` extends it with `noEmit` and a wider `include` covering `tests/**` and `*.config.ts`. Without the split, tests and config files sit outside the type-aware program and are silently _unlinted_ — ESLint reports a parsing error rather than passing them, but only if you look.

  **Both the linter and `pnpm typecheck` point at the wider config.** Pointing `typecheck` at `tsconfig.json` was a hole in the gate itself: a test file containing `const broken: string = 12345` passed typecheck, lint, and the test run simultaneously. `pnpm build` still uses `tsconfig.json`, so tests never reach `dist/`.

- Coverage thresholds live in `vitest.config.ts` rather than a CI flag, so a local run enforces exactly what CI does. They were verified to actually fail a build, not just to be present: a probe file with one covered and one uncovered function produced three threshold errors and exit code 1. A coverage config reporting `0/0` and exiting zero is indistinguishable from a misconfigured one.
- `pnpm` blocks lifecycle scripts by default in v10; `onlyBuiltDependencies` allowlists exactly `better-sqlite3` (node-gyp) and `esbuild` (Vitest's transpiler). `minimumReleaseAge: 4320` (72 hours) refuses freshly published packages, which is the window in which a compromised-maintainer publish is typically caught. Cheap insurance on a project with eleven dependencies.
- `better-sqlite3` compiled from source via node-gyp on this machine rather than using a prebuild, and works: WAL, prepared statements, `.transaction()`, and — verified explicitly — **rollback-on-throw**, which is the specific behaviour that decided it over `node:sqlite`.

## Conventions this phase pins, which Phase 1 must follow

**Relative imports carry a `.ts` extension.** `moduleResolution: nodenext` wants `./a.js` in source for the emitted build, but Node's native type stripping cannot map `./a.js` back to `./a.ts`, so `pnpm ateam` breaks on the first cross-file import. `rewriteRelativeImportExtensions: true` resolves it: source says `./a.ts`, and `tsc` emits `./a.js`. Verified in both directions. This is a repo-wide convention and is expensive to change after fan-out, which is why it is decided here rather than discovered by five agents simultaneously.

**Filesystem access goes through a choke point, in tests too.** `src/corpus/fs.ts` in production; `tests/helpers/` in tests. The ESLint restriction covers seven routes — `fs`, `fs/*`, `node:fs`, `node:fs/*`, dynamic `import()` of any of them, and `createRequire`. An earlier version used `paths` rather than `patterns` and caught only the `node:`-prefixed forms, leaving the bare `fs` wide open with a fully write-capable module.

**Use namespace imports for `fs`, never named bindings.** `import { readFileSync } from 'node:fs'` captures the function reference at module load, which bypasses the runtime corpus guard in `tests/setup.ts`. `import fs from 'node:fs'` plus `fs.readFileSync(...)` resolves the property at call time and stays in the guard's path.

## The isolation defect, recorded because the lesson generalises

The first version of `tests/setup.ts` put the HOME redirect and fetch stub inside `beforeAll()`. Vitest imports test modules **before** `beforeAll` callbacks run, so any module-scope constant saw the real environment. Demonstrated with a probe:

```
AT_IMPORT=/Users/tlj/.claude/projects
VISIBLE_AT_IMPORT=true                      ← the real 1.2GB corpus
IN_TEST=/var/folders/.../ateam-test-home-IivkVf/.claude/projects
```

The bypass is not exotic. `const CORPUS_ROOT = join(homedir(), '.claude', 'projects')` at module scope is the natural way to write it and is exactly what `src/corpus/` needs — so five parallel agents would each have written it.

Worse, **the guard's own test could not catch it**, because it resolved `homedir()` inside the `it()` body, the one timing where protection is always active. That is the generalisable lesson: a test written for how a guard is _meant_ to be used will not exercise how it actually gets bypassed. The test now captures at module scope, which is the timing that failed.

Two fixes, layered:

1. `tests/setup.ts` runs everything at **module scope**. `setupFiles` are evaluated before test modules, so the mutation lands first. Do not move it into a hook.
2. A **runtime guard** wraps the `fs` read entry points and throws `CorpusAccessError` on any path under the real corpus root, captured before the redirect. This catches what ordering cannot — a module that hardcoded the path, or captured it before setup ran.

- `noPropertyAccessFromIndexSignature` is deliberately **not** enabled. It is noisy against loosely-typed JSON payloads, which is most of what the corpus reader touches.
- `fast-check` is a dependency addition beyond the spec's list, so it is called out here per the spec's "ask first" boundary. It is dev-only with no runtime footprint, and it is justified by **two** tests, not five:
  - **Copy-on-write** — mandated by the spec, and the milestone's only "Never" (never overwrite a revision) that has no other enforcement beyond the SQLite triggers. Hand-rolled generators are where property tests go to die.
  - **Parser totality** — arbitrary bytes never throw; every input maps to `parsed | skipped(diagnostic)`. This is the "1.2GB with corrupt lines must not halt a scan" requirement expressed as a law rather than a handful of examples.

  Three candidates were considered and dropped. _Sampling determinism_ needs one test that runs `label sample --seed 42` twice and diffs — which criterion 3 already specifies. _Token partition invariance_ over generated integers tests that addition is associative. _Tree-walk laws_ are better served by the bidirectional differential (build root→leaf in production, walk leaf→root in the test, require agreement) on real branched fixtures. An honest two-test justification is more persuasive than an inflated five.

- The spec's example Zod snippet used `z.string().uuid()` and `z.string().datetime()` — Zod 3 idioms; Zod 4 spells them `z.uuid()` and `z.iso.datetime()`. **The snippet has been corrected in place**, along with a substantive bug in its filter logic (it treated array content as non-human, dropping 7 real prompts). An ADR footnote saying "this code sample is wrong but otherwise fine" would be worse than fixing the sample, because the sample is what gets copied.
