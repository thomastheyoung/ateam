# ateam — confirmed intent

Confirmed 2026-08-03. Produced by an interview against `docs/ideas/ateam.md`. This states what the tool is _for_; the idea doc states the research grounding, primitives, and milestone plan. Where the two disagree, this file wins — see "Deliberate departures" below.

## Intent

**Outcome.** A local-first, open-source Slack-shaped desk where the engineer conducts a small team of persistent, specialized elite agents — dispatching work in-channel, giving feedback in ordinary conversation and in rituals, and having that feedback compile into standards the agents actually obey.

**User.** Me, primarily and honestly. Open source so others can use it. Not a product, not a business, no moat to defend.

**Why now.** 21 days of my own Claude Code history measure ~150 restatements of ~10 standing preferences across 19 projects. Nothing persists them, so the same six rules get re-pasted forever. Separately, no existing system captures EM-style learning — 1:1s, retros, pre-mortems — or enforces it afterward.

**Success.** My Tuesday changes. I stop re-typing standing preferences. I dispatch to named specialists in channels. A learning from one project shows up in another without me carrying it there. I can see, live, what every agent is doing, costing, and waiting on.

**Constraint.** My review capacity (~11.4 hr/wk), not agent throughput. Agent count, channel volume, and ping frequency are all bounded by what I can actually read. Per-agent memory is bounded too — which is _why_ agents specialize rather than generalize.

**Out of scope.** Multi-user, sharing, org features. Cloud sync, accounts, telemetry. Autonomous work without dispatch. Any policy auto-applied without approval. Agents rewriting their own policy sets. Free-form agent-to-agent chatter beyond genuine blockers.

## Shape

- **Surfaces.** Channels for the team, per-project, and per-PR; 1:1 DMs with each agent. A project may be a repo _or_ a PR within a repo.
- **Dispatch.** Happens in the channel. Explicit `@agent` when I pick; the TL routes when a message is unaddressed. Both from the start — direct mention is a parse, TL routing is the fallback branch.
- **Agents.** All S-tier engineers, each specialized by angle: performance, security, abstractions, front-end, databases, infra. Specialization is deliberate memory partitioning, not just better reviews — it keeps each agent's policy set small enough to retrieve well.
- **Subagents.** Specialists spin up subagents at will to execute implementation, typically on a cheaper model. This makes an existing standing preference (model-per-phase, restated 12 times in 21 days) structural.
- **Observability.** Live per-agent and per-session telemetry — tokens, turns, time to response — streaming and always visible. The interface quality is itself a success criterion, not a reporting afterthought.

## Deliberate departures from the idea doc

All three were confirmed as intentional.

1. **The shell is not the commodity.** The idea doc sequences M0 → Track A (the loop, "the moat") → Track B (the shell, "the commodity that killed two funded competitors"). Interface quality and live telemetry are headline success criteria here, which promotes Track B to day-one work running alongside Track A. The competitors died with orchestration and _no_ learning loop; this has both.
2. **Project is finer-grained than "folder/repo."** The doc's Project primitive is a repo plus its conventions. A per-PR channel is ephemeral and dies on merge — a lifecycle the primitive does not currently model.
3. **Cross-pollination needs an engine, not just a brake.** The doc's only cross-project mechanism is the ≥2-project promotion rule, which _restrains_ generalization. Knowledge acquired in one project should actively reach the others. With specialization partitioning memory, this requires an explicit shared-vs-specialty policy tier the doc does not define.

## Open design questions raised by this intent

Design work, not intent work — recorded here because they follow directly from the departures above.

- **Shared vs. specialty policy tiers.** Cross-pollination and memory partitioning pull in opposite directions. The doc's scope dimension (agent / team / project / global) supplies the vocabulary but not the promotion and demotion rules between tiers.
- **Per-PR channel lifecycle.** Ephemeral channels need a defined death. Does the thread's learning get absorbed into the project channel on merge, or evaporate?
- **Concurrency.** Parallel agents across projects imply worktree isolation, per-agent process lifecycle, and a UI that answers "what needs _me_ right now" across N channels. Whether that is day-one or deferred is undecided.

The idea doc's own open questions (agent self-visibility, wrong-policy retirement, judged-tier placement, rule-set bloat, model progress, seed disclosure, fingerprint decay) remain open and unchanged.
