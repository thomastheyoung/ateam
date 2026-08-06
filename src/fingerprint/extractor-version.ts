/**
 * `EXTRACTOR_VERSION`: a hand-maintained stamp the standing-preferences
 * extractor writes into every payload it produces, the same role
 * `READER_VERSION` (`src/app/reader-version.ts`) plays for corpus scans —
 * see that module's doc comment for the general argument (not a package
 * version, not a git SHA) this one does not repeat.
 *
 * BUMP THIS ON EITHER OF TWO CHANGES, both of which change what a payload
 * MEANS without changing its shape:
 *   1. `catalogue.ts`'s `PREFERENCE_PATTERNS` changes — a pattern added,
 *      removed, or edited (a phrase, a slug, a label, anything). The digest
 *      guard in `tests/unit/fingerprint-catalogue.test.ts` already fails the
 *      build the moment the catalogue's bytes change without a matching
 *      version bump, so in practice this trigger is enforced mechanically,
 *      not left to a reviewer's memory.
 *   2. The COUNTING LOGIC in `standing-preferences.ts` changes — how a
 *      phrase hit is attributed to a session, how quarantine/boilerplate
 *      exclusion composes with matching, anything that changes which hits
 *      count without changing the catalogue's own bytes. This trigger is
 *      NOT mechanically enforced (the digest guard only watches the
 *      catalogue), so it depends on whoever edits that module noticing.
 *
 * Do NOT bump for a change that touches neither — a comment edit, a
 * refactor of the extractor's internals that cannot change output, a test
 * added alongside no logic change. A version that moves on every commit
 * would make comparing two revisions' `extractorVersion` fields useless for
 * the one thing it exists to answer: "did two extractions see the catalogue
 * and the counting rules the same way."
 *
 * FORMAT: a monotonic integer string, matching `READER_VERSION`'s
 * precedent — NOT a date, unlike `RATES_VERSION`
 * (`src/domain/tokens.ts`, `'2026-08-03'`). `RATES_VERSION` can afford a
 * date because token-rate tables change at most a few times a year, so a
 * same-day collision is not a realistic risk for it. This module's two
 * bump triggers are ordinary code edits — a catalogue phrase tweaked and
 * the counting logic adjusted in the same afternoon is a completely
 * plausible single session's work — and a date-keyed version would make
 * both edits collide on one string, silently erasing the fact that two
 * distinct meanings of "extractor" existed that day. An incrementing
 * integer cannot collide this way: every bump is a new, distinct value
 * regardless of how many happen on one calendar day.
 *
 * Lives in its own module, not folded into `catalogue.ts` — the digest
 * guard test needs to import the version and the catalogue as two
 * independent values and assert a relationship between them
 * (`EXTRACTOR_VERSION in CATALOGUE_DIGESTS`); collapsing them into one
 * module would make "the catalogue changed but the version didn't" and
 * "the version changed but the catalogue didn't" the same import, which is
 * exactly the distinction that test exists to catch.
 *
 * History:
 *   1 — 2026-08-06. Initial: `PREFERENCE_PATTERNS` as pre-registered by
 *       AGENT A (this catalogue's first commit).
 *   2 — 2026-08-06. Corrected: two PE reviewers measured phrase behavior
 *       THROUGH THE REAL PIPELINE (`toMatchablePrompts` -> `matchSpans`,
 *       post-quarantine/post-boilerplate) rather than by raw sqlite `LIKE`
 *       count, and found v1's numbers overstated by ~4x (they measured
 *       pre-exclusion text) and its "8 chars + must contain a space" hygiene
 *       rule was a bad proxy borrowed from `boilerplate.ts`'s LINE-level
 *       recurrence analysis — a different quantity that says nothing about
 *       a single TOKEN's non-preference rate. Replaced the space
 *       requirement with a measured `jargonAllowance` (postExclusionHits /
 *       nonPreferenceHits, admission at <=0.10) for bare-token phrases, and
 *       broadened four patterns (pe-code-review, delegate-subagent,
 *       worktree, elite-architect) to their now-justified bare tokens,
 *       removing the narrower phrases they subsume. `beads-tracking` was
 *       measured and deliberately NOT broadened (its bare token splits into
 *       two speech acts, only one of which is a restatement, at a ~84%
 *       non-preference rate against its own claim) — its `restatementLabel`
 *       was narrowed instead to match what its surviving phrases actually
 *       measure. See `catalogue.ts`'s module comment, "THE POSTURE: BROAD
 *       ON VOCABULARY, STRICT ON PROVENANCE," for why this module's
 *       false-negative-only contract (inherited from quarantine.ts/
 *       boilerplate.ts) does not transfer to a module whose job is a COUNT
 *       rather than a provenance decision.
 *   3 — 2026-08-06. LABEL FIDELITY. A PE reviewer read the rendered sheet as
 *       the H2 scorer will and predicted 3 of 8 claims FALSE, which fails the
 *       >=70% gate. Two shared one cause: v2 broadened `phrases` to bare
 *       tokens but left `restatementLabel` describing the PRIOR narrow list,
 *       and that label becomes the claim's statement verbatim. So `worktree`
 *       asserted "create a NEW worktree" while its token matched cleanup and
 *       incidental mentions too (3 of 5 rendered refs contradicted the
 *       statement's own verb), and `commit-then-push` asserted "immediately
 *       after committing" while half its phrase list never mentions a commit.
 *       Both labels restated to what their phrases measure. `beads-tracking`
 *       had the mirror-image defect — v2's analysis correctly rejected the
 *       bare token for being ~84% state-QUERIES, then kept `open beads`,
 *       which matches only that rejected speech act; the phrase is removed,
 *       so here the count DOES move, correctly.
 *
 *       Recorded plainly because it is the boundary this version exists to
 *       make visible: a label is a DESCRIPTION of what an unchanged phrase
 *       list measures, so correcting one is a fidelity fix and moves no
 *       count, whereas removing `open beads` is a matcher change and does.
 *       Both belong in the same bump; only the second alters a measurement.
 */
export const EXTRACTOR_VERSION = '3'
