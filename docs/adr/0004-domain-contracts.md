# ADR-0004: The shared contract surface

Status: accepted · Date: 2026-08-03 · Expands `src/domain/` in the spec's project structure

## Context

Five agents build Phase 1 in parallel on disjoint file sets. Every shape two of them share is a coordination risk: if the store agent and the normalizer agent each invent a row shape, the seam breaks at integration, and if they invent *compatible but different* shapes it breaks silently.

These decisions were initially recorded only in beads issue descriptions. That is the wrong home. Beads lives in a Dolt database synced over `refs/dolt/data` — a different ref namespace from `docs/`, so a doc/issue contradiction never appears in a normal diff, and an agent handed the spec alone cannot reconstruct the contract. This ADR is the source of truth; beads issues point at it.

## Decision

`src/domain/` is types-only with zero imports — the one legitimately shallow module in the codebase, since it has no implementation to hide. It is frozen in Phase 0.3 before any fan-out. Changing anything here after fan-out requires stopping the affected agents.

### Branded identifiers

```ts
declare const brand: unique symbol
type Brand<T, B extends string> = T & { readonly [brand]: B }

export type SessionId  = Brand<string, 'SessionId'>
export type RecordUuid = Brand<string, 'RecordUuid'>
export type ProjectDir = Brand<string, 'ProjectDir'>
export type ScanRunId  = Brand<number, 'ScanRunId'>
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
  readonly text: string          // extraction rule pinned in the spec
  readonly source: PromptSource
  readonly originKind: string | null
  readonly isHuman: boolean      // computed once, in corpus/
  readonly onFinalPath: boolean  // computed once, in corpus/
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
  | { readonly kind: 'session';   readonly bundle: SessionBundle }
  | { readonly kind: 'done';      readonly summary: ScanSummary }
```

`inventory` is emitted for **every file at every depth, always** — even without `--full`. Criterion 1 compares `corpus stats` against an independent `find` count, which sees all 2,500 files; discovery therefore always walks the full tree, and only *parsing* is depth-gated.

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
export interface ScanAnomaly {
  readonly kind: 'corrupt-line' | 'unknown-record-type' | 'schema-mismatch'
              | 'missing-leaf' | 'orphan-record' | 'cycle'
  readonly file: string
  readonly line: number | null
  readonly detail: string
}
```

**Our data is trusted; violations are fatal.**

```ts
export type FatalCode =
  | 'store-corruption'      // hash mismatch, FK failure, pragma failure
  | 'migration-failure'
  | 'revision-integrity'    // CoW read-back hash mismatch
  | 'our-schema-violation'  // Zod .parse() failure on OUR JSON
  | 'io-failure'
  | 'llm-exhausted'         // retries + escalation past the failure budget

export class FatalError extends Error {
  constructor(readonly code: FatalCode, message: string, options?: { cause?: unknown }) {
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

`supersedes INTEGER UNIQUE REFERENCES fingerprint_revisions(id)` makes the chain linear — a concurrent double-append is a constraint violation, not a silent fork.

**Byte identity is a storage decision, not a serialization discipline.** The payload is written once as canonical JSON (recursively sorted keys, no whitespace, UTF-8) into a `BLOB`, with its SHA-256 stored alongside. Reads return those bytes **verbatim** and parse a view from them on demand; reads never re-serialize. This is what makes criterion 5's property test — 50 revisions, every prior one reading back byte-identical — hold against the failure modes that normally sink it: a serializer upgrade, key-order drift, float formatting. The hash is verified on every read; a mismatch is `FatalError('revision-integrity')`.

### Where diff lives

`store/` owns bytes and the revision chain. `fingerprint/diffPayloads` owns meaning — the changeset is keyed on stable `Claim.id` slugs, which is semantic, not storage-level. `cli/` composes them.

## Consequences

- Phase 0.3 is the single highest-leverage task in M0: four serial single-agent phases lead to it, and five parallel agents depend on it.
- Any change to `src/domain/` after fan-out requires stopping the affected agents. Treat it as frozen.
- Beads issue `ateam-jza` and its siblings reference this ADR rather than restating it, so the two cannot drift.

## Still open, and owned by Phase 0.3

Three shapes are named here but not yet pinned. They must be settled before fan-out, not during:

- **Logging.** No decision exists. Five agents will otherwise produce `console.log`, a custom logger, and silence in equal measure. `corpus stats`' ranked rejection reasons and the "errors carry context" rule both imply structured events.
- **The billable-equivalent token formula**, and the model-name → rate mapping it needs. The corpus spans several models. This is the report's headline number and it currently has no definition anywhere.
- **Session identity.** Is a session keyed by the record's `sessionId` field or the file stem, and what happens when a file carries records with more than one `sessionId`? The `bridge-session` and `relocated` record types both suggest sessions move between files.
