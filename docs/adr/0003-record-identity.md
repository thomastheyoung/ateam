# ADR-0003: Record identity, record types, and token accounting

Status: accepted · Date: 2026-08-03 · Amends the "Domain rules the corpus imposes" section of `docs/specs/m0-corpus-seed-fingerprint.md`

## Context

The M0 spec lists ten observed record types and treats `uuid` as universally present. Both claims were re-measured against the live corpus on 2026-08-03 (150-file random sample, seed 7) and both are wrong in ways that change the schema.

The spec also mentions a nested `iterations` array inside assistant `usage` without saying whether the top-level figures already include it. Guessing would have been a 2× error in every cost figure with nothing to crash, so it was measured instead (200-file sample, seed 11, 19,390 assistant records).

## Findings

### There are 17 record types, not 10

| Type                    | Count in sample | Has `uuid`? |
| ----------------------- | --------------: | ----------- |
| `attachment`            |          13,767 | yes         |
| `assistant`             |          11,733 | yes         |
| `user`                  |           6,916 | yes         |
| `last-prompt`           |           2,137 | **no**      |
| `ai-title`              |           1,931 | **no**      |
| `mode`                  |           1,750 | **no**      |
| `permission-mode`       |           1,744 | **no**      |
| `system`                |             917 | yes         |
| `queue-operation`       |             914 | **no**      |
| `file-history-snapshot` |             394 | **no**      |
| `agent-name`            |             373 | **no**      |
| `pr-link`               |             230 | **no**      |
| `file-history-delta`    |             217 | **no**      |
| `relocated`             |              75 | **no**      |
| `worktree-state`        |              75 | **no**      |
| `bridge-session`        |              25 | **no**      |
| `frame-link`            |               5 | **no**      |

Seven types are absent from the spec's list entirely: `queue-operation`, `agent-name`, `pr-link`, `relocated`, `worktree-state`, `bridge-session`, `frame-link`.

**Thirteen of the seventeen carry no `uuid` field at all.** Only `user`, `assistant`, `attachment`, and `system` do. They are a minority of record _types_ but a majority of record _instances_ (~33,300 of ~41,300 in the sample).

### `iterations` is redundant with top-level `usage`

Of 19,390 assistant records sampled: 19,375 carry `iterations` with **length exactly 1**, 15 omit it entirely, and **zero** have length ≥ 2. In every single-element case the iteration's four token fields are byte-identical to the top-level `usage` fields.

## Decision

### Record identity

`records.uuid` is the primary key of the tree-skeleton table, and only records that actually carry a `uuid` are inserted into it. Records without one are **counted per type** in the session's `unknownTypeCounts` and never inserted. They are not errors; they are ordinary corpus content that carries no node identity.

This falls out of what the types _are_: `last-prompt`, `mode`, `ai-title`, and friends are session-level annotations, not conversation nodes. They have no place in a parent/child tree. `last-prompt` is still read — for its `leafUuid` — but as a session attribute, not a node.

### Unknown-type tolerance is a day-one requirement

The spec already required tolerating unknown types. This ADR upgrades the justification from defensive to demonstrated: seven types that exist in the corpus right now are absent from a spec written days ago. Claude Code adds record types between versions, and a hard schema failure on an unrecognised type turns a routine upgrade into an outage.

Unknown types are counted and reported by `corpus stats`. Never fatal.

### Token accounting reads top-level `usage` and ignores `iterations`

All four fields (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`) come from the top-level `usage` object. `iterations` is not summed, not stored, and not consulted.

A fixture is added in which `iterations` **disagrees** with top-level, so that this decision stays pinned rather than becoming an accident of the data. If Claude Code ever emits `iterations` with length ≥ 2, the fixture forces the question to be re-answered rather than silently mis-summed.

### Timestamps

All 27,890 timestamps in a 120-file sample are `Z`-suffixed (`2026-07-14T21:44:57.560Z`); zero carry a numeric offset. `z.iso.datetime()` is therefore safe today.

The underlying risk is not version-specific and does not go away: a schema rejection silently reclassifies a good record as malformed — the 27× human-prompt overcount in reverse, with records vanishing into the corrupt-line bin instead of appearing. The mitigation is not "pick the right validator" but structural:

- Diagnostics **split JSON-parse failure from schema rejection**, with per-field rejection reasons ranked in `corpus stats`.
- `corpus verify` gates on schema-rejection rate < 0.1% of **parsed** lines.

That catches the entire class, including the instances not yet found.

## Consequences

- `records` is a skeleton table (uuid, parentUuid, type, timestamp, flags) for uuid-bearing types only. Bodies live in `prompts` (text) and `turns` (four token columns).
- `unknownTypeCounts` is a per-session JSON map, not a fixed enum, so a new record type needs no migration.
- Two fixtures are mandated by this ADR: a uuid-less `queue-operation` record, and a `cache-heavy` record whose `iterations` sums disagree with its top-level `usage`.
- The spec's "Record types beyond user and assistant" paragraph is superseded by the table above.

## Addendum, 2026-08-04 — full-corpus pass

The table above stands as written. It is a record of what a 150-file sample could see, and it is left unedited on purpose: the gap between it and the numbers below is the evidence for this ADR's own thesis about sample size, and rewriting it destroys that evidence.

Re-measured over the whole corpus as of 2026-08-04 — 2,580 files, 334,564 records, every line parsed rather than sampled. The corpus grows daily; a later census will not reproduce these absolutes, and should not be read as contradicting them.

### Two more types, both uuid-less

| Type      | Full-corpus count | Shape                                  | In the 150-file sample? |
| --------- | ----------------: | -------------------------------------- | ----------------------- |
| `started` |               926 | exactly `{agentId, key, type}`         | no                      |
| `result`  |               727 | exactly `{agentId, key, result, type}` | no                      |

Both are agent annotations carrying no `uuid`, so both belong in `NO_UUID_TYPES` and neither changes the record-identity decision: `records.uuid` remains the primary key and these are still counted-not-inserted.

They are now modelled rather than left to unknown-type tolerance. Tolerance would also have "worked" — `parseCorpusLine` returns `ok`/`unknown-type` and the normalizer tallies them — but `unknownTypeCounts` is the one place a genuinely new Claude Code type announces itself, and 1,653 records per scan of types we have measured across the entire corpus would bury that signal at roughly 1,653:1. Unknown-type tolerance is for surprises. A type present 1,653 times is not a surprise; it is a gap in the list.

This is the same lesson the ADR already drew, at a larger sample size: a 150-file sample missed two types occurring 1,653 times, because both cluster in agent-heavy sessions rather than spreading uniformly. Sampling files is not sampling records.

### Anomaly cardinality

Pinned here, and mirrored on `AnomalyKind`, because it was unstated and the normalizer must choose. Left to five agents it would be answered five ways, and the count is not cosmetic: `anomalies` is a real table whose purpose is _ranking_ rejection reasons, and a kind that fires thousands of times per scan makes ranking meaningless.

- `unknown-record-type` — **once per `(file, type)`**, never per record. Per-`(file, type)` keeps the `file` attribution that answers the first question anyone asks, _which file introduced this?_ — a question `unknownTypeCounts` cannot answer, having no file dimension.
- A **known-but-uuid-less** type (`kind: 'no-uuid'`) emits **no anomaly at all**. These are documented ordinary content, per this ADR's own "They are not errors". An `unknown-record-type` that also fires for `queue-operation` means nothing.
- `cycle` — **once per cycle**, not once per participating record. A cycle is a property of a set, and per-record makes the count depend on where the detector entered: for A→B→C→A, three anomalies for one defect, or one, depending on whether "offending" means every member or only the edge that closed the loop. An anomaly count that varies with traversal order is not reproducible, and criterion 3 requires two scans to agree. Key it on the lowest-sorting member uuid so the choice is determined by the data rather than by iteration order, and list the rest in `detail`.
- `orphan-record` — **once per record**. Genuinely per-record: each names a distinct dangling `parentUuid` a reader has to go and look at.
- `duplicate-uuid` — **once per occurrence after the first**. The first sighting is the one kept, so it is not the offender; a uuid appearing three times yields two anomalies.
- `missing-leaf`, `multiple-session-ids` — **once per file**. Both are properties of the session, not of any record.

Note the deliberate asymmetry: `unknownTypeCounts` merges unrecognised and known-but-uuid-less types into one map by design (see `SessionBundle`), while the anomaly stream distinguishes them. That is not an inconsistency — the tally answers "what is in this corpus", the anomaly answers "what is new".

**Consequence for the normalizer, since it is easy to miss:** modelling `started` and `result` moves 1,653 records from `kind: 'unknown-type'` to `kind: 'no-uuid'`, and by the rules above that changes them from anomaly-emitting to silent. So anomaly emission must switch on `parsed.kind`, not on `recordType` — the two now disagree for exactly the records this addendum added.

### `iterations` is far less universal than the sample suggested

The sample reported `iterations` present on 19,375 of 19,390 assistant records (99.9%), absent on 15. Full corpus as of 2026-08-04: present on **84,174 of 142,613 (59.0%)**, absent on **58,439 (41.0%)**. The corpus grows daily, so treat the absolutes as an as-of snapshot and the ratio as the finding.

The decision is unchanged and, if anything, better supported: a field absent from two records in five is not one to build accounting on. But the stated evidence was wrong by a wide margin, and a future reader deciding whether `iterations` is safe to _start_ reading — a per-iteration cost breakdown in M2, say — would have concluded from the numbers above that it is near-universal. Tracked as `ateam-cim.8`, along with the restatement of the same figures in `src/corpus/schema.ts`.

### The length-≥ 2 trigger has already fired, and the re-answer is the same

The sample found **zero** records with `iterations` length ≥ 2, and this ADR made that the condition for revisiting token accounting: _"If Claude Code ever emits `iterations` with length ≥ 2, the fixture forces the question to be re-answered rather than silently mis-summed."_ Spec correction 7 rests on the same clause.

Full-corpus distribution of `message.usage.iterations` length: **1** record at length 0, **85,027** at length 1, and **21 at length 2** — all in subagent transcripts. So the trigger condition was met before anyone noticed, which is the failure mode a tripwire nobody re-measures always has.

The re-answer is the original answer, and the 21 records show why in the sharpest possible terms. Top-level `usage` is **not** the sum of the iterations:

| top-level `input_tokens` | Σ iterations `input_tokens` | top-level `output_tokens` | Σ iterations `output_tokens` |
| --: | --: | --: | --: |
| 285 | 287 | 1,345 | 2,676 |
| 2 | 4 | 2,173 | 2,288 |
| 2 | 4 | 2,055 | 3,156 |

Summing `iterations` on the first of those would have reported 2,676 output tokens where the record says 1,345 — very nearly the exact 2× error the spec predicted for this shape, plausible-looking and with nothing to crash. Top-level `usage` stays authoritative, `iterations` stays unsummed, unstored, unconsulted.

What changes is the ADR's evidence, not its decision: **"zero have length ≥ 2" above is now false**, and the decision no longer rests on it. It rests on the measured disagreement instead, which is a stronger footing — the original argument was "the two agree, so it does not matter which you read", and the truth is "they disagree, and top-level is the one to read."

One clarification while here, since two documents read as though it were otherwise: `iterations` sits at `message.usage.iterations`, nested inside the same `usage` object the four token fields come from — not as a sibling of `usage`. `src/corpus/schema.ts` omits it from the `Usage` schema for exactly that reason; `looseObject` carries it through untouched and nothing reads it.

### Two findings that did not change

- **Timestamps.** Still 100% `Z`-suffixed across the full corpus; zero numeric offsets. `z.iso.datetime()` remains safe.
- **Record identity.** No `parentUuid` in the current corpus crosses a file boundary — 288,862 of 288,862 references resolve within their own file — no file contains a duplicate uuid, and every file carries exactly one `sessionId`. Stated as measurements rather than laws on purpose: `duplicate-uuid` and `multiple-session-ids` exist as anomaly kinds precisely because a future corpus might break them, and a reader who took these for invariants would be the one to delete the handling. What they license today is the normalizer treating one file as one closed tree, which is what makes per-file concurrency safe with no cross-file join.

  **Superseded in part — see the 2026-08-06 addendum below.** The two measurements above still hold. The unstated third one — that two files' uuid sets are disjoint — does not.

## Addendum, 2026-08-06 — uuids are not unique across files

The paragraph above got the caution right and the coverage wrong. It anticipated `duplicate-uuid` and `multiple-session-ids` breaking, and both are still intact: every file carries exactly one `sessionId`, and no file contains an internal duplicate. What broke is a claim it never wrote down.

`corpus scan --full` died at 433 of 2,863 files with `SQLITE_CONSTRAINT_PRIMARYKEY` on `records.uuid`. Measured cause, on the whole corpus: exactly one file pair shares uuids across a file boundary, 132 of them, both in `-Users-tlj-local-vineo`:

| File                                         | Records | Distinct uuids |
| -------------------------------------------- | ------: | -------------: |
| `a332e031-3576-4355-8810-2b310f5dbbfd.jsonl` |     176 |            157 |
| `21f1a33d-db9c-4697-9cea-218911753273.jsonl` |     179 |            133 |

**The shared records are not copies.** Of the 132, **zero** are identical modulo `sessionId`. All 132 disagree on `sessionKind` — `a332e031` stamps its records `"bg"`, `21f1a33d` stamps none — and 127 disagree on `gitBranch`. Neither file carries a `parentSessionId`, so nothing in the data declares one a fork or resume of the other. Two files independently assert different facts about the same uuid.

### The gap this exposes is about scope, not about anomaly kinds

Both existing uuid-shaped kinds are **per-file**: `duplicate-uuid` is scoped to one file's line order, `multiple-session-ids` to one file's session column. `dedupe()` in `tree.ts` builds a fresh Map per file. Every one of those is correct and none can see this, because `scanCorpus` parses one file per task with no shared index — which is precisely what the paragraph above licenses. The store is the first place both copies coexist, so the store is where the check has to live.

### Decision: identity stays `uuid`; the collision becomes an anomaly

`records.uuid` remains the primary key. `(session_id, uuid)` was considered and rejected on evidence, not taste:

- It is not one key change. `prompts.uuid` and `turns.uuid` are both `TEXT PRIMARY KEY REFERENCES records(uuid)`, so all three tables move to composite keys.
- `label_items` keys hand-labeled ground truth on `(label_set_id, prompt_uuid)` with deliberately **no** FK to `prompts` (0001_init.sql explains why: a frozen artifact must survive rescans). Under a composite identity `prompt_uuid` stops identifying one prompt, and M0's most expensive human artifact needs a migration and a re-draw.
- The corpus does not ask for it: 132 records of 334,564, one file pair of 2,863.

So a new kind, `cross-file-uuid`, is added and the losing record is dropped. It is deliberately **not** `duplicate-uuid`, whose cardinality rule ("the first sighting is kept, so it is not the offender") is meaningless here — across files, "first" is whichever of the two a concurrency-8 walk reached first.

**The tie-break is lexicographic on `file_path`, lower wins.** Not arrival order: which file arrives first is a race, and the surviving rows must be identical between two scans of an unchanged corpus or criterion 3 fails. This is the same order-dependence argument this ADR already makes for `cycle`, with more at stake — it decides which rows exist, not how one is labelled. **The winner is arbitrary but stable.** The corpus does not say which record is authoritative, and this does not pretend to know; that is why the loser is recorded rather than silently discarded.

### Consequences

- `cross-file-uuid` is the only `AnomalyKind` emitted by the store rather than by `normalize.ts`. `ScanSummary.anomalyCounts` therefore reports 0 for it while the `anomalies` table reports 132 — a legitimate disagreement, documented at both literals, and not one to "fix" by making them agree.
- Verified on the live corpus: the scan completes (`finished_at` set), 2,864 files, 676 sessions, `cross-file-uuid: 132` — one per shared uuid, all filed against `a332e031…`, the higher-sorting path. Two independent from-scratch scans agree on 674 of 676 sessions; the two that differ are live transcripts that gained records mid-run, one of them the session doing the scanning.
- **A caution for whoever changes this next.** The "at most one anomaly per collision" property is emergent, not declared: it holds because the loser's record is deleted, so the conflict lookup finds nothing on any later load. A future resolution that flags instead of deleting reinstates a duplicate row immediately. Measured across all 28 load orderings up to length 4; the redundant guard in `loadSession` is kept for that reason and is a surviving mutant today, which its comment says out loud.
