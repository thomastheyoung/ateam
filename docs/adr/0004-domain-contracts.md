# ADR-0004: The shared contract surface

Status: accepted · Date: 2026-08-03 · Expands `src/domain/` in the spec's project structure

## Context

Five agents build Phase 1 in parallel on disjoint file sets. Every shape two of them share is a coordination risk: if the store agent and the normalizer agent each invent a row shape, the seam breaks at integration, and if they invent _compatible but different_ shapes it breaks silently.

These decisions were initially recorded only in beads issue descriptions. That is the wrong home. Beads lives in a Dolt database synced over `refs/dolt/data` — a different ref namespace from `docs/`, so a doc/issue contradiction never appears in a normal diff, and an agent handed the spec alone cannot reconstruct the contract. This ADR is the source of truth; beads issues point at it.

## Decision

`src/domain/` is types-only with zero imports — the one legitimately shallow module in the codebase, since it has no implementation to hide. It is frozen in Phase 0.3 before any fan-out. Changing anything here after fan-out requires stopping the affected agents.

### Branded identifiers

```ts
declare const brand: unique symbol
type Brand<T, B extends string> = T & { readonly [brand]: B }

export type SessionId = Brand<string, 'SessionId'>
export type RecordUuid = Brand<string, 'RecordUuid'>
export type ProjectDir = Brand<string, 'ProjectDir'>
export type ScanRunId = Brand<number, 'ScanRunId'>
export type RevisionId = Brand<number, 'RevisionId'>
```

Five modules pass ids across boundaries and every one is a string or a number. Branding turns "passed a session id where a record uuid was expected" from a runtime mystery into a compile error.

### Token usage is four numbers

```ts
export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheCreation: number
  readonly cacheRead: number
}
```

Never collapsed to one. An observed record carries `input: 2` against `cacheRead: 20,643` — reporting `input` alone as "tokens consumed" understates that turn by four orders of magnitude. Any aggregate must state which fields it sums.

### Prompts carry their verdicts precomputed

```ts
export interface Prompt {
  readonly uuid: RecordUuid
  readonly sessionId: SessionId
  readonly projectDir: ProjectDir
  readonly text: string // extraction rule pinned in the spec
  readonly source: PromptSource
  readonly originKind: string | null
  readonly isHuman: boolean // computed once, in corpus/
  readonly onFinalPath: boolean // computed once, in corpus/
  readonly isSidechain: boolean
  readonly timestamp: string
  readonly gitBranch: string | null
  readonly cwd: string | null
}
```

`isHuman` and `onFinalPath` are computed in `corpus/` and carried, never re-derived downstream. This is what stops five callers from each reimplementing the filter slightly differently — the 25× overcount can only be made in one place.

### The scan event stream

```ts
export type ScanEvent =
  | { readonly kind: 'inventory'; readonly file: CorpusFile }
  | { readonly kind: 'session'; readonly bundle: SessionBundle }
  | { readonly kind: 'done'; readonly summary: ScanSummary }
```

`inventory` is emitted for **every file at every depth, always** — even without `--full`. Criterion 1 compares `corpus stats` against an independent `find` count, which sees all 2,500 files; discovery therefore always walks the full tree, and only _parsing_ is depth-gated.

### Claims cannot exist without evidence

```ts
export interface EvidenceRef {
  readonly promptUuid: RecordUuid
  readonly quote: string
}

export interface Claim {
  readonly id: string
  readonly statement: string
  readonly quantity: { readonly count: number; readonly denominator: number; readonly unit: string }
  readonly span: { readonly sessions: number; readonly days: number; readonly projects: number }
  readonly evidence: readonly [EvidenceRef, EvidenceRef, EvidenceRef, ...EvidenceRef[]]
  readonly counterCount: number
  readonly falsifiedBy: string
}
```

The evidence field is a **tuple type requiring at least three elements**. A claim with fewer does not typecheck.

This is the spec's "never ship an extractor whose output cannot be marked true or false" made structural rather than procedural. `quantity` requires a denominator so "often" cannot be expressed; `falsifiedBy` is a required non-optional string, and a claim with no honest refuting observation — "you value clean code" — cannot be constructed. The horoscope is rejected by the compiler, not by a reviewer noticing.

### Error strategy: two zones, expressed in types

**Corpus data is untrusted; surprises are values.** `scanCorpus` has a throws-nothing contract for data problems. A corrupt line, an unknown record type, a schema mismatch, a missing leaf, an orphaned parent — each becomes a `ScanAnomaly` in the stream and a tally in `ScanSummary`. Downstream code physically cannot "handle" a corpus exception because none exists to catch; it must consume anomalies, which is why `corpus stats` can report them.

```ts
export type AnomalyKind =
  | 'corrupt-line'
  | 'unknown-record-type'
  | 'schema-mismatch'
  | 'missing-leaf'
  | 'orphan-record'
  | 'cycle'
  | 'duplicate-uuid'
  | 'unexpected-depth'
  | 'multiple-session-ids'

export interface ScanAnomaly {
  readonly kind: AnomalyKind
  readonly file: string
  readonly line: number | null
  readonly field: string | null // which field was rejected, for ranking
  readonly detail: string
}
```

**Our data is trusted; violations are fatal.**

```ts
export type FatalCode =
  | 'store-corruption' // hash mismatch, FK failure, pragma failure
  | 'migration-failure'
  | 'revision-integrity' // CoW read-back hash mismatch
  | 'our-schema-violation' // Zod .parse() failure on OUR JSON
  | 'io-failure'
  | 'llm-exhausted' // retries + escalation past the failure budget

export class FatalError extends Error {
  constructor(
    readonly code: FatalCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'FatalError'
  }
}
```

`FatalError` propagates uncaught to `cli/main`, which prints `code: message` and exits 1. No other module catches it.

The whole policy reduces to one rule an agent can apply without thinking: **`safeParse` for corpus bytes, `parse` for our bytes.**

### Append-only is enforced by the database

The spec says "never overwrite a fingerprint revision." That is enforced by SQLite triggers, not by code review:

```sql
CREATE TRIGGER fp_rev_no_update BEFORE UPDATE ON fingerprint_revisions
  BEGIN SELECT RAISE(ABORT, 'fingerprint revisions are append-only'); END;
CREATE TRIGGER fp_rev_no_delete BEFORE DELETE ON fingerprint_revisions
  BEGIN SELECT RAISE(ABORT, 'fingerprint revisions are append-only'); END;
```

`supersedes INTEGER UNIQUE` keeps _non-root_ revisions linear: two rows cannot supersede the same ancestor. It does **not** cover the root, because SQL permits unlimited NULLs in a unique column — see "UNIQUE does not make the revision chain linear" below for the partial index that does.

**Byte identity is a storage decision, not a serialization discipline.** The payload is written once as canonical JSON (recursively sorted keys, no whitespace, UTF-8) into a `BLOB`, with its SHA-256 stored alongside. Reads return those bytes **verbatim** and parse a view from them on demand; reads never re-serialize. This is what makes criterion 5's property test — 50 revisions, every prior one reading back byte-identical — hold against the failure modes that normally sink it: a serializer upgrade, key-order drift, float formatting. The hash is verified on every read; a mismatch is `FatalError('revision-integrity')`.

### Where diff lives

`store/` owns bytes and the revision chain. `fingerprint/diffPayloads` owns meaning — the changeset is keyed on stable `Claim.id` slugs, which is semantic, not storage-level. `cli/` composes them.

## Defects found by review, and what they changed

Four were found by probing the schema rather than reading it. Each is now pinned by a test in `tests/integration/schema.test.ts`.

### A drawn sample is a frozen artifact, not a view over live rows

The severe one. `label_items.prompt_uuid` referenced `prompts(uuid)`, so the delete-then-reinsert in `loadSession` hit an FK child row and aborted. Reproduced:

```
labels before rescan: 1
DELETE FROM sessions WHERE id='s1';  →  FOREIGN KEY constraint failed
```

The workflow makes this the normal path, not an edge case: the plan draws the sample at the first successful scan and has the author label over the following days _while scans continue_. So after the most expensive human work in M0, every subsequent `corpus scan` would break on the sessions containing sampled prompts.

`ON DELETE CASCADE` would have been worse — it silently deletes the hand-labeled ground truth, the exact outcome `prompt_sha256` exists to make loud.

The fix is conceptual: `label_items` now carries `text` and `prompt_sha256` and has **no FK to `prompts`**. Three things follow. A rescan cannot fail. The evaluation set cannot be silently destroyed. And the hash check stops being tautological — recomputed from current `prompts.text` it would always match by construction, whereas frozen it detects exactly the drift it exists to detect.

### `UNIQUE` does not make the revision chain linear

ADR-0004 previously claimed `supersedes INTEGER UNIQUE` prevented forks. It does not: SQL permits unlimited NULLs in a unique column, so two concurrent appends against a fresh database both insert a root, and `head()` — typed `StoredRevision | null` — becomes ambiguous with no error anywhere. Verified: two roots accepted.

Fixed with a partial unique index on a **constant**, not on the column:

```sql
CREATE UNIQUE INDEX idx_fp_single_root
  ON fingerprint_revisions((1)) WHERE supersedes IS NULL;
```

Indexing `supersedes` itself would not work, because NULLs are distinct and every root would get its own entry. A constant makes all roots collide on one key. `RevisionStore.append` now documents that `supersedes` is computed internally, inside the write transaction — a caller passing it would be reading the head outside the transaction, which is how a fork appears.

### A vanished file could not be pruned

`sessions.file_id` had no `ON DELETE` action, so deleting a `files` row failed. The corpus is live and mutable — sessions and project directories get deleted — and criterion 1's ±1% agreement with `find` would drift upward permanently. Now `ON DELETE CASCADE`, with `QueryApi.pruneMissingFiles` to express it.

### `CHECK (depth IN (1,3,5))` violated the zone rule

A depth-7 nested subagent would have been a hard insert failure — a fatal error on corpus data, in a system whose stated rule is that corpus surprises are values. The constraint is gone and `CorpusDepth` widened from the union `1 | 3 | 5` to `number`, with `KNOWN_DEPTHS` for reporting. The corpus grew seven record types between this being specified and implemented; an unrepresentable-state union was the wrong bet.

### Smaller fixes

- **`validateClaim` passed three identical evidence refs** — one citation wearing a hat, and exactly what a model instructed to produce three will emit when it found one. Now requires three _distinct_ prompts, and also rejects negative counters, zero spans, empty units, and empty ids.
- **`toEvidence` added.** TypeScript will not narrow a mutable array to a tuple, and extractors build evidence by accumulation — so without a constructor, five agents each reach for `as Evidence` or a non-null-asserted spread, which the spec bans. One named boundary instead of five casts.
- **`Decoy.scoredIn` is derived, not set.** As an independent field, `{kind: 'count-perturbed', scoredIn: 'blind'}` typechecked — the exact combination the scoring protocol spends a paragraph rejecting. Now `decoyPass(kind)`.
- **`is_depth1` denormalized onto `prompts`**, with an index. The rate band's denominator is depth-1 records, and reaching it via `prompts → sessions → files` was a full scan of ~85k rows with two nested lookups each.
- **`anomalies.field`** as a column rather than prose inside `detail`. The spec requires per-field rejection reasons _ranked_, and ranking by parsing free text would mean the walker and store agents inventing a shared string format.
- **`ScorableReport`, `Verdict`, `GateResult` added**, so the report agent does not invent the criterion-6 machinery. Decoys live in the render-time report and never in `FingerprintPayload` — writing them into a CoW revision would corrupt the artifact later revisions diff against.

## Questions the review raised, answered

**Is Phase 5's scoring machinery in this freeze?** Yes — `ScorableReport`, `Verdict`, `ScoredClaim`, `GateResult`, and the two gate thresholds are in `domain/claims.ts`. The report agent implements against them rather than inventing them.

**Does `corpus scan` prune vanished files?** Yes, via `QueryApi.pruneMissingFiles(presentPaths)`. Without it criterion 1's agreement with `find` degrades permanently after the first deleted session.

**Is `totalUserRecords` rows in `prompts`, or `records WHERE type='user'`?** Rows in `prompts`. Pinned in a doc comment on `CorpusStats`, because the two differ when a user record fails normalization and the [2%, 8%] band is tight enough for that to matter.

**Should `label sample` draw from `on_final_path = 1` only?** Yes. Abandoned-branch prompts are edits the author replaced, so labeling them measures a classifier against text that was retracted. This also matches `idx_prompts_human` being `(is_human, on_final_path)`.

## Consequences

- Phase 0.3 is the single highest-leverage task in M0: four serial single-agent phases lead to it, and five parallel agents depend on it.
- Any change to `src/domain/` after fan-out requires stopping the affected agents. Treat it as frozen.
- Beads issue `ateam-jza` and its siblings reference this ADR rather than restating it, so the two cannot drift.

## The three open items, resolved in Phase 0.3

### Logging — `src/domain/logging.ts`

An interface, four levels, one implementation. Two properties shape it:

- **Everything goes to stderr.** stdout is reserved for command output a caller might pipe; a log line there corrupts it.
- **Records carry fields, not interpolated strings.** `corpus stats` ranks schema-rejection reasons and anomaly kinds, so those have to be queryable values rather than text someone greps.

`child(fields)` merges context into every record, which is how per-file scanning gets its path attached without threading it through every call. `silentLogger` is the default for library code, because a module that logs unprompted pollutes the first pipeline that reuses it.

### Billable-equivalent tokens — `src/domain/tokens.ts`

Measured over the full corpus first, because the shape of the answer depended on it:

| model             |     input |     output | cache write |    cache read |
| ----------------- | --------: | ---------: | ----------: | ------------: |
| `claude-opus-4-8` | 3,170,107 | 18,955,386 | 134,667,809 | 5,765,728,654 |
| `claude-opus-5`   |    30,566 | 11,150,089 |  64,204,319 | 4,167,860,540 |
| `claude-opus-4-7` |    28,327 |  4,057,258 |  60,295,335 |   235,699,735 |

**Cache reads exceed raw input by roughly 350×.** That single fact settles the design: an unweighted total would be dominated by the cheapest component and would say nothing, while `input` alone understates the corpus by three orders of magnitude. So the formula is a weighted sum in units of that model's input tokens —

```
billable = input + output×5 + cacheCreation×1.25 + cacheRead×0.1
```

— with the multipliers held per model in a table, versioned as `RATES_VERSION` and printed on every report so a figure traces to the weights that produced it. They are **ratios, not prices**: prices change and are not what the report claims.

Only three real models appear, all Opus-tier, so the table is currently uniform. It stays a table anyway. A single constant would silently misprice the first Sonnet or Haiku record, and there is a fourth pseudo-model — `<synthetic>`, 17 records with all-zero usage — which is why `ratesFor` falls back rather than throwing. An unknown model must not fail a scan, for the same reason an unknown record type must not.

### Session identity — resolved by measurement

Sampled 200 depth-1 files: **every file carries exactly one `sessionId`, and it always equals the filename stem.** No file had zero, none had more than one, and none disagreed with its stem.

So `sessions.id` is the `sessionId`, `files.path` is unique, and the two are consistent. The `bridge-session` and `relocated` record types do not appear to move sessions between files at depth 1. Should a file ever carry more than one, the reader records a `schema-mismatch` anomaly and keeps the first — visible in `corpus stats` rather than silently merged.
