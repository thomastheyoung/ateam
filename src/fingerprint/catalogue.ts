/**
 * The pre-registered vocabulary of standing-preference restatements: for each
 * preference slug, the literal phrases whose presence in a user prompt counts
 * as the user RESTATING that preference, plus the two labels a report needs
 * to explain a hit to a reader.
 *
 * DATA ONLY, DELIBERATELY — no regex, no predicate functions, no
 * function-valued field anywhere in this file. That is not a style
 * preference; it is the property the rest of this module comment, and the
 * digest guard in `tests/unit/fingerprint-catalogue.test.ts`, depend on:
 *
 *   - A regex is not REVIEWABLE. `/pe.{0,20}review/i` reads as "PE review,
 *     loosely," but a reviewer cannot tell by looking whether `.{0,20}`
 *     admits "principal component analysis review" or excludes a genuine
 *     "PE, once you finish the migration, review" without mentally running
 *     the engine. A literal substring has no such gap: "pe code review"
 *     matches exactly the bytes it spells, and a reviewer reading the string
 *     has already seen everything the matcher will ever see.
 *   - A regex is not meaningfully DIFFABLE. Changing `.{0,20}` to `.{0,30}`
 *     is a one-character diff whose matched-set change is unbounded and
 *     unreadable from the diff itself — exactly the property a
 *     pre-registration commit exists to prevent. A pre-registered catalogue's
 *     entire value is that a later edit to it is visible AS an edit with a
 *     stated, measured reason (see the per-pattern comments below), not
 *     hidden inside a quantifier.
 *   - A regex is a CATASTROPHIC-BACKTRACKING HAZARD on this specific corpus.
 *     `boilerplate.ts`'s own doc comment records a 741-char pasted
 *     instruction block recurring 17 times and a 751-char sibling recurring 8
 *     — exactly the pathological input shape that turns an innocent-looking
 *     `.*`-heavy pattern into an extractor that hangs on real corpus data
 *     instead of failing loudly. A literal substring search is
 *     `String.prototype.includes`, linear in input length with no such
 *     failure mode.
 *   - A function-valued field is UNHASHABLE, which would kill the digest
 *     guard outright. `CATALOGUE_DIGESTS` in the test file hashes
 *     `canonicalJson(PREFERENCE_PATTERNS)` — the same canonical-JSON
 *     machinery `src/store/cow.ts` uses to make fingerprint revisions
 *     byte-identical on read. `JSON.stringify` silently drops function
 *     values, so a catalogue with even one predicate function would let that
 *     function change — the matching LOGIC itself — with NO effect on the
 *     digest. That is a check that cannot fail: the exact defect class `bd
 *     memories checks-that-cannot-fail` names, arriving through the guard
 *     meant to catch silent catalogue drift. `jargonAllowance` (below) is
 *     itself pure data for the same reason — a recorded measurement, not a
 *     rule that computes one.
 *
 * CASE-INSENSITIVE MATCHING, DELIBERATELY DIVERGING FROM
 * `boilerplate.ts`/`quarantine.ts`'s NEVER-FOLD-CASE RULE. Those two modules
 * compare a prompt's text TO ITSELF — for that comparison, folding case can
 * CREATE a false identity that was never there in the source text. This
 * module compares a prompt's text to a HAND-WRITTEN VOCABULARY chosen in
 * advance — "PE review," "pe review," and "Pe Review" are the SAME
 * restatement, and treating them as different would produce an undercount
 * driven by sentence position, which is noise this extractor has no business
 * being sensitive to.
 *
 * THE MATCHING CONTRACT: every phrase in this file is stored lowercase, and
 * the matcher folds candidate text to lowercase before comparing. Storing
 * phrases already-lowercase makes "is this catalogue internally consistent" a
 * property the test file can check directly against the exported constant.
 *
 * ============================================================================
 * THE POSTURE: BROAD ON VOCABULARY, STRICT ON PROVENANCE.
 * ============================================================================
 *
 * This is the single load-bearing idea in this file, stated here so a future
 * editor does not "restore consistency" with `boilerplate.ts`/`quarantine.ts`
 * and reintroduce the defect this section exists to prevent.
 *
 * Those two sibling modules decide PROVENANCE — is this span of text the
 * user's own, or a paste/transcript echo? — and for that decision, erring
 * toward EXCLUSION is correct: a false positive there (failing to quarantine
 * pasted text) fabricates evidence, which the H2 scorer catches and marks
 * FALSE, while a false negative (over-quarantining genuine user text) merely
 * undercounts a claim that is, by construction, already about *observed*
 * restatement. Undercounting is the safe side of THAT error.
 *
 * This module decides a COUNT — how many sessions restated a preference —
 * and for a count, undercounting is NOT the safe side. The asymmetry that
 * makes this true is about what a HUMAN READER of the resulting claim can and
 * cannot see:
 *
 *   A FALSE MATCH is VISIBLE and SELF-LIMITING. A claim carries >=3 verbatim
 *   quoted evidence refs (H2's own contract), and the human reviewer reads
 *   them during the open pass. If a matched phrase does not actually support
 *   the claimed preference — "worktree" hit inside a pasted JSON stats blob's
 *   `"worktree-state"` key, say — the reader sees a quote that plainly is not
 *   a restatement, and scores the claim FALSE. The system is paid for its own
 *   mistake, immediately, by the exact mechanism designed to catch it.
 *
 *   A MISS is INVISIBLE, structurally, not just in practice. The reader sees
 *   three genuine quotes among the ones the extractor DID find, confirms they
 *   support the claim, and scores it TRUE — with no way to learn that a
 *   fourth, fifth, and sixth genuine restatement existed in sessions the
 *   phrase list never matched. A claim's entire content IS its count; an
 *   undercounted claim is a FALSE claim (the number is wrong) that the H2
 *   protocol is structurally blind to, because evidence refs are sampled from
 *   the MATCHED set — they can only ever confirm what was found, never reveal
 *   what was missed.
 *
 * So the two failure modes are not symmetric here the way they are in
 * quarantine/boilerplate, and the phrase-selection posture has to be the
 * mirror image of theirs: broad enough on vocabulary to catch real
 * restatements even at some false-positive cost (self-correcting via the
 * open-pass read), while remaining exactly as strict as ever on PROVENANCE
 * (a phrase must still only match `MatchablePrompt.matchable` spans — text
 * that survived quarantine/boilerplate exclusion — never text known to be a
 * paste or transcript echo).
 *
 * THE JARGON-ALLOWANCE MECHANISM operationalizes "broad enough, but not
 * unbounded." A phrase under 8 characters is never admissible (no
 * measurement rescues "yes" or "bd"); a phrase of 8+ characters with a space
 * is admissible on the ordinary hygiene rule alone (a multi-word phrase is
 * already specific enough that domain-jargon over-matching is rare and, when
 * it happens, is exactly the self-limiting case above). A bare 8+ character
 * TOKEN with no space — "worktree," "subagent," "elite-architect" — needs
 * more than length alone, because a single token is more likely to have an
 * unrelated sense than a multi-word phrase is. `jargonAllowance` is the
 * recorded justification: a hand-classified measurement, taken through the
 * REAL extraction pipeline (`toMatchablePrompts` -> `matchSpans`, i.e.
 * POST-quarantine and POST-boilerplate-exclusion — never a raw `LIKE` count,
 * which measures a different, larger, pre-exclusion population), of how many
 * of the phrase's post-exclusion hits are genuine non-preference usage.
 *
 * THE 0.10 THRESHOLD, why not looser. Evidence refs are a SAMPLE of the
 * matched set (H2 draws >=3 per claim, not all of them). If the true
 * non-preference rate is p, the chance that ALL of 3 independently sampled
 * refs happen to be clean is `(1-p)^3`; at p=0.10 that is 0.729, so there is
 * roughly a 27% chance at least one of three shown refs is a bad one — already
 * an uncomfortable rate for a claim meant to read as pre-registered, reviewed
 * evidence. Loosening the bar past 0.10 pushes that chance higher for no
 * offsetting benefit; tightening it further would reject phrases (like
 * "worktree" at 2/26 =~ 0.077, comfortably under the bar) that are measurably
 * safe. 0.10 is deliberately not "round and convenient" — it is the point
 * past which the self-limiting-visibility argument above stops comfortably
 * holding for a 3-ref sample.
 *
 * PHRASE HYGIENE, the surviving mechanical rule: every phrase is at least 8
 * characters. A phrase under 8 characters is inadmissible outright, with no
 * jargonAllowance able to rescue it — `boilerplate.ts`'s own module comment
 * measured "yes" recurring 30 times and "commit" 9, both organic, and no
 * measured non-preference RATE changes the fact that a 3-5 character token
 * is indistinguishable from ordinary prose at that length. The now-retired
 * "must contain a space" half of the old rule was a bad proxy for the actual
 * concern: its evidence base (`boilerplate.ts`'s LINE-level recurrence
 * counts) measured whether a LINE recurs verbatim across prompts, which says
 * nothing about whether a single TOKEN like "worktree" has non-preference
 * senses in this corpus. Measuring the token's actual post-exclusion
 * false-positive rate directly, via `jargonAllowance`, replaces that proxy
 * with the real quantity.
 *
 * PROVENANCE OF THE MEASUREMENTS BELOW: every phrase's post-exclusion session
 * and prompt counts, and every `jargonAllowance.nonPreferenceHits`, were
 * measured 2026-08-06 by running the REAL pipeline
 * (`store.query.prompts({human:'only', finalPathOnly:true, depth1Only:true})`
 * -> `toMatchablePrompts` -> `matchSpans` per candidate pattern, unioned by
 * `sessionId`) against `data/evidence.db`, via a throwaway script deleted
 * after use — never a raw sqlite `LIKE` count, which measures pre-exclusion
 * text and overstates every number by including pasted/quarantined spans the
 * extractor itself will never see. Where a pre-exclusion count is mentioned
 * for contrast, it is labeled explicitly as pre-exclusion.
 */

export interface JargonAllowance {
  /** The single-token phrase this allowance justifies. Must equal one entry in the pattern's `phrases`. */
  readonly phrase: string
  /** DISTINCT SESSIONS matched by `phrase` through the real pipeline (post-quarantine, post-boilerplate), not a raw LIKE count. */
  readonly postExclusionHits: number
  /** Of those matched sessions, how many were hand-classified as NOT a genuine restatement (paste remnants, unrelated senses, etc.). */
  readonly nonPreferenceHits: number
  /** ISO date the classification was performed, so a stale allowance is visible as stale rather than silently trusted forever. */
  readonly measuredAt: string
}

export interface PreferencePattern {
  readonly slug: string
  readonly phrases: readonly string[]
  readonly restatementLabel: string
  readonly falsifiedBy: string
  /**
   * Present only when `phrases` contains at least one bare (no-space) token
   * admitted under the jargon-allowance mechanism described in the module
   * comment above, rather than under the plain multi-word hygiene rule.
   */
  readonly jargonAllowance?: JargonAllowance
}

export const PREFERENCE_PATTERNS: readonly PreferencePattern[] = [
  // BROADENED this round. Post-exclusion, real pipeline: 'pe agent' = 33
  // sessions / 40 prompts, hand-classified 0/33 non-preference (0%,
  // comfortably under the 0.10 bar) — every hit is a genuine ask to involve
  // a principal-engineer agent. 'pe code review' (singular, not plural) =
  // 11 sessions / 13 prompts post-exclusion; deliberately the singular form,
  // not 'pe code reviews' (plural), because the plural alone measures only
  // 9 sessions / 10 prompts post-exclusion — the singular catches 2 sessions
  // the plural silently drops. Union of the two phrases: 41 sessions / 51
  // prompts. 'ask a pe agent' (the prior round's narrow phrase, 6 sessions /
  // 8 prompts post-exclusion) is now redundant — every one of its hits is
  // subsumed by 'pe agent' — and is removed rather than kept alongside a
  // phrase that is a superset of it, per the intra-pattern
  // no-redundant-phrase rule this catalogue already enforces by test.
  {
    slug: 'pe-code-review',
    phrases: ['pe agent', 'pe code review'],
    restatementLabel: 'asked for a principal-engineer (PE) agent or code review before proceeding',
    falsifiedBy:
      "a session where the user explicitly told the assistant to skip PE review, or committed/merged work without ever invoking one, despite the phrase appearing in the user's own prompt text",
    jargonAllowance: {
      phrase: 'pe agent',
      postExclusionHits: 33,
      nonPreferenceHits: 0,
      measuredAt: '2026-08-06',
    },
  },

  // BROADENED this round to the single bare token 'subagent'. Post-exclusion,
  // real pipeline: 41 sessions / 55 prompts, hand-classified 1/41 (2.4%)
  // non-preference — one hit lands inside a pasted stats table, well under
  // the 0.10 bar. The prior round's three narrow phrases ('delegate to a
  // subagent' 9/11, 'delegate implem' 3/3, 'team of subagents' 5/5
  // post-exclusion) are removed as now-redundant substring subsumption:
  // every one of them contains 'subagent' as a substring, so the broadened
  // pattern strictly dominates their combined coverage.
  {
    slug: 'delegate-subagent',
    phrases: ['subagent'],
    restatementLabel: 'asked the assistant to delegate implementation work to a subagent',
    falsifiedBy:
      "a session where the assistant did the implementation work itself in the main thread despite the phrase appearing in the user's own prompt text earlier in the same session",
    jargonAllowance: {
      phrase: 'subagent',
      postExclusionHits: 41,
      nonPreferenceHits: 1,
      measuredAt: '2026-08-06',
    },
  },

  // NOT broadened. Measured and INTENTIONALLY LEFT NARROW — see the module
  // comment's stopping rule: a phrase change must be justified by a measured
  // false-positive ratio or by provenance, never by session count alone.
  //
  // Post-exclusion, real pipeline: bare 'beads' = 27 sessions / 31 prompts,
  // but hand-classification of all 31 matched prompts found the hits split
  // into TWO DIFFERENT SPEECH ACTS: (a) FILING — "create a bead for this
  // effort," "file beads for the followups," "create beads first" — a
  // genuine restatement of "track this as a bead"; and (b) QUERYING
  // existing state — "list all open standalone beads," "is the entire
  // effort saved in beads?", "walk me through the remaining open beads" —
  // asking what already exists, which is not a restatement of any standing
  // preference. Only ~5 of 31 matched prompts are speech-act (a); the rest
  // are (b). That is a ~84% non-preference rate against this pattern's OWN
  // restatement claim (filing), far past the 0.10 bar — 'beads' is
  // correctly rejected as a bare-token broadening, independent of and in
  // addition to the raw session-count comparison.
  //
  // The two narrow, filing-specific phrases from the prior round survive
  // unchanged: 'create a bead' (3 sessions / 3 prompts post-exclusion) and
  // 'open beads' (3 sessions / 3 prompts post-exclusion) — both multi-word,
  // both admissible under the plain hygiene rule with no jargonAllowance
  // needed, and both measured clean (every sampled hit is genuine filing or
  // a direct list-request tied to a specific action, not the generic
  // state-query noise the bare token pulls in).
  //
  // `restatementLabel` NARROWED accordingly: the prior round's label ("file
  // or check status of") conflated the two speech acts this measurement now
  // shows are distinct. The label now names only what the two surviving
  // phrases actually measure — filing/creating — matching restatement
  // semantics elsewhere in this catalogue (the claim is about what the user
  // asked FOR, not about every mention of the underlying noun).
  {
    slug: 'beads-tracking',
    // 'open beads' REMOVED (2026-08-06, second round). The analysis above is
    // right and the phrase list did not follow it: having rejected the bare
    // token because ~84% of its hits are speech-act (b) — QUERYING existing
    // state rather than filing — this list kept a phrase that matches ONLY
    // speech act (b). Its two rendered hits were "audit open beads epics, and
    // see if they're still relevant" and "list open beads that either are
    // epics OR don't 'belong' to any epic": generic state queries under a
    // claim that says "file a NEW item". Removing it is the same fidelity
    // correction applied to `worktree`'s label, taken on the phrase side
    // because here the label already matched the measured ruling.
    phrases: ['create a bead'],
    restatementLabel: 'asked the assistant to file a new beads issue-tracker item',
    falsifiedBy:
      "a session where work proceeded and was closed out with no beads item ever filed, despite the phrase appearing in the user's own prompt text",
  },

  // Post-exclusion, real pipeline: 'enter plan mode' = 11 sessions / 11
  // prompts (unchanged from the prior round's already-exclusion-adjusted
  // figure; this phrase's hits do not overlap the 27-prompt pasted
  // plan-mode block, so quarantine/boilerplate exclusion removes nothing
  // further here). Not broadened this round — no bare-token candidate for
  // this slug was proposed or measured, and 'plan mode' alone (without
  // 'enter') was already rejected in the prior round for contamination by
  // the pasted block.
  {
    slug: 'plan-before-impl',
    phrases: ['enter plan mode'],
    restatementLabel: 'asked the assistant to plan before implementing',
    falsifiedBy:
      "a session where implementation-editing tool calls appear before any plan-mode transition or planning artifact, despite the phrase appearing in the user's own prompt text earlier in the same session",
  },

  // BROADENED this round to the single bare token 'worktree'. Post-exclusion,
  // real pipeline: 26 sessions / 33 prompts, hand-classified 2/26 (7.7%)
  // non-preference — both non-preference hits trace to the SAME pasted JSON
  // stats blob (a `"worktree-state"` key inside a corpus-stats dump quoted
  // back into a prompt), not two independent false-positive sources. 7.7%
  // is under the 0.10 bar. The prior round's two narrow phrases ('new
  // worktree' 14/15, 'worktree off main' 4/4 post-exclusion) are removed as
  // now-redundant substring subsumption — both contain 'worktree'.
  {
    slug: 'worktree',
    phrases: ['worktree'],
    // LABEL FIDELITY (2026-08-06, second round): this label previously read
    // 'asked the assistant to create a new git worktree for the work' — the
    // label for the PRIOR round's narrow phrase list ('new worktree',
    // 'worktree off main'). When the phrases broadened to the bare token, the
    // label was not updated with them, so the claim asserted a CREATE while
    // the token matched any worktree mention: cleanup ('see if any have been
    // merged'), maintenance ('merge main into this worktree'), and incidental
    // nouns all counted toward a claim that said "create". Three of five
    // rendered refs contradicted the statement's own verb, which is a FALSE
    // under the protocol's definition ("the evidence does not in fact support
    // it") and a defect in the LABEL, not in the count. Restated to what the
    // token measures. The count does not move.
    // Phrased to read grammatically after the statement template's leading
    // "Restated " — the template prefixes every label, so a label starting
    // with a past-tense verb ("worked in ...") renders as "Restated worked
    // in ...". Every label in this catalogue must be a verb phrase that
    // follows "Restated " cleanly.
    restatementLabel: 'a preference for working in git worktrees',
    falsifiedBy:
      "a session where all work happened on a single checkout and git worktrees were never used or discussed, despite the phrase appearing in the user's own prompt text",
    jargonAllowance: {
      phrase: 'worktree',
      postExclusionHits: 26,
      nonPreferenceHits: 2,
      measuredAt: '2026-08-06',
    },
  },

  // Post-exclusion, real pipeline: 'merge when green' = 12 sessions / 12
  // prompts, 'ci is green' = 3 sessions / 3 prompts — both unchanged from
  // the prior round's counts (these hits happen not to overlap any
  // quarantined/boilerplate span). Not broadened this round — no bare-token
  // candidate was proposed or measured for this slug.
  {
    slug: 'ci-green-merge',
    phrases: ['merge when green', 'ci is green'],
    restatementLabel: 'asked the assistant to wait for CI to pass before merging',
    falsifiedBy:
      "a session where a merge or push-to-main happened while CI was still running or had failed, despite the phrase appearing in the user's own prompt text earlier in the same session",
  },

  // BROADENED this round to the single bare token 'elite-architect'
  // (already the catalogue's one intentionally-hyphenated compound; it
  // contains a hyphen but no space, so it needed a jargonAllowance under the
  // new rule exactly as the other bare tokens did). Post-exclusion, real
  // pipeline: 27 sessions / 29 prompts, hand-classified 0/27 (0%)
  // non-preference — every hit is a genuine invocation of the
  // elite-architect skill/agent. The prior round's narrower phrase 'pe +
  // /elite-architect' (17 sessions / 19 prompts post-exclusion) is removed
  // as now-redundant substring subsumption — every one of its hits also
  // contains 'elite-architect' — and the broadened token additionally
  // catches invocations that pair the skill with something other than a PE
  // review, which the narrower phrase structurally could not.
  {
    slug: 'elite-architect',
    phrases: ['elite-architect'],
    restatementLabel: 'asked the assistant to invoke the elite-architect skill',
    falsifiedBy:
      "a session where the elite-architect skill/agent was never invoked despite the phrase appearing in the user's own prompt text",
    jargonAllowance: {
      phrase: 'elite-architect',
      postExclusionHits: 27,
      nonPreferenceHits: 0,
      measuredAt: '2026-08-06',
    },
  },

  // Post-exclusion, real pipeline: 'commit, push' = 2 sessions / 2 prompts,
  // 'push it and open' = 2 sessions / 2 prompts — both unchanged from the
  // prior round's counts. Not broadened this round — no bare-token
  // candidate was proposed or measured for this slug, and the organic
  // signal remains thin and scattered across many non-dominant phrasings,
  // as the prior round already recorded.
  {
    slug: 'commit-then-push',
    // LABEL FIDELITY (2026-08-06, second round). The label read 'push
    // immediately after committing', but half the phrase list does not
    // mention committing at all: 'push it and open' matched "push it and open
    // a PR" twice, which supports "push and open a PR" and is silent on
    // sequencing after a commit. With only four refs on this claim the
    // unsupported half was proportionally loud. Restated to the union the two
    // phrases actually share — pushing and opening a PR as the step after
    // work is done. The count does not move.
    phrases: ['commit, push', 'push it and open'],
    restatementLabel: 'asked the assistant to push and open a PR once work was committed',
    falsifiedBy:
      "a session where committed work was left unpushed with no PR opened by session end, despite the phrase appearing in the user's own prompt text",
  },

  // REJECTED OUTRIGHT, unchanged from the prior round: `strongly-typed`,
  // `conventional-commits`, `concise-no-preamble`.
  //   - "strongly typed": every on-path depth-1 human hit falls inside the
  //     single known 27-prompt pasted boilerplate block; zero organic
  //     residual. This is a PROVENANCE rejection (the text is not the
  //     user's own), not a vocabulary one, and the broad-on-vocabulary
  //     posture above does not touch provenance rejections at all.
  //   - "conventional commits"/"conventional commit": 0 hits at any
  //     phrasing tried.
  //   - "no preamble"/"be concise"/"skip preamble" and other
  //     concise-no-preamble phrasings: 0 hits at every phrasing tried.
  //   All three are already stated in the user's global CLAUDE.md, and
  //   restatement measures FRICTION — a preference the assistant already
  //   honors by default has nothing for the user to restate, so near-zero
  //   organic hits is the correct reading, not a measurement gap.
]
