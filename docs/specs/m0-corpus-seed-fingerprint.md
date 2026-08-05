# Spec: M0 — corpus, seed, and fingerprint

Status: draft, awaiting review. Written 2026-08-03 against `docs/intent/ateam.md` (authoritative on intent) and `docs/ideas/ateam.md` (authoritative on research grounding and milestone structure).

This spec covers **M0 only**. Tracks A, B, and C get their own specs when they start. Where this spec contradicts the idea doc on a factual claim about the corpus, this spec wins and the correction is recorded under "Corrections to the source docs" — those corrections were measured, not reasoned.

## Objective

Build the foundation layer that every later milestone depends on: a reader over the existing Claude Code corpus, a hand-labeled evaluation set, and a copy-on-write fingerprint store — plus the first-run report that makes all three visible.

**Why this first.** The idea doc's structural argument: the Record layer already exists on disk. The detection and consolidation pipeline can be built and falsified against real historical data before a single agent runs inside the app. M0 is what makes that possible, and it unblocks everything.

**Who it is for.** The author, primarily and honestly. Open source so others can use it.

**M0 is a feature, not a test harness.** The same extraction pipeline serves three jobs, and all three ship:

1. Seeding the fingerprint.
2. Producing the retrospective baseline that replaces weekly A/B testing as the measurement story.
3. Providing the replay corpus that falsifies the thesis in M1.

**What success looks like.** Running one command against the real corpus produces a report the author reads cold and recognizes as true — and a labeled dataset precise enough that M1's classifier can be scored against it rather than vibed.

### Deliberately not in M0

No agents. No orchestration. No UI beyond terminal output and a written report. No policy detection, consolidation, or compilation — that is Track A, gated on M0's labeled set existing. No Tauri shell — that is B1.

Build order follows the idea doc's M1 gate (loop before shell), not the intent doc's day-one promotion of Track B. The intent doc's precedence rule governs _what the product is for_, not what gets built in which week; interface quality remains a headline criterion for what eventually ships.

## Tech stack

Versions verified against the npm registry and the local machine on 2026-08-03. See `docs/adr/0001-toolchain.md` for the full rationale and the typescript-eslint fallback ladder.

| Concern | Choice | Rationale |
| --- | --- | --- |
| Language | TypeScript **7.0.2**, strict | Go-native rewrite, stable since July 2026. `strict` is now the default; `moduleResolution: node10`, `baseUrl`, and `target: es5` are **hard errors** |
| Runtime | Node **24.19.0** | Current LTS line; where `node:sqlite` reached RC |
| Package manager | pnpm 10.x | Global preference |
| Database | SQLite via `better-sqlite3` **13.0.2** | Chosen over `node:sqlite` for the stability guarantee (that one is still Stability 1.2 RC) and the `.transaction()` helper. Same file the Rust shell reads at B1 |
| Validation | `zod` **4.4.3** | Measured 5× cheaper than `JSON.parse` itself on real corpus records |
| Test runner | Vitest **4.1.10** | Global preference |
| Property tests | `fast-check` (dev only) | Two tests: the CoW property test this spec mandates, and parser totality. See ADR-0001 |
| Classifier | Anthropic API via `@anthropic-ai/sdk` | Haiku 4.5 for bulk labeling, Sonnet 5 for adjudication |
| CLI parsing | plain `node:util parseArgs` | No framework for eight commands |
| Lint / format | ESLint **10.8.0** flat config + Prettier | Type-aware linting is at risk under TS 7.0 — see ADR-0001 |

**Dependencies are additions, so they are listed here explicitly:** `better-sqlite3`, `@anthropic-ai/sdk`, `zod`, `vitest`, `fast-check`, `typescript`, `eslint`, `prettier`. Nothing else without asking.

**TypeScript 7.0 ships no programmatic API** (it arrives in 7.1), and `typescript-eslint@8.66` throws outright on TypeScript ≥ 7. Full type-aware linting nonetheless works, via the `@typescript/typescript6` compat package running side-by-side: the name `typescript` is aliased to it so every tool needing the API resolves there, while TS 7 installs as `@typescript/native` and keeps the `tsc` binary. ADR-0001 records the mechanism, what failed, and the revisit trigger. **The alias reads backwards in `package.json` and must not be "corrected"** — `pnpm typecheck` runs real TypeScript 7.0.2 and is the authoritative type gate.

**Why not Rust.** The idea doc names Tauri + Rust + SQLite as the stack. That is the _shell_ (B1). M0 explicitly requires no app, and a JSONL reader plus a classifier plus a versioned store is faster to falsify in TypeScript. B1 reads the same SQLite file; M0 stays a CLI rather than being ported.

## Commands

```
Install:      pnpm install
Build:        pnpm build            # tsc --build
Typecheck:    pnpm typecheck        # tsc --noEmit
Test:         pnpm test             # vitest run
Test (watch): pnpm test:watch       # vitest
Coverage:     pnpm test:coverage    # vitest run --coverage
Lint:         pnpm lint             # eslint . --max-warnings 0
Lint (fix):   pnpm lint:fix         # eslint . --fix
Format:       pnpm format           # prettier --write .
```

Application commands:

```
pnpm ateam corpus scan [--source <path>] [--since <ISO date>] [--full]
    Walk the corpus, parse, and load into SQLite. Idempotent; re-scanning
    updates rather than duplicates. --full includes subagent transcripts.

pnpm ateam corpus stats
    Counts by project, session, day, model, prompt source. Sanity check
    that the reader saw what is actually on disk.

pnpm ateam label sample --n 200 --seed <int> --out <path>
    Draw a reproducible random sample of human prompts for hand labeling.

pnpm ateam label review [--file <path>]
    Terminal UI to label sampled prompts. Resumable.

pnpm ateam label report
    Inter-rater agreement and class balance against the machine pass.

pnpm ateam fingerprint extract [--as-of <ISO date>]
    Run extraction, write a new CoW revision. Never overwrites.

pnpm ateam fingerprint diff <rev-a> <rev-b>
    Show what changed between two revisions and when.

pnpm ateam report first-run [--out <path>] [--categories <list>]
    Render the first-run report. This is the product moment.
```

## Project structure

```
src/
  domain/          Types only. Zero imports. The pinned vocabulary every module shares.
  corpus/          Reader over ~/.claude/projects. Parse, normalize, filter.
    schema.ts        Zod schemas for JSONL record types
    fs.ts            The ONLY importer of node:fs. Opens read-only.
    lines.ts         Buffer-based JSONL line splitting
    walk.ts          Filesystem traversal, depth-aware
    text.ts          humanPromptText, extractText, promptSha256. The filter,
                     owned in one place because four modules need it.
    normalize.ts     Raw record -> canonical Prompt / Turn / Session
    filter.ts        Human-authored prompt detection (see Domain rules)
  store/           SQLite: migrations, queries, CoW revision machinery
    migrations/      Numbered, forward-only .sql files. 0001_init.sql IS the
                     canonical schema; there is no second copy.
    db.ts            openStore: pragmas, migrations, the four sub-APIs
    cow.ts           Bitemporal revision read/write
  llm/             Classifier interface + live and recorded implementations (ADR-0002)
  label/           Sampling, terminal labeling UI, agreement stats
  fingerprint/     Extractors, one module per category
  report/          First-run report rendering
  app/             Use-case layer: composes corpus + store for a CLI command
                   (arg parsing/validation, the scan driver, stats rendering).
                   See correction 14.
  cli/             Command wiring; thin, no logic
tests/
  unit/            Pure-function tests; no filesystem, no network
  integration/     Against fixtures/ and a temp SQLite file
  setup.ts         Sandboxes HOME, stubs fetch, guards the real corpus path.
                   Runs at MODULE SCOPE — see ADR-0001.
  helpers/
    tmp.ts         Temp dirs and temp DB paths, auto-cleaned
    fixtures.ts    Fixture path resolution and reading
fixtures/
  corpus/          Small hand-built JSONL files covering known edge cases
  golden/          Expected normalizer output, committed
  llm/             Recorded classifier responses for tests
scripts/
  privacy-guard.mjs  Blocks private data from being committed
docs/
  intent/          Confirmed intent (authoritative on purpose)
  ideas/           Research grounding and milestones
  specs/           This file and its successors
  adr/             Architecture decision records
  protocols/       Pre-committed measurement protocols
data/              GITIGNORED. Local SQLite, labeled sets, generated reports.
```

Two directories are additions to the original six. `src/domain/` is types-only with zero imports — the one legitimately shallow module, existing because five concurrent agents need a single place for shared shapes that creates no import cycles. `src/llm/` is justified in ADR-0002: both `label/` and `fingerprint/` need the classifier, and it carries all the machinery (caching, concurrency, retry, escalation) that the measured cost profile says matters.

**`data/` is gitignored and this is a hard rule.** The labeled evaluation set and the fingerprint contain the author's real prompts verbatim. The repo is public. Committing labeled data publishes three weeks of private working history.

## Code style

One real snippet beats three paragraphs. This is the shape:

```typescript
import { z } from 'zod'

/**
 * A user-role record in the transcript is NOT necessarily something a human
 * typed — tool results are written with role "user" too. Roughly 96% of
 * user records in the corpus are tool-result echoes.
 */
const TextBlock = z.looseObject({ type: z.literal('text'), text: z.string() })

const UserRecord = z.looseObject({
  type: z.literal('user'),
  uuid: z.uuid(),
  parentUuid: z.uuid().nullable(),
  sessionId: z.string(),
  timestamp: z.iso.datetime(),
  cwd: z.string(),
  gitBranch: z.string().optional(),
  isSidechain: z.boolean().default(false),
  promptSource: z.enum(['typed', 'queued', 'suggestion_accepted', 'sdk', 'system']).optional(),
  origin: z.looseObject({ kind: z.string() }).optional(),
  message: z.looseObject({
    role: z.literal('user'),
    content: z.union([z.string(), z.array(z.unknown())]),
  }),
})

type UserRecord = z.infer<typeof UserRecord>

const HUMAN_SOURCES = new Set(['typed', 'queued', 'suggestion_accepted'])

/**
 * The text a human actually composed, or null if this record is not a human
 * prompt. Returns the text rather than a boolean because array-content
 * prompts need their text blocks extracted, and every caller needs the
 * same extraction — see "Prompt text extraction" below.
 */
export function humanPromptText(record: UserRecord): string | null {
  if (record.origin?.kind !== 'human') return null
  if (!record.promptSource || !HUMAN_SOURCES.has(record.promptSource)) return null

  const { content } = record.message
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  // Array content: a typed prompt with attachments (pasted screenshots).
  // Concatenate the text blocks in order; non-text blocks carry no prompt.
  const text = content
    .map((block) => TextBlock.safeParse(block))
    .filter((r) => r.success)
    .map((r) => r.data.text)
    .join('\n')
    .trim()

  return text.length > 0 ? text : null
}
```

**Array content is a human prompt.** Measured over the full depth-1 corpus: of 974 records passing the origin and source checks, 967 carry string content and **7 carry an array** — every one of them a `[text, image]` pair, i.e. a typed prompt with a pasted screenshot ("can you extract the content from this image? [Image #1]").

Treating array content as non-human loses 0.72% recall. That magnitude is the reason this is spelled out rather than left to the implementer: seven missing prompts across 1.2GB is wrong, but a 50-record spot-check would very likely see none of them. It is exactly the size of error that ships.

**Prompt text extraction is defined once, here, and shared.** The normalizer stores this text, and the labeling tool hashes it to detect misalignment. If the two disagree about whether to join blocks with a newline or trim the result, every label row fails its checksum. The rule: concatenate `text` blocks in document order joined by `\n`, trim, and treat empty as not-a-prompt. Non-text blocks contribute nothing — the `[Image #N]` marker a human sees is rendered by Claude Code, not stored in the record.

**Trimming applies to both content shapes, and the snippet above was corrected to say so.** An earlier draft trimmed only the array branch, so `"  hi  "` as a string and `[text("  hi  ")]` as an array — the same prompt as far as the human who typed it is concerned — produced different text and therefore different SHA-256 values. That is the checksum misalignment this paragraph exists to prevent, reintroduced by the reference implementation itself. The rule in prose was always "trim"; only the code disagreed. See correction 8.

**This function lives in `src/corpus/text.ts` and nowhere else.** It is not the normalizer's to own: three Phase 1 workstreams and Phase 2 all need it, and the filter below is a three-way AND whose other two clauses are stated separately, which makes it easy to implement half the rule and believe it is the whole one. `humanPromptText` takes structural fields rather than a Zod-inferred record, so `corpus/schema.ts` can depend on it without it depending back.

Conventions:

- **Strict TypeScript.** No `any`, no non-null assertions outside tests. This is itself one of the top-six measured standing preferences (25 restatements, 4 projects) — the repo should obey the rules it exists to enforce.
- **Parse, don't validate.** Zod at the JSONL boundary; internal code takes proven types. The corpus is an untrusted external format that changes between Claude Code versions.
- **Named exports only.** No default exports.
- **Deep modules, narrow interfaces.** `corpus/` exposes `scanCorpus(opts): AsyncIterable<Session>` and hides traversal, parsing, and filtering entirely.
- **Comments explain why, not what.** The comment above earns its place because the 92% fact is genuinely surprising and a future reader will otherwise "simplify" the filter away.
- **Errors carry context.** A malformed line reports file path and line number, then skips — a 1.2GB corpus with a handful of corrupt lines must not halt a scan.
- **No manual line wrapping in prose.** Markdown paragraphs are one continuous line.

## Domain rules the corpus imposes

These were measured against the live corpus on 2026-08-03 and are the spec's most consequential content. Implementations that get them wrong produce plausible, wrong numbers.

### Human prompts are a small minority of user records

A full census of the depth-1 corpus: **974 human prompts out of 26,797 user records — 3.63%.** Across all depths the same 974 sit among 84,409 user records, or 1.15%, since subagent transcripts are almost entirely tool-result traffic.

The records that make up the difference carry no `promptSource` at all and are overwhelmingly `tool_result` content wearing the user role. **Filtering on `type === "user"` alone overcounts human prompts by roughly 27×**, and every downstream percentage inherits the error silently — with no crash and no obviously wrong output.

The filter requires all three of: `origin.kind === "human"`, a `promptSource` in `{typed, queued, suggestion_accepted}`, and non-empty prompt text (string content, or an array carrying at least one non-empty text block — see the code-style section). The eleven combinations that actually occur in the corpus, and which of them are human, are tabulated under "The filter test table".

`sdk` and `system` prompts are machine-authored and excluded from feedback analysis, but retained in the store — they are needed for token accounting and session reconstruction.

### The corpus is nested, and the nesting is meaningful

Current on-disk distribution:

| Depth below `~/.claude/projects/` | Files | What they are |
| --- | --- | --- |
| 1 (`<project>/<session>.jsonl`) | 593 | Top-level sessions — where humans type |
| 3 (`<project>/<session>/subagents/agent-*.jsonl`) | 971 | Subagent transcripts |
| 5 | 929 | Nested subagent transcripts |

Total 2,493 files, 1.2GB, 40 project directories, **as of 2026-08-03**.

These counts grow every day the author uses Claude Code — two days later the same measurement returned 2,501 files and 595 at depth 1. Treat every absolute number in this spec as a snapshot for orientation, never as a constant to assert against. Criterion 1 compares `corpus stats` to a `find` run executed at the same time, which is why it is expressed as agreement rather than as a target.

The idea doc specifies `~/.claude/projects/*/*.jsonl`, which reaches only the 593 top-level files. **For human-prompt extraction that glob is correct** — subagents have no human in the loop. **For token and cost accounting it is wrong**, and it undercounts by roughly 4× in file terms. Since the intent doc makes live per-agent cost telemetry a headline success criterion, and the intent doc also establishes that specialists spin up subagents at will, subagent transcripts must be readable.

Resolution: `scan` walks depth 1 by default and records subagent files as linked children without parsing their bodies; `--full` parses them. Prompt extraction never reads below depth 1.

**M0's first-run report is generated from a `--full` scan**, so that the cost figures cover the whole corpus rather than the 24% of files that sit at depth 1. This settles three otherwise-undefined scopes: criterion 7's baseline metrics, the report's billable-equivalent token figure, and the denominator of `corpus verify`'s human-prompt rate check — which is **always depth-1 user records**, regardless of how the store was loaded, because subagent transcripts are dense with tool-result records and contain no human prompts by construction. A band written without that denominator fails a correct implementation the moment someone passes `--full`.

### Token usage is four numbers, not one

The assistant `usage` object carries `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens` separately, plus a nested `iterations` array. An observed record: `input_tokens: 2` alongside `cache_read_input_tokens: 20,643` and `cache_creation_input_tokens: 25,180`.

Reporting `input_tokens` alone as "tokens consumed" understates that turn by four orders of magnitude. The store keeps all four columns; any aggregate must state which it sums. The report card's canonical figure is **billable-equivalent tokens**, computed per model with cache reads weighted at their actual discount, and the raw columns stay queryable.

### Sessions form trees, not lists

Every record carries `uuid` and `parentUuid`. Conversations branch — rewinds and edits create siblings. The reader reconstructs the tree and, for prompt extraction, walks only the path to the _final_ leaf, so abandoned branches are not double-counted as repeated feedback. This matters directly: the headline "150+ restatements" claim would inflate if abandoned branches were counted.

**`last-prompt` is an append-only checkpoint stream, not a session attribute.** Measured over a 120-file sample: 111 files carry _more than one_ `last-prompt` record, each with a distinct `leafUuid`; one observed file has 38. Claude Code writes one after each turn. Nine files carry exactly one, and none carry zero — but a crashed or killed session can produce zero, so the fallback is required.

The selection rule, stated so five agents do not each invent one:

1. Take the **last `last-prompt` record by position in the file**, and use its `leafUuid`. File order, not timestamp order — `last-prompt` records carry no timestamp.
2. If that `leafUuid` does not resolve to any uuid-bearing record in the session, fall back to rule 3 and record a `missing-leaf` anomaly.
3. If there is no `last-prompt` record at all, use the uuid-bearing record with the latest `timestamp` as the leaf, and record a `missing-leaf` anomaly.

`corpus verify` reports the anomaly rate. A high rate means the selection rule is wrong, not that the corpus is broken.

Two `last-prompt` shapes exist — `{leafUuid, sessionId, type}` and `{lastPrompt, leafUuid, sessionId, type}`. Both are valid; only `leafUuid` is read.

### Most record types carry no `uuid`

Measured 2026-08-03 over a 150-file sample, extended 2026-08-04 by a full-corpus pass. Full table and addendum in `docs/adr/0003-record-identity.md`.

Only **four** types carry a `uuid` field: `user`, `assistant`, `attachment`, `system`. Every other type — `last-prompt`, `ai-title`, `mode`, `permission-mode`, `queue-operation`, `file-history-snapshot`, `agent-name`, `pr-link`, `file-history-delta`, `relocated`, `worktree-state`, `bridge-session`, `frame-link`, `started`, `result` — has none. They are session-level annotations, not conversation nodes, and have no place in a parent/child tree.

The heading no longer states a count. It said "Seventeen record types, and thirteen carry no `uuid`" until the full-corpus pass found two more, which is the second time a numeral in this section went stale — see corrections 6 and 11. The four uuid-bearing types are the stable fact; the length of the other list is not.

Consequence for the schema: `records.uuid` is a primary key, and only uuid-bearing records are inserted. The rest are counted per type and never inserted. `last-prompt` is still read for its `leafUuid`, as a session attribute.

**Seven of these types were absent from the first draft of this spec**, written days earlier. That is the argument for unknown-type tolerance in one sentence: the reader must tolerate unknown `type` values without failing, because Claude Code adds record types between versions and a hard schema failure on an unrecognized type turns a routine upgrade into an outage. Unknown types are counted and reported by `corpus stats`, never fatal.

### `iterations` is redundant with top-level `usage`

Token accounting reads top-level `usage` and **ignores `iterations` entirely** — measured, not assumed. Evidence and reasoning in `docs/adr/0003-record-identity.md`.

A fixture in which the two disagree pins the decision, so that if Claude Code ever emits `iterations` with length ≥ 2 the question is re-answered rather than silently mis-summed. Guessing that top-level _excluded_ iterations would have doubled every token figure in the report — a plausible-looking number, wrong by exactly 2×, with nothing to crash.

## Testing strategy

**Framework.** Vitest. `tests/unit/` for pure functions; `tests/integration/` against `fixtures/` and a temp SQLite file.

**No test touches `~/.claude/projects/` and no test calls the Anthropic API.** The real corpus is private and mutable; a test that reads it is neither reproducible nor safe to run in CI. Classifier calls are behind an interface with a recorded-fixture implementation for tests.

**Coverage.** 90% line coverage on `src/corpus/` and `src/store/cow.ts` — these are the layers whose bugs are silent and poison everything downstream. 70% elsewhere. Coverage is a floor for review attention, not a goal in itself.

**Fixtures are the real deliverable.** `fixtures/corpus/` holds hand-built JSONL covering every edge case named above: a tool-result record wearing the user role, an unknown record type, a branched conversation with an abandoned path, a malformed line mid-file, a session with cache-heavy token usage, a subagent transcript at depth 3. Each fixture file carries a header comment naming the case it exists to prove.

**Golden tests.** `fixtures/golden/` holds expected normalizer output as committed JSON. A normalizer change that alters output must alter a golden file in the same commit, which makes the change reviewable in the diff.

**Which level catches what:**

| Concern | Level |
| --- | --- |
| Human-prompt filtering | Unit, table-driven — see "The filter test table" below |
| Conversation-tree reconstruction | Unit, on branched fixtures, bidirectional (root→leaf and leaf→root must agree) |
| Token aggregation arithmetic | Unit + property (partition invariance) |
| Migration forward-compatibility | Integration, temp DB |
| CoW never overwrites | Integration — property test: after N extractions, N revisions exist and all prior reads are unchanged |
| Scan idempotency | Integration — scan twice, assert identical row counts |
| Corrupt-line resilience | Integration + property (parser totality: arbitrary bytes never throw) |
| Extraction quality | Not unit-testable. Human review of the first-run report per `docs/protocols/report-scoring.md`. |

### `corpus verify` — reconciliation against the real corpus

Fixtures prove the code does what its author thinks. They cannot prove that what the author thinks matches the corpus. Three domain rules here produce **plausible but wrong numbers** when implemented subtly incorrectly — no crash, just quietly poisoned percentages flowing into every downstream claim.

So `corpus verify` gives every silently-wrong-able number a second computation that **shares no code with the production path**. It runs on the author's machine only, never in CI, and its output is the evidence for closing M0.

| Check | The failure it catches |
| --- | --- |
| File/session/project counts vs `find`, ±1% | Missed files, wrong glob depth |
| Human-prompt share **of depth-1 user records** within **[2%, 8%]** | The 27× overcount. Filtering on `type === "user"` alone reads ~100% and trips instantly |
| Independent ~10-line filter reimplementation (raw `JSON.parse`, no Zod) must match exactly | Zod-layer artifacts only: a `.default()` silently rewriting a field, or a schema rejection reclassifying a human prompt as malformed **before the filter ever sees it** — invisible to any test of `humanPromptText` itself |
| `jq` four-way token sums vs SQL aggregates, integer-exact | Missed files, double-counting on rescan, a dropped column |
| Abandoned-branch prompt count **> 0** | A degenerate tree walk. If the delta is zero across 1.2GB, the walk is treating files as flat lists — rewinds demonstrably exist in three weeks of heavy use |
| `cache_read` total **>** `input` total | Summing only `input_tokens` into the headline figure. One observed record has `input: 2` against `cache_read: 20,643`; getting this wrong understates cost by ~1000× and no fixture can catch it |
| Schema-rejection rate < 0.1% of **parsed** lines | Good records vanishing into the malformed bin — the 27× error in reverse |
| Double-scan row-count identity | Broken idempotency |

Diagnostics must **distinguish JSON-parse failure from schema rejection**, with per-field rejection reasons ranked in `corpus stats`. The two have different causes and different fixes, and collapsing them hides the second.

**Every rate in this table names its denominator, and this is not pedantry.** The human-prompt share is 3.63% of depth-1 user records but **1.15% of all-depth user records** — so a band written without a denominator fails a _correct_ implementation the moment someone scans with `--full`. Subagent transcripts are dense with tool-result user records and contain no human prompts by construction, which drags the ratio down without anything being wrong.

**What this harness does not catch.** The independent reimplementation controls for validation-layer artifacts. It does **not** catch both implementations sharing a misreading of this spec — they are transcriptions of the same sentences, written by the same agent, in the same session. That failure mode has exactly one defense in M0: the stratified human spot-check in criterion 2. Which is why that check is worth more attention than its size suggests.

### The filter test table

The filter is a three-way AND over `promptSource`, `origin.kind`, and content shape. An exhaustive cross-product would be 6 × 3 × 3 = 54 rows, and 43 of those combinations **do not occur in the corpus** — asserting that a three-way AND behaves like a three-way AND, 43 times.

Test the 11 combinations that actually occur, plus the constructed cells that discriminate between correct and plausibly-wrong implementations. Each row carries its real frequency, so the table also documents what the corpus contains:

| `promptSource` | `origin.kind` | content | count | human? |
| --- | --- | --: | --: | --- |
| _absent_ | _absent_ | array, no text | 24,631 | no — the tool-result bulk |
| `typed` | `human` | string | 853 | **yes** |
| `system` | `task-notification` | string | 563 | no |
| `sdk` | _absent_ | string | 388 | no |
| _absent_ | _absent_ | array + text | 119 | no |
| `suggestion_accepted` | `human` | string | 101 | **yes** |
| _absent_ | _absent_ | string | 101 | no |
| `system` | _absent_ | string | 25 | no |
| `queued` | `human` | string | 13 | **yes** |
| `typed` | `human` | array + text | 7 | **yes** — the pasted-screenshot case |
| `sdk` | `human` | array + text | 3 | no — **the discriminating cell** |

That last row is the one worth building the table around. `sdk` with `origin.kind: human` is the combination that an OR-instead-of-AND implementation, or one that trusts `origin` alone, gets wrong. It occurs three times in 1.2GB. Constructed rows should extend it: `typed` with a non-human origin, and a human origin with an array carrying no text block.

**The sample draws from final-path human prompts only.** Abandoned-branch prompts are text the author rewound and replaced, so labeling them would score M1's classifier against retracted input. This narrows the denominator of the labeled set and is therefore recorded rather than left to the implementer.

**The evaluation set is the real quality gate.** ~200 hand-labeled prompts, sampled reproducibly by seed, labeled by the author. Every M1 classifier scores precision and recall against it. M0's job is to produce it, not to use it. Label schema follows the idea doc's measured taxonomy: is-feedback (bool), executable / judged / one-off, cross-project (bool), process vs output, polarity.

The idea doc's own numbers came from 4 independent agents over a 320-prompt sample. That machine pass is reproducible as a baseline, but the hand-labeled set is what M1 is scored against — a classifier scored against another classifier's labels measures agreement, not correctness.

## Boundaries

**Always:**

- Treat `~/.claude/projects/` as strictly read-only. Open files read-only at the syscall level.
- Write every fingerprint change as a new CoW revision with a timestamp and a pointer to what it superseded.
- Typecheck and lint clean before any task is called done.
- Keep generated data in `data/`, which is gitignored.
- Fail loudly on schema violations in _our_ data; degrade gracefully on schema surprises in _corpus_ data.
- Make scans idempotent and resumable — 1.2GB takes a while and will be interrupted.
- Record the corpus reader's own version stamp alongside scanned data, so a reader-logic change is diagnosable later.

**Ask first:**

- Adding any dependency beyond the list in Tech stack.
- Changing the SQLite schema after the first migration ships.
- Anything that sends corpus content off the machine, including to the Anthropic API. The classifier does this by necessity — the boundary is that the _set_ of prompts sent is explicit and reviewable, never "the whole corpus, implicitly."
- Changing the human-prompt filter definition. It silently changes every historical number.
- Committing anything under `data/`.

**Never:**

- Write to, move, or delete anything under `~/.claude/projects/`.
- Overwrite a fingerprint revision. Copy-on-write is the entire diagnosability story — without it, "why is my agent behaving differently this week" has no answer.
- Commit the labeled evaluation set, extracted fingerprints, or generated reports.
- Let an agent write policy. M0 has no policy layer at all, and the human-approval edge stays the only write path when Track A arrives.
- Add telemetry, analytics, or crash reporting. Local-first is a constraint, not a preference.
- Ship an extractor whose output cannot be marked true or false by a human reading it.

## Success criteria

Specific and testable. M0 is done when all seven hold.

1. **Scan completeness.** `corpus scan` over the real corpus completes without unhandled errors and `corpus stats` reports file, session, and project counts matching an independent `find` count within 1%. Unknown record types are reported, not fatal.

   `corpus stats` must report **"files seen" and "files parsed" as separate numbers.** `find` sees every file, but a default scan _parses_ only those at depth 1 and _inventories_ the rest — roughly a 1:4 ratio. Collapsing the two invites someone to "fix" a false mismatch by loosening the check.

2. **Filter correctness.** **Zero disagreements** between `humanPromptText` and human judgment of "did a person type this", over a stratified sample of **50 records the filter accepted and 50 it rejected**, judged without showing the filter's verdict. Any disagreement is investigated and either fixed or documented as a deliberate exclusion before M0 closes.

   Two deliberate departures from the obvious framing:

   _Stratified, not uniform._ A uniform sample of 100 user records at the measured 3.6% human rate contains roughly four positives and cannot measure precision at all.

   _A defect count, not a percentage._ The earlier draft of this criterion asked for ≥99% precision and recall. At n=50 the finest resolution on precision is 2%, so "≥99%" is satisfiable only by a perfect score — and recall is worse, since a 50-record rejected sample showing zero misses is consistent with true recall anywhere from ~94% to 100%. The instrument cannot resolve the bar it was asked to check. Zero-disagreements is the same standard stated in terms the sample can actually measure, and it bounds the error rate at roughly ≤6% with 95% confidence.

   This is the _only_ check in M0 that catches the implementation and the spec sharing a misreading — `corpus verify`'s independent reimplementation does not, because it is a transcription of the same sentences. Worth the hour it takes.

3. **Reproducibility.** `label sample --seed 42` twice produces byte-identical output. `corpus scan` run twice produces identical row counts.

4. **Labeled set exists.** ≥200 prompts labeled against the full schema, with class balance reported.

   "A defensible range" is fixed by a **procedure** committed here, not by a number — because the obvious number is stale. The 16.6% anchor was measured on the 19-project corpus, which has since roughly doubled, so a band built on it would flag a legitimately shifted rate and force exactly the "explained away" failure this criterion guards against.

   The procedure, pre-committed:

   1. Before hand-labeling, run the machine pass over the **current** corpus with the parameters recorded in `data/labels/machine-run.json` (n, seed, model, prompt hash). Its observed feedback rate is the prior _p_.
   2. `label report` flags an observed hand-labeled rate outside _p_ ± 3σ, where σ = √(_p_(1−*p*)/200) — a band of roughly ±7.9% at p ≈ 0.166, where σ ≈ 2.6%.
   3. The band is computed and written to disk **before** the first hand label is entered, and its value is committed. A flag means the filter or the sample is wrong, and is investigated before M0 closes.

   Step 3 is what makes this a pre-commitment rather than a post-hoc rationalisation, and it satisfies the standing rule in `docs/protocols/report-scoring.md`: the threshold exists in a commit that predates the measurement it gates.

5. **CoW holds under stress.** Property test: after 50 extraction runs, 50 revisions exist, every prior revision reads back byte-identical, and `fingerprint diff` between any two produces a correct changeset.

6. **The first-run report is falsifiable.** The author reads the report cold and marks every claim **true / false / unfalsifiable**. Gate: **≥70% true and ≤15% unfalsifiable**. The idea doc names the specific failure mode — a fingerprint extracted from 963 prompts reads convincingly whether or not it is correct. A high unfalsifiable count means the extractor is producing horoscopes, and that is a failure even if the report feels accurate.

   The procedure is `docs/protocols/report-scoring.md`, committed before any report exists. Three mechanisms make this a real gate rather than a self-administered exam: every claim must carry a denominator, ≥3 resolving evidence refs, and a non-empty `falsifiedBy` or it does not render; scoring is blind-first, with evidence withheld on the first pass; and the renderer injects **decoy claims** — real ones with counts halved or projects swapped. **If perturbed-count decoys are marked true, the gate result is void**, because the reader is agreeing with plausibility rather than checking, which is exactly the mechanism horoscopes exploit.

7. **The retrospective baseline exists.** For each of the top six measured standing preferences, the report gives restatement count, session span, day span, and project count. This is the pre-install control group that replaces weekly A/B testing, so it must be computed and stored, not merely displayed.

**The M0 exit question:** can Track A be built and scored without touching the real corpus again? If the labeled set and fixtures are insufficient for that, M0 is not done regardless of the checklist.

## Corrections to the source docs

Measured on 2026-08-03; recorded so the source docs can be updated rather than quietly diverging.

1. **The glob in M0 is too narrow for cost accounting.** `~/.claude/projects/*/*.jsonl` reaches 593 of 2,493 files. Correct for human prompts, wrong for token telemetry. See "The corpus is nested."

2. **Corpus scale has roughly doubled.** The docs cite 19 projects / 395 sessions / 811MB over 21 days. On disk today: 40 project directories, 2,493 JSONL files, 1.2GB. The docs' percentages were computed on a 320-prompt sample and remain valid as sampled findings; the absolute counts are stale. Re-running the machine pass on the current corpus is cheap and worth doing.

3. **"Claude Code already writes most of this to disk — so this layer is largely a reader, not new instrumentation" understates the work.** True for raw capture, misleading about effort: the tree reconstruction, human-prompt filtering, and four-way token accounting are all non-trivial and all silently wrong if skipped. The layer is a reader plus a normalizer, and the normalizer is where the bugs live.

4. **"Proposed policy delta is an unnamed primitive"** — flagged as an open modeling gap in the idea doc. It does not surface in M0 (no policy layer), but Track A's spec must name and model it before A2.

5. **This spec's own stack table was stale within days of being written.** TypeScript is at 7.0.2, not 5.x, and TS 7 turns three formerly-legal tsconfig options into hard errors. Node is at 24, not 22. Corrected above; rationale in ADR-0001. The general lesson is worth keeping: version claims decay faster than design claims, so a spec should name what it verified and when.

6. **Seven record types were missing and thirteen carry no `uuid`.** See the domain rules above and ADR-0003. This is the correction with the most schema impact — a `uuid` primary key spanning all record types would reject the majority of them.

7. **The `iterations` array is redundant, and guessing otherwise would have doubled every token figure.** Measured, not reasoned. See ADR-0003.

8. **This spec's own reference implementation of `humanPromptText` trimmed array content but not string content.** The prose beside it said "trim" without qualification, so the code and the paragraph describing it disagreed. The consequence is narrow and severe: identical human input reaching the corpus in the two different content shapes would hash differently, and `labels.prompt_sha256` would fail for reasons no one could trace back to a whitespace rule. Corrected above to trim both. This is a change to the human-prompt filter definition — the "Ask first" list names that explicitly — so it is recorded here rather than absorbed into an implementation.

9. **`schema.sql` and `migrations/` were listed as separate artifacts.** They are one: `src/store/migrations/0001_init.sql` is the canonical schema, and the duplicate is gone. Two files with identical content and nothing enforcing their agreement is drift with extra steps, and it goes wrong at migration 0002 when someone updates one of them. Note also that `tsc --build` copies no `.sql`, so `pnpm build` runs `scripts/copy-assets.mjs` — without it the binary `package.json` points at cannot read its own schema, and no gate notices, because CI builds the binary but never runs it.

10. **Criterion 4's band named two mutually exclusive values.** It stated the rule as _p_ ± 3σ and then glossed it as "approximately ±2.6%", but σ = √(0.166 × 0.834 / 200) = 2.63%, so ±2.6% is **one** sigma and 3σ is ±7.9%. A pre-committed band that states two numbers is not a pre-commitment: whoever picked the reading after H1 ran would be picking the verdict, which is exactly the renegotiation the standing rule exists to make visible. Resolved in favour of 3σ, for three reasons. The rule is normative prose and the parenthetical is an illustration labelled "approximately"; a 1σ band flags roughly a third of _correct_ outcomes, which would train the reader to explain away a flag — the failure criterion 4 names in its own opening paragraph; and `computeFeedbackRateBand` in `src/label/agreement.ts` already computes `p ± 3σ`, so this makes the spec describe the code rather than requiring the code to change. Corrected above. Recorded here rather than absorbed silently because it is a gate threshold, and this correction predates the measurement it gates (H1, `ateam-59k`).

11. **`started` and `result` were missing from the seventeen measured record types.** ADR-0003's census ran over a 150-file sample; a full-corpus pass on 2026-08-04 (2,580 files, 334,564 records) found two further uuid-less annotation types — `started` (926 records) and `result` (727). Both are now modelled. Left unmodelled they would have sat permanently in `unknownTypeCounts`, which is the same map a genuinely new Claude Code type would appear in, burying the signal that map exists to produce under a ~1,653:1 noise ratio. See the ADR-0003 addendum. The lesson is the one correction 6 already drew, at a larger sample size: this list decays, and a spec that names a count in a heading goes stale with it.

12. **A test cited this spec for a sentence this spec does not contain.** A docblock in `tests/integration/fixtures.test.ts` quoted, in quotation marks and attributed here, "goldens for normalizer output may be minimal; goldens for what schemas produce are in scope" — granting permission to skip a Phase 2 deliverable that the golden-tests paragraph above explicitly requires. The string exists nowhere in `docs/`. Deleted, with every assertion in that file kept. Recorded because of the shape of the failure rather than its size: an agent reading top-down finds documented permission, sourced to the governing document, and has no reason to go and check. A citation is worth exactly what its provenance is, and quoting a spec is the one thing a reader will not independently verify.

13. **ADR-0003's `iterations` trigger condition had already fired, unnoticed.** The ADR made "length ≥ 2" the event that forces token accounting to be re-answered, on the strength of a sample in which it never occurred; the full corpus contains 21 such records. The re-answer confirms the original decision — top-level `usage` is authoritative and disagrees with the iteration sums by up to 2× — so nothing downstream changes. What the episode changes is the standard for tripwires: one that nobody re-measures is a comment. See the ADR-0003 addendum.

14. **The structure table's `cli/` entry could not hold what it implied, and there was no other named home for it either.** "Command wiring; thin, no logic" reads as a place a scan driver could still live, thinly. It cannot: `src/cli/**` is excluded from coverage (`vitest.config.ts`) and the phase caps CLI files at ~100 lines, so anything with a decision in it would be untested by construction the moment it landed there. `src/corpus/` was not available either, on purpose — it deliberately does not know a store exists, and `scanCorpus` was designed as `ScanEvent`-in, nothing-out, so it has no seam for a store dependency to plug into. Neither gap was named anywhere, which meant Phase 3.1's CLI wiring had nowhere correct to put argument validation, the scan driver, or stats rendering. `src/app/` names the missing layer: the use-case composition of `corpus` + `store`, tested like ordinary code because nothing excludes it from coverage. Added to the structure table above. Phase 3.2's `corpus verify` and 4E's report renderer are expected to use it for the same reason, not just this phase's CLI. Recorded here because a structure table that implies a home no rule of its own permits is the kind of contradiction an agent resolves silently and differently each time, rather than the one way intended.

    While in this layer: `corpus stats --json` is not a convenience flag. The spec (line 334) requires `corpus verify`'s second computation to "share no code with the production path" — importing `openStore` and calling `corpusStats()` directly would share the entire query layer with the thing being checked, so piping `corpus stats --json` into a separate process is the only shape where "shares no code" is literally true. `corpus verify` is expected to consume it that way, not as an implementation detail a future refactor is free to bypass.

15. **The check-8 table row ("Double-scan row-count identity") reads as if `corpus verify` runs the scans itself, and it structurally cannot.** Line 337 requires `corpus verify` to share no code with the production path, and correction 14 above sharpens that into a literal constraint: importing `openStore` "would share the entire query layer with the thing being checked." A harness bound by that constraint cannot call `corpus scan` or open a `Store` to produce the two snapshots check 8 compares — doing so would be the harness quietly reinstating the exact coupling correction 14 exists to name.

    What `corpus verify` actually does is compare two OPERATOR-PRODUCED `corpus stats --json` snapshots, fenced by `CorpusStats.lastScanRunId` (`store/types.ts`) strictly increasing between them, so the check refuses to grade two dumps of one unchanged database — a fence check 8's own doc comment (`verify-types.ts`) already documents as the "test that cannot fail" guard, but which the spec's table row gives no hint is needed. The operator procedure this implies, and that any documentation or tooling for `corpus verify` should state explicitly: scan, `corpus stats --json > a.json`, scan again, `corpus stats --json > b.json`, then `corpus verify` on the pair. Recorded rather than silently absorbed into the implementation because the table row is the sentence a future reader of this spec meets first, and "double-scan row-count identity" reads as an instruction to the harness, not to the operator running it — exactly the kind of contradiction correction 14 already flagged once for a different row of this same document.

## Open questions

Carried into review; none block starting Task 1.

- **How far back should the corpus be read?** All of it, or a rolling window? The docs measure 21 days. Older data may be stale for the fingerprint but valuable for the retrospective baseline. Leaning: scan everything, let extractors apply their own recency weighting.

- **Does the fingerprint decay, and how?** Open in the idea doc and still open. CoW supplies the mechanism; the policy is undecided. M0 must not foreclose it — revisions carry an `as_of` timestamp so that any later decay policy has something to work with.

- **How much of the seed does the first-run report show?** Also open in the idea doc: full report, progressive disclosure, or opt-in per category. M0 needs a default to ship. Leaning: full report behind an explicit `--categories` filter, since the audience is the author and the strongest demo is the complete one.

- **Is 200 labeled prompts enough?** At a 16.6% feedback rate, 200 prompts yields ~33 feedback instances — thin for measuring per-class precision on a five-way taxonomy. Options: label 200 uniformly, or stratify to over-sample likely-feedback prompts and correct the weighting. Stratifying gives better class coverage at the cost of a more complicated agreement calculation.

- **Where does the machine pre-label sit?** Labeling 200 prompts by hand is slow. A machine pre-pass makes it fast but anchors the labeler toward the machine's answer, which corrupts the ground truth the whole gate depends on. Leaning: label blind, then compare — accept the cost.

## Next

Work is tracked in beads under the epic `M0 — corpus, seed, and fingerprint`. Run `bd ready` for the next unblocked task; the dependency graph encodes the phase barriers below, so `bd ready` returning a task means its prerequisites genuinely landed.

**Phase 0 — foundation** (one agent, hard barrier). Amend this spec and write the ADRs; scaffold plus the timeboxed TS 7 / ESLint spike; freeze the interface contracts in `src/domain/`; privacy guard, hooks, and test isolation.

**Phase 1 — five agents in parallel**, on disjoint file sets. Fixtures and Zod schemas and goldens; the store with migrations, batched load, and CoW; the walker and line reader; the LLM client; the label tooling.

**Phase 2 — the normalizer.** Depends only on fixtures. This is the highest-correctness-risk code in M0.

**Phase 3 — first live scan.** CLI wiring, `corpus verify`, then the real run against 1.2GB. Draw the label sample the moment it succeeds — hand labeling is the wall-clock long pole and everything downstream can overlap it.

**Phase 4 — extractors and report**, built in falsifiability order: deterministic categories first, so the claim-quality pattern is validated before it is replicated across six extractors.

**Phase 5 — the gate.** `docs/protocols/report-scoring.md`, run in full.

Three checkpoints are the author's own time, not implementation: hand-labeling ~200 prompts, the criterion-6 pilot on the standing-preferences category, and the final cold read. The last is where M0 either proves the seed works or reveals it produces horoscopes.
