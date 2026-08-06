import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],

    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/cli/**', 'src/**/*.d.ts'],
      reporter: ['text', 'html'],

      // Thresholds live here rather than in a CI flag so a local run enforces
      // exactly what CI does. The raised entries are the files whose bugs are
      // silent: a wrong filter, tree walk, or text-extraction rule produces
      // plausible numbers that poison every downstream claim, and a CoW bug
      // loses history with no error. Everything else is a floor for review
      // attention, per the spec: "coverage is a floor for review attention,
      // not a goal in itself."
      //
      // These name FILES, not the `src/corpus/**` directory they replaced.
      // A directory glob is evaluated over the union of whatever currently
      // matches, which has two failure modes here. During Phase 1 the
      // directory is half-built — a walker and a Zod schema module land weeks
      // before the normalizer — so the bar fires against code it was not
      // written for, and the pressure is to loosen it. Afterwards the average
      // lets a thoroughly tested lines.ts subsidize a thin normalize.ts in the
      // same directory. Naming files is therefore strictly stronger, not a
      // relaxation.
      //
      // A threshold whose file does not exist yet is dormant, not failing:
      // an empty glob passes. So normalize.ts and filter.ts (Phase 2) are
      // armed here, in a commit that predates the code they gate.
      //
      // lines.ts, walk.ts, and fs.ts sit at the 70% floor deliberately. A line
      // splitter's bugs are loud — it throws, or it returns the wrong number
      // of lines and a fixture test says so. The 90% bar is reserved for the
      // layers where a bug is a plausible wrong answer instead of a failure.
      thresholds: {
        // `corpus verify`'s four modules — same "bugs are silent" argument as
        // the rest of this list: a wrong reconciliation check produces a
        // plausible-looking PASS/FAIL, not a crash. Measured directly against
        // this codebase (not guessed) before arming: verify.ts 99.25/90.78/
        // 100/100, verify-stats-input.ts 100/90.00/100/100, verify-render.ts
        // 90.16/86.00/95.23/90.9, verify-independent.ts 97.41/88.31/100/99
        // (stmts/branch/func/lines). Lines and functions armed at 90, matching
        // this table's convention.
        //
        // Branches armed at 85, not 90 — the one deliberate departure from the
        // convention above. `verify-independent.ts` measured 88.31% and
        // `verify-render.ts` measured 86.00%; both clear 85 today but neither
        // clears 90. The gap in both files is DEFENSIVE code describing states
        // `runVerify`'s own construction makes UNREACHABLE, not undertested
        // real behavior: `CHECK_FNS` (verify.ts) is closed by `satisfies
        // Record<CheckId, CheckFn>`, so a `CheckId` with no implementation is a
        // `tsc` error at that object literal, never a runtime branch a test
        // could exercise; `renderCheckBlock`'s `CHECK_SPECS.find(...) ===
        // undefined` guard (verify-render.ts) exists only because
        // `Array.prototype.find`'s return type cannot express what
        // `AllChecksCovered`'s witness already proves. A threshold that forced
        // 90% branch coverage here would force someone to write a test that
        // cannot fail — construct a `CheckOutcome` for a check id that does
        // not exist, or otherwise fight the type system to reach code the type
        // system has already ruled out — which is the exact habit `bd
        // memories`' "a green suite proves nothing about whether a test CAN
        // fail" rule exists to stop. 85 is the honest floor: high enough to
        // catch a real regression in either file's REACHABLE branches, low
        // enough to not manufacture a test whose only job is padding a number.
        'src/app/verify.ts': { lines: 90, branches: 85, functions: 90 },
        'src/app/verify-stats-input.ts': { lines: 90, branches: 85, functions: 90 },
        'src/app/verify-render.ts': { lines: 90, branches: 85, functions: 90 },
        'src/app/verify-independent.ts': { lines: 90, branches: 85, functions: 90 },
        // Branches at 90 here, not 85: this module is six lines with no
        // unreachable defensive code, so the exemption the four above earn
        // does not apply. It holds the ENTIRE exit-code decision `corpus
        // verify` exists to produce — a regression here turns a failing M0
        // gate into a passing one with nothing else to notice — and it was
        // covered only by the global 70% floor until this line.
        'src/app/verify-exit.ts': { lines: 90, branches: 90, functions: 90 },
        // `label review`'s decision layer. Both files are here for the reason
        // this block's opening comment gives — "a plausible wrong answer
        // instead of a failure" — and the wrong answer is specific and
        // measured. `review-io.ts` decides whether an exception means "the
        // labeler pressed Ctrl-D" or something else; mistranslating a real I/O
        // error into an abort ends a session early and looks like a clean
        // exit. `review.ts` decides whether a partially-answered item is
        // persisted; the design it replaced stored `notes: ":q"` into ground
        // truth and then skipped that item forever on resume (bd ateam-cim.39,
        // D1). Neither failure throws, and both land in the evaluation set
        // every M1 score is measured against.
        //
        // Branches at 85, not 90, for the reason `verify.ts` and its siblings
        // earn: the `instanceof` and `code ===` guards have unreachable
        // defensive arms that a threshold could only be met by writing a test
        // that cannot fail.
        'src/app/review.ts': { lines: 90, branches: 85, functions: 90 },
        'src/app/review-io.ts': { lines: 90, branches: 85, functions: 90 },
        // `label sample`'s decision layer, armed when it acquired a second
        // exported function (`serializeSampleMeta`, ateam-cim.43). Until then
        // it sat on the global 70% floor, which is far below what the sample
        // draw warrants: it produces the frozen evaluation set every M1 score
        // is measured against, and its two decisions both fail QUIETLY —
        // `noStore` silently records nothing, and a short population warns
        // rather than throwing (both by design, see the module). Measured at
        // 100/100/100 before arming, per this block's stated discipline.
        //
        // Branches at 90, not 85, on `verify-exit.ts`'s precedent above: this
        // module has no `instanceof`/`code ===` guards and so no unreachable
        // defensive arms — every branch in it is reachable and directly
        // tested, so the exemption `review.ts` earns does not apply here.
        'src/app/sample.ts': { lines: 90, branches: 90, functions: 90 },
        // `label spotcheck`'s pure core and use-case layer (ateam-59k.1).
        // Criterion 2 is "the only check in M0 that catches the
        // implementation and the spec sharing a misreading" (spec:427-429) —
        // a bug in `rejectionReason`'s R1-R4 partition or `allocateStrata`'s
        // disproportionate draw produces a plausible-looking spotcheck that
        // silently fails to probe the one cell (R3) it exists to probe, with
        // nothing crashing. Same "plausible wrong answer, not a failure"
        // argument as `review.ts`/`sample.ts` above, so the same 90-line/90-
        // function bar applies to both files. `app/spotcheck.ts` has no
        // `instanceof`/`code ===` guards and clears 90 branches outright.
        //
        // `label/spotcheck.ts` is armed at 85 branches, not 90, on
        // `verify.ts`'s precedent above: `allocateStrata`'s water-fill loop
        // indexes `allocation[i]`/`bucketSizes[i]` inside `for (i = 0; i < k;
        // ...)`, always in range by construction, but `tsconfig.json`'s
        // `noUncheckedIndexedAccess` forces every such read through `?? 0`
        // regardless — each one is an unreachable defensive branch the type
        // system cannot see is impossible, the same shape as
        // `verify-render.ts`'s `CHECK_SPECS.find(...) === undefined` guard.
        // `allocateStrata`'s own `capacity[0]` re-check after an already-
        // proven `capacity.length > 0` is the same pattern once more.
        // Measured directly before arming: 100/88.57/100/100
        // (stmts/branch/func/lines) — the 8 branches short of 90 are exactly
        // these `?? 0`/`!== undefined` guards; every OTHER branch in the file
        // (both `rejectionReason`'s R1-R4 partition and every reachable path
        // through the water-fill loop, including the two-pass reclaim and
        // early-break cases) is directly tested. Forcing 90 here would mean
        // writing a test that cannot fail to cover a line that cannot break
        // (`bd memories mutating-the-subject-is-not-enough`).
        'src/label/spotcheck.ts': { lines: 90, branches: 85, functions: 90 },
        'src/app/spotcheck.ts': { lines: 90, branches: 90, functions: 90 },
        // The subprocess classifier and the transport seam. Same rule as the
        // two above: a bug here is a plausible wrong answer, not a failure.
        // `cli-classifier.ts` maps a CLI envelope onto labels — a mis-parse
        // produces a wrong LABEL, not a crash, and those labels become the
        // observed feedback rate that criterion 4's committed band is computed
        // from. `runner.ts` decides which transport backs a run at all; its
        // exhaustive switch is what makes adding a transport a compile error
        // rather than a silent fall-through to the wrong classifier.
        'src/llm/cli-classifier.ts': { lines: 90, branches: 85, functions: 90 },
        'src/llm/runner.ts': { lines: 90, branches: 85, functions: 90 },
        // `label machine-pass`'s use-case logic. This module computes a
        // number — criterion 4's feedback-rate band — that gets COMMITTED TO
        // GIT as an unrenegotiable pre-commitment (spec:441); the 70% floor
        // is the wrong bar for code whose bug is a plausible wrong band, not
        // a crash.
        'src/app/machine-pass.ts': { lines: 90, branches: 85, functions: 90 },
        // `label report`'s decision layer (ateam-cim.46/ateam-cim.45): the
        // four checks that enforce criterion 4's pre-commitment, plus the
        // exit-code mapping and text/JSON rendering. Same "plausible wrong
        // answer, not a crash" argument as machine-pass.ts above — a wrong
        // verdict here either lets a violated pre-commitment read as clean or
        // fails a genuinely honored one, and neither throws on its own.
        // Measured directly against this codebase before arming: 98.18/96.77/
        // 100/99.02 (stmts/branch/func/lines). The one uncovered branch
        // (checkArithmeticDrift's `band.p !== recomputed.p`) is UNREACHABLE
        // by construction — see that function's own doc comment — so 90/85/90
        // leaves headroom rather than chasing a branch no input can drive.
        'src/app/report.ts': { lines: 90, branches: 85, functions: 90 },
        // The subprocess choke point is deliberately NOT armed above the 70%
        // floor, and the silence would otherwise read as an oversight. It sits
        // in the same position as `corpus/fs.ts`: a thin wrapper over a Node
        // built-in whose branches are OS outcomes (EPIPE, SIGTERM, ENOENT,
        // maxBuffer overflow) reachable only by spawning real processes. Those
        // paths are tested — see tests/integration/llm-subprocess.test.ts —
        // but pinning a number here would push the next person toward
        // simulating an OS rather than exercising one.
        'src/corpus/text.ts': { lines: 90, branches: 90, functions: 90 },
        'src/corpus/normalize.ts': { lines: 90, branches: 90, functions: 90 },
        // filter.ts was never created, and this entry is deliberately left
        // armed. The spec's structure table names it, but `corpus/text.ts`
        // already owns the filter — "this function lives in src/corpus/text.ts
        // and nowhere else" — so a filter.ts could only wrap it, creating a
        // second import path for the one rule the spec spends four paragraphs
        // insisting has exactly one. Dormant, not failing: if the file ever
        // does appear, it is gated from its first line.
        'src/corpus/filter.ts': { lines: 90, branches: 90, functions: 90 },
        // Tree reconstruction: a degenerate walk that treats files as flat
        // lists still produces prompt counts, just inflated ones, because
        // abandoned branches get counted as repeated feedback. Named here
        // before the file exists, while it is still free to do so.
        'src/corpus/tree.ts': { lines: 90, branches: 90, functions: 90 },
        'src/store/cow.ts': { lines: 90, branches: 90, functions: 90 },
        // `src/fingerprint/**` (ateam-3a1, W1 half 1): boilerplate detection
        // and quarantine-span exclusion. Both are the "plausible wrong
        // answer, not a crash" shape this block's opening comment gates on —
        // a wrong span silently poisons every evidence quote downstream
        // (`report --verify-refs` re-matches by substring, so a wrong offset
        // never throws, it just fails a check nobody is running yet), and a
        // no-op boilerplate detector silently lets the 27-prompt contaminated
        // block reorder the ranking with no crash anywhere. Measured directly
        // against this codebase before arming, per this block's own
        // discipline: boilerplate.ts 100/100/100/100;
        // quarantine.ts 98.76/97.61/100/100 (stmts/branch/func/lines) —
        // re-measured after PE mutation review round 3 fixed a real bug in
        // `mergeRanges` (an inverted `{start,end}` range sorted by its raw,
        // un-normalized `start` and produced overlapping, duplicated-text
        // spans — `invertRanges` is the public composition seam
        // `boilerplate.ts`'s spans flow through, and that module never
        // learned "start <= end" as an invariant to uphold before calling
        // in) and added a third chrome-detection rule (box-drawing
        // structural glyphs `│├└┌┐┘┬┴┼` at line-start, measured in 29 corpus
        // prompts each). See both modules' own doc comments for the
        // measured populations that motivated every fix in this file.
        //
        // quarantine.ts's one uncovered branch (`line === undefined` inside
        // `while (i < lines.length)`) is UNREACHABLE by construction — the
        // loop bound already guarantees `lines[i]` is defined — the same
        // `noUncheckedIndexedAccess`-forced defensive guard this file's
        // `verify-render.ts`/`label/spotcheck.ts` entries document above.
        // Branches armed at 95, not 100, to leave that one guard uncovered
        // without forcing a test that cannot fail to reach it; lines/
        // functions armed at 100 since both are genuinely fully exercised.
        //
        // boilerplate.ts's branches are armed at 100, not pre-loosened to 95
        // (N5 in review round 3 offered the choice): every branch measured
        // today is REACHABLE and directly tested — the file's one `===
        // undefined` check (`textsPerLine.get` returning unset) is a real
        // first-seen/already-seen split, not a `noUncheckedIndexedAccess`
        // defensive guard like quarantine.ts's — so there is no unreachable
        // branch to make room for yet. Loosening ahead of an actual
        // occurrence would arm below measured reality, which is the
        // practice this block's own opening comment (and this project's
        // "measure, then arm" discipline) argues against. If a future edit
        // adds a genuine `noUncheckedIndexedAccess`-forced unreachable
        // branch here, drop this to 95 then, with the same justification
        // quarantine.ts's entry gives.
        'src/fingerprint/boilerplate.ts': { lines: 100, branches: 100, functions: 100 },
        'src/fingerprint/quarantine.ts': { lines: 100, branches: 95, functions: 100 },
        // `src/fingerprint/standing-preferences.ts` (ateam-3a1, W1 half 2,
        // agent B's span/session primitives — `toMatchablePrompts`,
        // `matchSpans`, `toSessionFacts`/`isSubstantive` — plus agent C's
        // counting/claim-assembly layer appended to the same file —
        // `countRestatement`, `toClaim`, `toBaselineMetric`, and their
        // private helpers). Same "plausible wrong answer, not a crash"
        // argument as its two siblings above: a wrong span here silently
        // poisons an evidence quote downstream (no throw — `report
        // --verify-refs` re-matches by substring), a concatenate-then-search
        // bug in `matchSpans` fabricates a match for text that never
        // appeared contiguously, a first-seen/last-seen bug in
        // `toSessionFacts` produces a wrong session timestamp only when the
        // input happens not to already be in timestamp order, and (agent
        // C's layer) a `substantiveTotal - restatedSessions` tautology in
        // `countRestatement` or an independent re-derivation in
        // `toBaselineMetric` would each pass a naive test suite while being
        // wrong on the live corpus — see that layer's own doc comments.
        //
        // Lines/functions armed at 100, branches at 95 — measured directly
        // against this codebase before arming (agent B's baseline):
        // 100/100/100 stmts/functions/lines, one uncovered branch (the `??
        // []` fallback in `toMatchablePrompts`, where `boilerplateSpansByUuid`
        // is built from the exact same `prompts` array being mapped over, so
        // a lookup miss is unreachable by construction).
        //
        // Re-measured after agent C's layer landed: 100/96.96/100/100
        // (stmts/branch/func/lines) — branches still clear 95 with headroom.
        // The one ADDITIONAL uncovered branch is `enclosingMatchableSpan`'s
        // `found ?? { start: match.start, end: match.end }` fallback: `found`
        // is `prompt.matchable.find(...)` locating the matchable span that
        // contains a match `matchSpans` itself produced, and `matchSpans`
        // only ever emits spans measured within one of `prompt.matchable`'s
        // own entries (see that function's doc comment) — so, precisely like
        // `toMatchablePrompts`'s `?? []` above, the fallback is unreachable
        // by construction, not undertested real behavior. Same
        // `noUncheckedIndexedAccess`-shaped defensive-guard exemption
        // `quarantine.ts`'s entry above documents — forcing 100 here would
        // require a test that cannot fail rather than one that catches a
        // real regression.
        //
        // Re-measured again after the PE-review fixes to `selectEvidenceRefs`
        // (dominant-project showcase pass, ateam-3a1 follow-up): 100/97.29/
        // 100/100. `dominantProject` and the showcase lookup in
        // `selectEvidenceRefs` were both written to AVOID introducing new
        // unreachable branches rather than to accept and document more of
        // them — `dominantProject` finds its winner by iterating
        // `sessionsByProject` directly instead of re-walking `sorted` and
        // re-looking-up each entry (which would need its own `?? 0` for a
        // lookup that can never miss), and the showcase's two nested
        // `undefined` checks collapse into one (`dominant === undefined ?
        // undefined : sorted.find(...)`) because `sorted.find` can only fail
        // when `dominant` already did. Still exactly the two pre-existing
        // unreachable branches (`toMatchablePrompts`'s `?? []`,
        // `enclosingMatchableSpan`'s `?? {...}`) documented above.
        'src/fingerprint/standing-preferences.ts': { lines: 100, branches: 95, functions: 100 },
        // AGENT A's pre-registration catalogue (this commit): DATA-ONLY
        // modules, so "100% coverage" here means only "the module evaluates
        // without throwing" — there is no branch logic to exercise, by the
        // same design argument the catalogue's own doc comment gives against
        // regex/predicate fields. Armed at 100/100/100 anyway, matching
        // boilerplate.ts's precedent immediately above: a data module with
        // zero branches trivially clears 100% branch coverage the first time
        // any test imports it, so pinning below 100 would not buy headroom
        // for anything real, only mask an import that silently stopped
        // happening.
        'src/fingerprint/catalogue.ts': { lines: 100, branches: 100, functions: 100 },
        'src/fingerprint/extractor-version.ts': { lines: 100, branches: 100, functions: 100 },
        // `report first-run`'s three app-layer modules (ateam-x7i): claim
        // validation/blind projection/ref verification, the pure renderer,
        // and the exit-code mapping. Same "plausible wrong answer, not a
        // crash" argument this block's opening comment gates on, sharpened
        // by a PE mutation review that found 5 survivors against an
        // UNARMED 100%-covered suite before these tests existed: a blind
        // sheet silently missing its checkbox block, `--verify-refs`
        // reaching `EXIT_OK` with `refs verified: yes` printed despite never
        // running, and the run-invalidity ordering guard (RULING 6) having
        // zero integration coverage were all invisible to a green suite.
        // Every one of those mutants now has a dedicated killing test.
        //
        // Armed at 90/90/90 rather than the 100% this suite currently
        // measures, per this block's own "measure, then arm" discipline —
        // 100% is the number 5 mutants survived, so it is not itself
        // evidence of a sound suite, and pinning below the freshly-measured
        // ceiling leaves room for a legitimately unreachable defensive
        // branch (the `noUncheckedIndexedAccess`-forced pattern several
        // entries above document) without immediately re-opening this
        // comment. Measured directly against this codebase after the C1-C4/
        // N1/N3/N4 fixes landed: first-run.ts 100/100/100/100,
        // first-run-render.ts 100/100/100/100, first-run-exit.ts
        // 100/100/100/100 (stmts/branch/func/lines).
        'src/app/first-run.ts': { lines: 90, branches: 90, functions: 90 },
        'src/app/first-run-render.ts': { lines: 90, branches: 90, functions: 90 },
        'src/app/first-run-exit.ts': { lines: 90, branches: 90, functions: 90 },
        // `fingerprint extract`'s use-case layer (agent E, W2): the refusal
        // ordering (partial-store, then empty-corpus, then the
        // lastScanRunId invariant), the asOf-before-boilerplate population
        // filter, the singular category choke point, and the deterministic
        // claim sort. Same "plausible wrong answer, not a crash" argument as
        // `sample.ts`/`first-run.ts` above: a swapped refusal order silently
        // writes a permanent revision over a truncated corpus, and a
        // transposed category string (`'standing-preference'` vs.
        // `'standing-preferences'`) is a valid string for the WRONG union on
        // both sides, so only a runtime check — not the type system — can
        // catch it (see `app-fingerprint-extract.test.ts`'s dedicated
        // transposition test). Measured directly against this codebase
        // before arming, per this block's own discipline: 100/100/100/100
        // (stmts/branch/func/lines). Armed at 90/90/90, matching
        // `sample.ts`'s precedent, to leave headroom rather than pin the
        // freshly-measured ceiling.
        'src/app/fingerprint-extract.ts': { lines: 90, branches: 90, functions: 90 },
        lines: 70,
        branches: 70,
        functions: 70,
      },
    },
  },
})
