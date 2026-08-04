# ADR-0005: Git hooks alongside beads

Status: accepted · Date: 2026-08-03

## Context

`bd init` sets `core.hooksPath` to `.beads/hooks`. That setting makes git ignore `.git/hooks` **entirely** — not merge the two, ignore it.

`lefthook install` writes to `.git/hooks`. So the obvious setup produces a repo where `lefthook.yml` exists, the install command succeeds, and **not one gate ever runs**. No error, no warning. The same silent-misconfiguration shape as a coverage threshold that reports `0/0` and exits zero, and worth as much attention: with five agents committing in parallel, a dead pre-commit hook is discovered by the damage it failed to prevent.

## Decision

**`core.hooksPath` points at `.githooks/`.** `scripts/install-hooks.mjs` writes a marker-delimited quality-gates section into `pre-commit`, `commit-msg` and `pre-push` there, and sets the config.

It runs from `prepare`, so a fresh clone gets working hooks from `pnpm install`. It is idempotent, merges rather than truncates, and is a no-op outside a git repo — `prepare` also fires on CI installs, where a non-zero exit would fail the install itself.

### The design this replaces, and why it failed

The first version appended a marker-delimited section to `.beads/hooks/*`, on the assumption that beads leaves content after its `END BEADS INTEGRATION` marker alone.

**That assumption was wrong**, and it failed in the worst available shape. The hooks worked when installed — a real commit carrying a real corpus record was refused, `HEAD` unmoved. Then beads regenerated its hook files, our section went with them, and commits stopped being checked. No error. No warning. A protection that passes its own verification and later evaporates is worse than no protection, because it manufactures confidence.

Owning `core.hooksPath` removes the dependency on beads preserving our text.

**It does not, however, get us our own directory.** Beads _follows_ `core.hooksPath`, so pointing it at `.githooks/` invites beads to write there instead — verified: beads' `BEGIN BEADS INTEGRATION` block appeared in `.githooks/pre-commit` within minutes, along with three hooks we never generate. The first version of this ADR claimed "nothing of ours lives there," which was already false on disk when it was written.

So the two tools now share the directory the way they always were going to, and both generators are **merges rather than truncating writes**, each replacing only its own marker-delimited section. A truncating write starts a ping-pong where every `pnpm install` deletes beads' block, beads re-adds it, and a committed file is permanently dirty across five agents.

The rule this generalizes to: **when a protection depends on another tool's behaviour, test the case where that behaviour differs.** The designs are indistinguishable at install time and diverge only afterwards, so the verification that mattered was deleting beads' hook and re-testing — not confirming the gate fires today.

## Which gate runs where

| Stage | Runs | Why there |
| --- | --- | --- |
| pre-commit | privacy guard, format, lint | Fast, and scoped to staged files |
| commit-msg | conventional commit subject | Cheap, and the only place to check it |
| pre-push | privacy guard, typecheck, full test suite | Slower; CI is the authority. Privacy repeats here because `--no-verify` skips pre-commit entirely and CI runs only after the push has published |

The split matters more than it looks. A pre-commit hook that runs the whole suite gets `--no-verify`'d within a day, and a bypassed hook is worse than no hook — it produces the belief that something was checked. Pre-push is late enough to be cheap in practice and early enough to catch what CI would.

**Privacy runs first, and alone** (`parallel: false`). Every other failure in M0 is recoverable by fixing code; publishing private prompts to a public repo is not, and retrofitting privacy onto a pushed history does not work.

## Verified, not assumed

The chain — `core.hooksPath` → our hook → lefthook → guard → non-zero exit → git aborts — was tested by attempting real commits, because any one broken link produces a repo that merely _looks_ configured:

- A genuine corpus record staged as a fixture: **commit refused**, `HEAD` unmoved. Caught by the synthetic-UUID rule.
- `git commit -m "added some stuff"`: **refused**, with the expected format printed.
- `git commit -m "chore: probe conventional commit gate"`: **accepted**.
- **Beads' hook deleted entirely, then the leak retried: still refused.** The test the previous design failed, and the only one that distinguishes the two.
- **`PATH` without `pnpm`: hook exits 1.** An earlier version wrapped the lefthook call in `if command -v pnpm`, so any shell missing it — an agent environment, a GUI client, cron — ran zero checks and exited 0. Absence of the runner is now a hard failure, because "could not check" must never read as "checked".
- **A leak staged, then the worktree copy cleaned: commit refused.** The guard reads the index, not the disk. Before that fix it cleared a commit whose index carried private data, which `git add -p` produces without any adversarial intent.

## The privacy guard's central distinction

The guard blocks private **data**, not the strings that **describe** private data.

This is not a nicety — it surfaced before the guard was written. `/Users/tlj/.claude/projects` already appears four times in this repository's history: in an ADR quoting the evidence of a test-isolation defect, and in the beads issue describing the guard itself. A naive `grep '/Users/tlj'` would refuse the commit that introduces the guard.

Loosening the rule to avoid that would be exactly backwards. Instead the distinction is mechanical:

- **Content rules match record shapes, not path strings.** `"cwd":"/Users/…"` alone is not enough — a docstring showing the record shape would trip it, and a false positive here pushes an agent to `--no-verify`, which removes every gate rather than one. The rule requires a co-occurring transcript key (`sessionId`, `parentUuid`, `toolUseResult`, `requestId`).
- **Prompt text is matched by shape, not by path.** The corpus's actual payload is what the author typed, and it need not contain a path at all. An earlier version matched only on `cwd` and let a full transcript record through in a `.md` file. `parentUuid` beside a `message` body appears in transcripts and essentially nowhere else.
- **Fixtures are held to a synthetic namespace** — UUIDs must start `00000000-`, `cwd` must sit under `/home/fixture`. This is what makes "someone pasted a real record in as a fixture" structurally impossible rather than merely discouraged, and fixture-building is precisely when that temptation arises.
- **Exemptions are inline and genuinely per-rule**: `privacy-guard:allow-<rule-id>` with a reason, visible in the diff rather than hidden in config. The API-key rule is deliberately **not** exemptible — a key is never documentation. An earlier version checked a single hardcoded id, so one `allow-real-path` comment silently disabled the key check too.
- **Fixture rules are exemptible.** A fixture may legitimately carry a second UUID-shaped field, and without an escape hatch the only option is `--no-verify`.

A guard that cries wolf gets disabled, so precision here is a safety property, not a convenience.

## Consequences

- `pnpm install` wires hooks. A fresh clone is protected without a documented ritual.
- CI re-runs the guard over **every tracked file**, not just the diff, so a violation that predates the guard cannot survive by never being touched again.
- `scripts/check-migrations.mjs` exists for a parallel-agent hazard with the same silent shape: two branches can each add `0002_*.sql`, git merges both with no conflict because the filenames differ, and migrations then apply in different orders for different people.
- **We own `core.hooksPath`; `.githooks/` is committed**, so a clone gets the gates without a documented ritual. `bd init` will set the config back to `.beads/hooks` if re-run — `pnpm hooks:install` reclaims it, and the delegation means beads loses nothing either way.
