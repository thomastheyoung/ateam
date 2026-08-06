# Protocol: scoring the first-run report

Status: committed 2026-08-03, **before any report has been generated**. That ordering is the point — see "The standing rule" below.

Governs success criterion 6 of `docs/specs/m0-corpus-seed-fingerprint.md`: the author reads the first-run report cold and marks every claim **true / false / unfalsifiable**, with a gate of **≥70% true and ≤15% unfalsifiable**.

## Why this protocol exists

Criterion 6 is the only M0 gate that can genuinely fail, and it is self-scored: one person is author, extractor-builder, and judge. The spec names the failure mode precisely — a fingerprint extracted from thousands of prompts "will read convincingly whether or not it is correct."

The horoscope problem has two halves, and a protocol that only addresses one is not a gate:

1. **The extractor** can emit unfalsifiable prose.
2. **The reader** can agree with anything plausible.

Structural defenses in the claim schema handle the first. This protocol handles the second, and pre-commits the definitions so a near-miss cannot be renegotiated after the fact.

## Definitions (pre-committed)

| Verdict | Means |
| --- | --- |
| **True** | The author affirms the statement **and** would expect the cited evidence to support it. |
| **False** | The author denies the statement, or the evidence does not in fact support it. |
| **Unfalsifiable** | No imaginable observation of the corpus could settle the question either way. |

The third is the one that matters. "You value clear code" is not false — it is unscoreable, and a report full of such statements can score 100% "true" while being worth nothing. The ≤15% ceiling is what makes the ≥70% floor mean anything.

## What the extractor must produce

Enforced by the claim schema and the renderer, not by discipline. A claim missing any of these does not render:

- **A quantity with a denominator.** "54 of 963 prompts", never "often".
- **A span** — sessions, days, projects.
- **≥3 verbatim evidence refs**, each `(sessionId, promptUuid, excerpt)`. `report --verify-refs` re-queries every ref against the store and re-matches the excerpt; a dangling ref fails the build.
- **A `counterCount`** — instances the extractor found that contradict the claim. Zero is itself a claim.
- **A non-empty `falsifiedBy`** — the observation that would refute it.

That last field does the heaviest work. Forcing the extractor to state what would refute a claim is the direct structural negation of a Barnum statement: "you value clean code" has no honest `falsifiedBy`, so it dies at the schema rather than at the gate.

Style categories render as **measured proxies only** — median prompt length, imperative-mood ratio, correction phrasings with quotes. A bare adjective without an operational definition and a count is a schema violation, because those are exactly the claims that score unfalsifiable and blow the 15% budget.

## Procedure

### 1. Blind pass

`report first-run --blind` renders statements and quantities with **evidence withheld** — and also without `falsifiedBy` or `counterCount`, per amendment 2. Score every claim cold.

This separates two questions that are easy to conflate: _do I recognise this as true about myself_ (the product moment) and _does the evidence actually support it_ (extraction correctness). A horoscope passes precisely when the two are answered together.

### 2. Open pass

Open the full report. Adjudicate disputed claims against their evidence. A claim scored true blind but whose evidence does not support it becomes **false** — this is an extraction bug, and the blind pass is what surfaces it.

Score each claim on its own count and its own full evidence set. One prompt can legitimately restate several preferences at once, so the same quote may appear under more than one claim — see amendment 3.

### 3. Decoy check

The renderer injects **4–6 machine-perturbed decoys** — real claims, altered — excluded from the 70/15 arithmetic and scored alongside everything else. This is the only check in the protocol that tests the _reader_ rather than the extractor. Without it, criterion 6 is a self-administered exam with the answers in the room.

**Which decoy goes in which pass is the part that has to be right.** An earlier draft put all decoys in the blind pass, which is unsound: a count-decoy in the blind pass shows a number with no evidence, and rejecting "27 of 963" in favour of the unseen true "54 of 963" would require recalling a statistic about three weeks of your own history that the protocol has deliberately withheld. That check punishes the reader for an impossible task, so it fires constantly and the void rule below becomes noise.

| Decoy type | Pass | Why it belongs there |
| --- | --- | --- |
| **Polarity inverted** — "you prefer X" where the corpus says not-X | **Blind** | You have direct introspective access to your own preferences. No evidence needed to reject it. |
| **Count halved** | **Open** | The evidence refs carry the real count. Accepting a halved count _with contradicting evidence visible_ is unambiguous non-checking. |
| **Project set swapped** | **Open** | Same reasoning — the refs name the projects. |

> **If a count-decoy or project-decoy is marked "true" in the open pass, `report score` exits non-zero and refuses to print a gate verdict at all.**

Not "reports it separately". Not "flags it for consideration". The tally is **not computed**, because a reader who accepts a claim contradicted by evidence sitting in front of them is agreeing with plausibility, and under those conditions the measurement carries no information regardless of what percentage the real claims scored. A gate a human can look past is not a gate; an exit code that blocks closing the beads issue is.

Recovery: re-score after a break, or hand the report to a second reader. If a second reader is ever available, that is the preferred path for H3 — it is strictly stronger than any self-check.

**On "sealed".** The manifest is written to `data/` under a filename derived from a seed the renderer prints only _after_ `report score` runs. This is a speed bump, not a commitment scheme: the author owns the machine, the code, and the seed, and could defeat it trivially. It is worth having because the failure mode being defended against is inattention, not fraud — but it should not be described as a guarantee it cannot provide.

### 4. Tally

`report score` parses the checkbox block and **first** checks the decoys. If any count- or project-decoy was marked true, it exits non-zero having printed only that fact — no percentages, no verdict. Otherwise it computes %true / %false / %unfalsifiable over non-decoy claims and evaluates the gate.

The ordering is the enforcement. A tool that prints "gate passed (note: 2 decoys accepted)" invites reading past the parenthetical.

## If the gate fails

Triage every failed claim into exactly one bucket, then act:

| Bucket | Symptom | Action |
| --- | --- | --- |
| **(a) Extraction bug** | Count wrong, evidence dangling, excerpt mismatched | Fix the extractor, re-run. The claim was never the problem. |
| **(b) Overgeneralisation** | Evidence resolves and is real, but the claim says more than the evidence supports | Tighten the extractor's prompt or threshold. Re-run. |
| **(c) Structurally unfalsifiable** | The category cannot produce claims with an honest `falsifiedBy` | Drop the category from the default report and write an ADR saying why. |

Bucket (c) is a legitimate outcome, not a defeat. A report of four falsifiable categories is worth more than six categories where two are horoscopes.

Without this table pre-committed, a 55%-true result becomes either a demoralising dead end or a quietly renegotiated threshold. With it, the result is actionable.

## Shift it left

Criterion 6 fails at human-read time, at the very end, after all engineering is "done". That is the worst possible place to discover the claim format is wrong.

So it is exercised early: as soon as the `standing-preferences` extractor works — **before** the LLM-heavy extractors exist — render a mini-report of that one category and run this entire protocol on its ~10 claims. **Without decoys — see amendment 1.**

`standing-preferences` is the most falsifiable category (every claim is a count over a date range across named projects). If it scores badly, the claim constraints get tightened before the pattern is replicated across five more extractors. Cost: an afternoon. Value: the difference between one prompt-tuning cycle and six.

## The standing rule

> **Gate thresholds and definitions may only change in a commit that predates the measurement they gate.**

One person is author, labeler, and judge of criteria 2, 4, and 6. The pressure to reinterpret a near-miss is structural, not a character flaw, and it is best handled by making the reinterpretation mechanically visible: a threshold changed after a measurement shows up in `git log` as exactly what it is.

## Amendments

Changes to this protocol after its 2026-08-03 commit. Each one records what changed, why, and — because the standing rule is the reason this section exists — that it predates the measurement it affects.

### Amendment 1 — H2 runs without decoys (2026-08-06)

**What changed.** "Shift it left" required the H2 pilot to run "this entire protocol on its ~10 claims, decoys included". Decoy injection is deferred to H3; H2 runs the blind pass, the open pass, and the verdict definitions, but with no seeded perturbations.

**Why.** Decoy design is the expensive half of the scoring apparatus — a sealed manifest of 4–6 reproducible perturbations (counts halved, projects swapped, polarity flipped) excluded from the 70/15 math. Building it before H2 pushes the first human signal about claim quality a day or more later, and H2's purpose is to reach that signal early enough to retune before the pattern is copied into five more extractors.

**What this costs, stated plainly.** The two halves of the horoscope problem are the extractor and the reader. Decoys are the only instrument that tests the second one. Without them:

- A **bad** H2 score is fully informative. The claim constraints are wrong and get tightened — which is the entire reason the pilot exists.
- A **good** H2 score is **not** evidence that criterion 6 is on track, and must never be reported as such. An unmeasured reader agreeing with plausible claims produces the same score as a sound instrument reading sound claims. H2 may be used to tighten constraints, never to declare the gate likely to pass.

**Unchanged.** H3 (`ateam-10r`) still requires the full decoy manifest, and the void rule stands: if a perturbed-count decoy is marked "true", the gate result is void regardless of percentage. Criterion 6's actual gate is scored once, at H3, with the instrument check intact.

**Ordering.** Committed before `ateam-3a1` (the `standing-preferences` extractor) lands and therefore before any claim has been rendered or scored. The measurement this affects has not been taken.

### Amendment 2 — the blind pass also withholds `falsifiedBy` and `counterCount` (2026-08-06)

**What changed.** "Renders statements and quantities with evidence withheld" named only the evidence refs. The blind pass now withholds three things: the evidence refs, `falsifiedBy`, and `counterCount`. It shows the statement, the quantity with its denominator, and the span.

**Why.** The blind pass has to be able to return **unfalsifiable**, and the ≤15% ceiling on that verdict is what makes the ≥70% floor mean anything. `falsifiedBy` is the field that makes a claim _look_ falsifiable — it is the extractor's own argument that the claim could be refuted, which is the judgement the reader is being asked to make unaided. Printing it beside the claim pre-answers the question the pass exists to ask.

`counterCount` withheld for the narrower reason that it is a statement about what the corpus contains — "we looked for contradicting instances and found N" — and so is evidence in the sense that matters here, even though it renders as a bare number rather than a quote.

Both are shown in the open pass, where adjudicating a claim against the evidence is the job.

**What this does not change.** The verdict definitions, the 70/15 gate, and the open pass are untouched. This narrows what the blind renderer prints; it does not alter what any verdict means.

**A note on scope.** This is a definitional change to the instrument, not a threshold change, and it is recorded here for the same reason a threshold change would be: the standing rule's protection comes from the change being visible in `git log` at a point that predates the measurement, and that protection does not distinguish between the two kinds.

**Ordering.** Committed before `ateam-x7i` (the renderer that implements `--blind`) lands, and therefore before any report has been rendered blind or scored. The measurement this affects has not been taken.

### Amendment 3 — a shared quote across claims is expected, not double-counting (2026-08-06)

**What changed.** The open pass now states explicitly that each claim is scored on its own count and its own full evidence set, and that the same quote legitimately appearing under several claims is not evidence of double-counting. Nothing about the verdict definitions or the gate changes.

**Why.** Measured on the first real extraction, three claims — `pe-code-review`, `delegate-subagent`, and `elite-architect` — draw an identical first evidence ref: "commit, have a PE agent + /elite-architect code review, collab with them on the findings". That is honest. The prompt restates three preferences in one sentence, and each claim cites it because each preference genuinely appears in it. But a scorer meeting three claims that open with the same quote can reasonably read them as one observation wearing three hats, and mark two of them false on that basis.

That would be a scoring artifact, not an extraction defect, and it is expensive: at eight claims the ≥70% floor permits two falses, so a single misread of this shape can consume the entire budget. The counts are genuinely independent measurements over largely disjoint session sets — the shared prompt is one session out of 41, 41, and 27 respectively — and the remaining refs on each claim differ.

**The rejected alternative, recorded so it is not re-proposed.** Suppressing a shared ref from all but one claim was considered and rejected. It would withhold a genuine piece of evidence from a claim it genuinely supports, in order to manage an impression, and it would make each claim's evidence depend on what other claims happen to be showing — breaking the per-claim independence the rest of this protocol rests on. The fix belongs in the reader's instructions, not in the extractor.

**What this does not change.** The verdict definitions, the 70/15 gate, the blind pass, and the triage buckets are untouched. A claim whose evidence genuinely fails to support it is still false under bucket (a).

**Ordering.** Committed before any claim has been rendered or scored. The measurement this affects has not been taken.
