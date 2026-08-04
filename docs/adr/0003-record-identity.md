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

The underlying risk is not version-specific and does not go away: a schema rejection silently reclassifies a good record as malformed — the 25× human-prompt overcount in reverse, with records vanishing into the corrupt-line bin instead of appearing. The mitigation is not "pick the right validator" but structural:

- Diagnostics **split JSON-parse failure from schema rejection**, with per-field rejection reasons ranked in `corpus stats`.
- `corpus verify` gates on schema-rejection rate < 0.1% of lines.

That catches the entire class, including the instances not yet found.

## Consequences

- `records` is a skeleton table (uuid, parentUuid, type, timestamp, flags) for uuid-bearing types only. Bodies live in `prompts` (text) and `turns` (four token columns).
- `unknownTypeCounts` is a per-session JSON map, not a fixed enum, so a new record type needs no migration.
- Two fixtures are mandated by this ADR: a uuid-less `queue-operation` record, and a `cache-heavy` record whose `iterations` sums disagree with its top-level `usage`.
- The spec's "Record types beyond user and assistant" paragraph is superseded by the table above.
