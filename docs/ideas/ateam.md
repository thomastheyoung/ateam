# ateam — an engineering team you install

## Problem statement

How might we let a developer manage a roster of AI agents the way an engineering manager manages a team — where feedback given once, in ordinary conversation, becomes a standard that is enforced everywhere, forever, and whose effect can be measured?

## Why now, grounded in your own data

This is not a hypothesis. It was measured against 21 days of real Claude Code history: **963 human prompts, 395 sessions, 19 projects**. A random sample of 320 prompts was classified by four independent agents.

| Measure | Result |
| --- | --- |
| Prompts that are feedback | 53 / 320 (16.6%) |
| Of feedback: **executable** (compilable to a deterministic check) | 22 (41.5%) |
| Of feedback: verifiable by LLM judge | 22 (41.5%) |
| Of feedback: one-off, no generalizable rule | 9 (17.0%) |
| Of feedback: **cross-project** | 38 (71.7%) |
| Executable rules that were also cross-project | **22 / 22 (100%)** |
| Process feedback vs output feedback | 26 vs 27 — an even split |
| Polarity | 64% standing preference · 30% negative · 6% praise |

The decisive finding is repetition. The same standing preferences were restated across the full corpus:

| Standing preference                   | Restatements | Sessions | Days | Projects |
| ------------------------------------- | ------------ | -------- | ---- | -------- |
| PE / adversarial review before commit | 54           | 31       | 18   | 3        |
| Cap subagent count                    | 39           | 24       | 15   | 4        |
| Strongly typed / no `any`             | 25           | 11       | 9    | 4        |
| Beads tracking + epic linkage         | 16           | 8        | 9    | 2        |
| Model-per-phase (Fable/Sonnet/Opus)   | 12           | 6        | 7    | 2        |
| CI green before merge                 | 11           | 11       | 7    | 1        |

Roughly **150+ restatements in three weeks**. Every one of the top six is executable and cross-project. Two classifier agents independently flagged the pattern without being asked, one concluding: _"the user is re-pasting a standing preference every session because nothing persists it."_

Two structural consequences:

1. **Half the feedback is about process, not code** — who reviews, how many agents, which model per phase, what gates a commit. Every competitor's memory feature targets code style. Nobody serves this, and it is trivially enforceable inside a harness you control.
2. **Feedback is syntactically unmarked.** It is embedded mid-paragraph in ordinary turns, mixed with new instructions. A "give feedback" button would capture almost none of it. Detection in the ingest path is a required component, not a nicety.

## Recommended direction

Build a local-first desktop app that installs a small team of persistent agents on your machine. You dispatch work in ordinary language; agents self-manage execution. The system continuously mines your normal conversation for standards, compiles the mechanical ones into gates that run in the execution path, and reports whether the team is actually getting better.

The organizing insight from the literature is that **storing feedback is solved and making it bind is not**. TRACE (arXiv:2606.13174) measured agents with working memory violating 57.5% of preferences they had successfully retrieved; baseline agents violated 100%. Compiling rules into runtime checks that must pass before task completion took violations to 37.6% in-distribution and 2.0% out-of-distribution. A second study (arXiv:2605.10039) found instruction compliance decays _within_ a session regardless of how rules are structured. Retrieval is not enforcement. **The product is a compiler, not a memory.**

### The primitives

Eight, grouped by how they change rather than by what they represent — because mutability discipline is what makes the rollback and audit stories work. You can only diff what was never overwritten.

**Identity — who and what.** Ordinary mutable config; declarations you own.

| Primitive | What it is | Mutability |
| --- | --- | --- |
| **Agent** | Role, specialty, default model, tools | Edited rarely, by you only. Never self-rewritten. |
| **Fingerprint** | A model of _you_ — style, working habits, tolerances | Copy-on-write, versioned. Advisory, never a gate. |
| **Project** | A folder/repo plus its conventions, stack, ramp-up doc | Yours; ramp-up doc is agent-drafted, you red-pen it |

**Governance — what binds.** Copy-on-write, because these are beliefs that can be wrong.

| Primitive | What it is | Mutability |
| --- | --- | --- |
| **Policy** | Trigger + scope + enforcement mode. Executable or judged. | Proposed by consolidation, approved by you, superseded bitemporally |
| **Ritual** | Declared cadence + scope + JTBD. The consolidation trigger. | User-creatable, expirable |

**Execution — what happens.** Append-only; these are facts.

| Primitive | What it is | Mutability |
| --- | --- | --- |
| **Task** | One reviewable change (or document). Spans sessions and agents. | Created by dispatch, closed on approval |
| **Record** | Per run: trace, tokens, turns, wall-clock, model, outcome, verbatim feedback | Immutable, append-only |
| **Channel** | Project- or team-scoped surface where agents raise blockers and decisions | Append-only |

Note that **scope** (agent / team / project / global) is a shared dimension, not a Policy field — Policy, Ritual, and Channel all take it as a parameter. Model it once.

#### How they relate

```mermaid
flowchart LR
    subgraph loop[" The loop — this is the product "]
        direction LR
        TASK[Task]
        RECORD[(Record<br/>append-only)]
        RITUAL[Ritual<br/>cadence + scope]
        DELTA[/Proposed<br/>policy deltas/]
        YOU((You))
        POLICY[Policy<br/>executable · judged]

        TASK -- emits --> RECORD
        RECORD -- read on cadence --> RITUAL
        RITUAL -- consolidates into --> DELTA
        DELTA -- approve / reject --> YOU
        YOU -- writes --> POLICY
        POLICY -- gates --> TASK
    end

    AGENT[Agent] -- executes --> TASK
    FP[Fingerprint<br/>copy-on-write] -- calibrates tone/defaults<br/>never gates --> AGENT
    RECORD -- seeds + updates --> FP
    PROJ[Project] -- scopes --> TASK
    PROJ -. ">=2 projects to go global" .-> POLICY
    AGENT -- surfaces blockers --> CHAN[Channel]
    CHAN --> YOU
    PREC[(Precedent<br/>library)] -- retrieved alongside --> TASK
    RECORD -- supplies cases --> PREC
```

The edges that carry weight:

1. **Record ← Task.** Every run appends. Records are the only ground truth; nothing else is measured.
2. **Ritual → reads Record → emits proposed policy deltas.** Consolidation is impossible at n=1, so a ritual's cadence _is_ the batch boundary. A ritual's output is proposals, not a summary.
3. **You → approve → Policy.** The only write path into Policy. No agent writes here — this is the ETH finding made structural.
4. **Policy → gates → Task.** Executable policies compile to hooks; judged policies to a verifier pass. This is the "compiler, not memory" claim in one edge.
5. **Fingerprint → calibrates → Agent**, and never appears on a constraint edge. That separation is the entire reason it is not a Policy.
6. **Record → seeds → Fingerprint.** Same corpus, different extraction — Record feeds both loops.
7. **Project scopes Task, Channel, and Policy**, and the ≥2-project promotion rule is specifically a Project→Policy edge.
8. **Agent → Channel → you.** Mostly one-way; agent-to-agent edges are structurally gated to genuine blocks.

The cycle **Record → Ritual → Policy → Task → Record** is the whole product. Everything outside it exists to give the loop a scope.

#### Modeling gaps, open

- **Proposed policy delta is an unnamed primitive.** It has its own lifecycle (proposed → approved / rejected → Policy), it is the artifact a ritual produces, and its rejection rate is a validation gate below. Anything whose rejection rate is measured is a thing.
- **The precedent library has no home in this list.** "Dual channel" under design rules calls for general policies _plus_ a retrievable case library (ExpeL). That is a second retrievable store alongside Policy, drawn from Record, and it needs a schema.
- **Record has two consumers on different clocks.** Ritual reads it on a cadence; Fingerprint extraction reads it continuously or on install. Undecided whether Fingerprint updates should also be ritual-gated — as written, the Fingerprint is the one store that changes without your approval and without a violation-rate signal to tell you when it went wrong.

---

**Agent.** Identity — role, specialty, default model, tools. Stable, edited rarely by you. Never self-rewritten.

**Policy.** A learned standard with a trigger, a scope (agent / team / project / global), and an enforcement mode. Two tiers, matching the 41.5 / 41.5 split in the data:

- _Executable_ — compiles to a hook, lint rule, assertion, or budget check that runs as a gate.
- _Judged_ — a standard a verifier agent assesses before work is marked done.

**Ritual.** A declared object, not a hardcoded feature: a markdown file with frontmatter carrying a cadence, a scope, a JTBD statement, inputs, outputs, and an optional end date. Weekly 1:1, task pre-mortem, project retro, a standing open 1:1 stream — all the same primitive at different cadence and scope. New rituals can be created at will; some expire.

Rituals are the **consolidation trigger**. The unsolved research problem is deciding when N scattered corrections constitute one pattern — impossible to judge at n=1. A ritual is the batch boundary where that judgment runs. A ritual's output is therefore not a summary; it is a set of **proposed policy deltas** for your approval.

**Record.** Append-only, per run: trace, tokens, turns, wall-clock, model, outcome, your feedback verbatim. This is what makes "too many turns" and "the same mistake again" queryable rather than impressionistic. Claude Code already writes most of this to disk — 811MB in three weeks — so this layer is largely a reader, not new instrumentation.

**Fingerprint.** A model of _you_, distinct from the policies that govern agents. Communication style, working style, how you phrase corrections, praise-to-correction ratio, recurring questions, working hours, tolerance for autonomy. Read by every agent to calibrate tone and defaults; **never a gate**. Kept separate from Policy on purpose — Policy constrains agent behavior and is enforceable; Fingerprint describes the human and is advisory. Merging them would mean trying to "enforce" a communication style, which is meaningless.

Stored **copy-on-write**: every revision is a new version with a timestamp and a pointer to what it superseded. Nothing is overwritten. This follows Graphiti's bitemporal model and answers the capability-erosion finding directly — if consolidation degrades the fingerprint, you can diff versions, see exactly what changed and when, and roll back. Without CoW, drift is silent and undiagnosable, and "why is my agent behaving differently this week" has no answer.

### First run is the seed

On install, the app imports and analyzes the existing Claude Code corpus. This is the cold-start solution and, measured on real history, it is substantial: 963 prompts, 395 sessions, 19 projects in the last 21 days alone.

Extracted on first run:

- **Standing preferences** — the ~10 policies restated 150+ times, ranked by frequency, span in days, and project count.
- **Communication style** — phrasing, directness, length, how corrections are typically expressed.
- **Working style** — session shape, task size, delegation habits, model choices, hours.
- **Praise-vs-correction ratio** — measured at 6% praise / 30% correction / 64% standing preference.
- **Recurring questions** — with a caveat: a repeated question is ambiguous. It may mean _cache this answer_, or it may mean _this keeps breaking_. Distinguish at extraction time; the second is a bug report, not a memory entry.
- **Project fingerprints** — per-repo conventions, stack, recurring pain.

The extraction schema is expected to evolve; the CoW history means adding a new data point later re-runs cleanly against the corpus without destroying what was already learned.

Two consequences beyond cold-start:

1. **The first run is the demo.** Competing memory features start empty and accrue slowly — Copilot Memory expires unused entries after 28 days, which indicates how thin real accrual is. Opening this app for the first time and being shown "you have told your agents to run a PE review before commit 54 times in 18 days across 3 projects" is a product moment nothing else offers.
2. **The seed is the control group.** It solves the measurement problem created by low task volume. Rather than underpowered weekly A/B tests, the pre-install corpus provides a **retrospective baseline**: restatement frequency per policy before the app existed, compared against after. That is a paired, historically-grounded number, and it is the honest version of the report card.

### Design rules the research dictates

- **Never let an agent rewrite its own policy set.** The ETH study found human-written context files help +4% while LLM-generated ones _hurt_ (−0.5% to −2%). ACE documents a context collapsing from 18,282 tokens / 66.7% accuracy to 122 tokens / 57.1% in one monolithic rewrite — below no-adaptation baseline. Use ACE-style itemized deltas with IDs and helpful/harmful counters, merged by deterministic non-LLM logic.
- **Target concrete trigger-scoped skills, not abstract maxims.** L2 procedural skills beat case retrieval by +68.5pp on ALFWorld and beat human-written skills by +21.5pp. L3 abstract rule induction is described in the literature as "largely empty." Prefer negative constraints — the only rule form with positive published evidence (+7–14pp).
- **Dual channel.** General policies _plus_ a retrievable precedent library (ExpeL). Cases carry specificity that rules lose.
- **Invest in retrieval, not write-time consolidation.** Retrieval precision correlates with performance at r=0.98; retrieval failures run 11–46% while utilization failures are a stable 4–8%. Raw chunks match or beat expensive extraction pipelines.
- **Require confirmation in ≥2 projects before a policy goes global.** Over-generalization from one codebase is the most likely way this becomes annoying.
- **Agents talk only when blocked.** ChatDev's canonical role hierarchy reports 40.6% correctness; Anthropic's production multi-agent system gives subagents fresh context and no knowledge of each other, coordinating through an artifact store. Channels are primarily where agents surface decisions to you.
- **Ratchet against capability erosion.** Self-evolution is non-monotonic across every channel studied. Every accepted correction becomes a frozen regression case; run the suite on each policy-set change; auto-demote policies whose harmful counter climbs.

### Stack

Wrap **Claude Code headless** via the Agent SDK. Policies compile to hooks and skills — already Claude Code's enforcement primitives, and `~/.claude/skills/` is already cross-project. Inherits tool use, permissions, sandboxing. **Tauri + Rust + SQLite**, macOS-first, which sidesteps the webview inconsistency that is Tauri adopters' most common regret. Conductor is a working reference implementation of this exact stack.

## Key assumptions to validate

- [x] **Enough feedback is compilable.** Threshold was 30%; measured 41.5% executable, 100% of those cross-project. **Validated.**
- [x] **Repetition is a real, ongoing tax.** 150+ restatements of ~10 policies in 21 days. **Validated.**
- [ ] **Policies retrieve and fire correctly.** The r=0.98 finding says this is where the product lives or dies. Test: instrument every gate; measure false-fire and miss rates on 2 weeks of real work.
- [ ] **A gate changes behavior more than a retrieved rule does.** The core TRACE claim, on your own work. Test: A/B the top 3 policies as gate vs. context-injection; compare violation rates on paired tasks.
- [ ] **Detection catches unmarked feedback.** The classifier must find corrections buried mid-paragraph. Test: hand-label 100 prompts, measure precision/recall against the pipeline.
- [ ] **Consolidation generalizes without over-reaching.** Test: for each proposed policy, check it against the ≥2-project rule and count how many you reject as too broad.
- [ ] **The seed is accurate, not just plausible.** A fingerprint extracted from 963 prompts will read convincingly whether or not it is correct — this is the seed's specific failure mode. Test: review the first-run report cold and mark each claim true / false / unfalsifiable. A high unfalsifiable count means the extractor is producing horoscopes.
- [ ] **The team framing changes your behavior.** Do named agents with visible records make you give more or better feedback than a single agent would? Purely qualitative; watch for it honestly.

## MVP scope

**In:**

- Two agents with distinct specialties and persistent identity, plus a TL. Two, not four — the minimum that makes "who does this apply to?" a real question, before token cost and unread channels bite.
- Projects as folders/repos, with a ramp-up pass producing a codebase-understanding doc you can red-pen.
- Tasks as the unit of work (one reviewable change), spanning multiple sessions and agents. Must accommodate work whose output is a document, not a diff.
- Channels — project-scoped and team-scoped — where agents surface blockers, decisions, and questions. Inter-agent threads structurally gated to genuine blocks.
- Feedback detection over normal conversation, proposing policies for your approval.
- Policy enforcement: executable → hooks/checks; judged → verifier pass before done.
- Ritual primitive with at least three declared instances shipped as examples (task pre/post-mortem, weekly 1:1, weekly retro) — user-creatable and expirable from day one.
- Record + report card: violation rate per policy, correction recurrence, tokens/turns per task, charted per agent over time.

**Out:**

- Multi-user, sharing, org features.
- More than three agents at launch.
- Autonomous agent-initiated work without dispatch.
- Any auto-application of a policy you have not approved.

## Milestones

Not one build. The MVP slices into components with a genuine dependency structure — and the key structural fact is that **the Record layer already exists on disk**. Claude Code writes 811MB of session JSONL in three weeks. That means the detection and consolidation pipeline can be built and falsified against real historical data _before a single agent runs inside the app_, decoupling the moat from the orchestrator.

### M0 — Corpus, seed, and fingerprint (foundation)

Reader over `~/.claude/projects/*/*.jsonl`. Normalizes prompts, tool calls, tokens, turns, timing, git branch, session lineage. Hand-labeled evaluation set of ~200 prompts. CoW fingerprint store with versioned revisions.

**This is not just a test harness — it is the first-run experience and ships as a feature.** The same extraction pipeline serves three jobs: seeding the fingerprint, producing the retrospective baseline for measurement, and providing the replay corpus that falsifies the thesis in M1.

**Unblocks everything. Build first, alone.**

### Then three tracks run in parallel

**Track A — The loop (the moat).** Depends on M0 only. No UI, no orchestration.

- **A1 Detection.** Classify feedback in unmarked conversation. Gate: precision/recall against the M0 labeled set.
- **A2 Consolidation.** Cluster related feedback into candidate policies with triggers and scope. ACE-style itemized deltas, deterministic merge. Gate: ≥2-project confirmation before global promotion; you reject fewer than half as over-broad.
- **A3 Compilation.** Executable policies → hooks/lint/assertions/budgets. Judged policies → verifier prompts. Gate: the top 6 measured policies compile and fire correctly on replayed history.
- **A4 Retrieval.** Trigger-matching and precedent lookup. Gate: false-fire and miss rates. _This is where the product lives or dies (r=0.98)._

**Track B — The shell (the commodity).** Depends on M0 only. Independent of Track A.

- **B1** Tauri + SQLite skeleton, project registry.
- **B2** Agent runtime: Claude Code headless via Agent SDK, session lifecycle, idle shutdown, resume-by-UUID.
- **B3** Task model — spanning sessions and agents, accommodating document-output work.
- **B4** Channels and threads, virtualized. Inter-agent messaging structurally gated to blocks.

**Track C — Rituals and measurement.** C1 depends on M0; C2–C3 depend on A2.

- **C1** Ritual primitive: frontmatter schema, scheduler, lifecycle, expiry. Ships with three example rituals.
- **C2** Ritual execution — consumes Record, emits proposed policy deltas.
- **C3** Report card: violation rate per policy, correction recurrence, tokens/turns per task, per agent over time.

### Convergence

- **M1 — Thesis proven, and the seed works.** A1→A2→A3 running on historical data. One real policy detected, compiled, and shown to fire correctly on replay — plus a readable first-run report of what the corpus revealed about you. _No app required._ If the policy loop fails here, stop: the idea is wrong and you have spent no time on an orchestrator. Note that the seed report has standalone value even if enforcement proves harder than expected.
- **M2 — Live enforcement.** A + B join. Policies gate real runs in real projects. First honest violation-rate number.
- **M3 — Full loop.** C joins. Rituals propose deltas, report card charts the trend.
- **M4 — The team.** Second agent and TL, ramp-up pass, channels as primary surface.

Sequencing rationale: the loop is the moat, the orchestrator is the commodity that killed two funded competitors (Vibe Kanban, Terragon — both with real daily usage). M1 falsifies the core thesis on historical data before any of the expensive, replicable half gets built.

## Not doing (and why)

- **Self-rewriting personas** — measured to degrade (−0.5% to −2%); context collapse is documented and severe. Deltas with counters instead.
- **Abstract rule induction ("Ada over-engineers")** — the least-validated rung on the compression ladder. Trigger-scoped and concrete only.
- **Free-form agent-to-agent conversation** — ChatDev 40.6%; laundering one model's opinion through a second agent burns tokens to manufacture the appearance of a second opinion.
- **Four-plus agents at launch** — review capacity is now the binding constraint (~11.4 hr/wk reviewing vs ~9.8 writing). More agents means more to read, which is the wrong direction.
- **Weekly A/B testing of policies** — at 5–20 tasks/week, per-task noise swamps it. The retrospective baseline from the seed replaces it: compare restatement frequency before install against after. Report directionally; do not ship a chart implying precision that does not exist.
- **LLM-as-judge as the primary metric** — position bias up to 75%, self-preference 10–25%. Rule-violation rate is deterministic and needs no judge; make it the headline number.
- **Cross-machine sync, cloud accounts, telemetry** — local-first, single-player. Not a v1 problem.

## Open questions

- **Does the agent see its own record?** Chat history makes visibility the default, and the default is risky — agents that see their own criticism tend toward hedging. Leaning: pass consolidated policies forward, not raw correction history. Unresolved.
- **What happens when a policy is wrong?** Bitemporal records (Graphiti-style) so superseded policies are invalidated with a timestamp rather than silently overwritten. Needs an explicit retirement UI.
- **Where does the judged tier run** — as a gate before done, or as an async review that files feedback? Gate is stronger, slower, and more annoying.
- **Rule-set bloat.** Every policy costs context. At what count does retrieval degrade, and what is the eviction policy?
- **The commodity risk.** Ten hardcoded policies would replicate most of the measured value. The defensibility is the discovery pipeline, not the rules — is that enough of a moat, and does it matter for a single-player tool?
- **Model progress.** If the next model simply does the right thing, the rulebook is dead weight. Policies encoding _your_ preferences age better than policies patching model deficiencies. Bias the corpus accordingly.
- **How much of the seed do you show, and when?** A fingerprint extracted from three weeks of your own words will be uncomfortably accurate in places. Showing everything on first run is the strongest demo and also the most intrusive. Unresolved: full report, progressive disclosure, or opt-in per category.
- **Does the fingerprint decay?** Working style from six months ago may be stale. CoW gives the mechanism to age or re-weight old revisions, but the policy for doing so is undecided — and unlike policies, there is no violation-rate signal to tell you when a fingerprint entry has gone wrong.
