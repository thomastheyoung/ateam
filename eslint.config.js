import js from '@eslint/js'
import tseslint from 'typescript-eslint'

/**
 * Type-aware linting runs against the TypeScript 6 compat package while `tsc`
 * builds with TypeScript 7 — see docs/adr/0001-toolchain.md.
 *
 * The `typescript` dependency in package.json is deliberately an alias to
 * @typescript/typescript6, and TS 7 lives under @typescript/native. Do not
 * "fix" that inversion: typescript-eslint does a bare `require("typescript")`
 * and throws on major >= 7, so the alias is what makes these rules run at all.
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'data/**', 'fixtures/**'],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        // tsconfig.eslint.json, not tsconfig.json: the build config contains
        // only shippable source, so tests and *.config.ts are outside it.
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // The corpus is the user's live Claude Code history. An accidental write
      // is data loss with no undo, so filesystem access funnels through one
      // module that opens read-only. This is a SYNTACTIC rule, so it keeps
      // working regardless of what happens to type-aware linting across TS
      // upgrades — which matters, given how this project reached TS 7.
      //
      // `patterns`, not `paths`: `paths` matches exact specifier strings, so it
      // caught `node:fs` and `node:fs/promises` while leaving the prefix-less
      // `fs` and `fs/promises` wide open. Both give a fully write-capable fs.
      //
      // `child_process` was, until this rule, entirely unrestricted — only
      // `node:fs` (above) and `cli/artifact.ts` were ever grouped. That was an
      // oversight, not a permission: `corpus/fs.ts`'s charter is that "a module
      // that never imports `node:fs` cannot write, move, or delete anything,
      // by construction rather than by discipline" (src/corpus/fs.ts:10-11).
      // `execFile('rm', ['-rf', ...])` — or any shell invocation reachable from
      // a module that touches corpus text — defeats that guarantee just as
      // completely as a stray `writeFileSync` would, and does it through a
      // door the fs restriction does not watch. Same `patterns`-not-`paths`
      // reasoning as above: `paths` would catch `node:child_process` and leave
      // the prefix-less `child_process` wide open.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*'],
              message:
                'Import from src/corpus/fs.ts instead — the single choke point for filesystem access, which opens the corpus read-only.',
            },
            {
              group: [
                'child_process',
                'child_process/*',
                'node:child_process',
                'node:child_process/*',
              ],
              message:
                'Import from src/llm/subprocess.ts instead — the single choke point for spawning subprocesses.',
            },
          ],
        },
      ],

      // `no-restricted-imports` does not see dynamic import, so the static
      // form alone leaves `await import('node:fs')` (or `node:child_process`)
      // open.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression > Literal[value=/^(node:)?fs(\\/|$)/]',
          message: 'Dynamic import of fs is restricted. Import from src/corpus/fs.ts instead.',
        },
        {
          selector: 'ImportExpression > Literal[value=/^(node:)?child_process(\\/|$)/]',
          message:
            'Dynamic import of child_process is restricted. Import from src/llm/subprocess.ts instead.',
        },
        {
          selector: "CallExpression[callee.name='createRequire']",
          message:
            'createRequire() bypasses the fs import restriction. Import from src/corpus/fs.ts instead.',
        },
      ],

      // The spec bans `any` outright, and strict typing is one of the top-six
      // standing preferences this product exists to enforce. Errors, not warnings.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
    },
  },

  // The one module allowed to import node:fs.
  {
    files: ['src/corpus/fs.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // The one module allowed to WRITE via node:fs — see its own doc comment for
  // why this is the deliberate mirror image of the exemption above rather
  // than a second hole in the same wall. `src/corpus/fs.ts` stays read-only;
  // this is the separate choke point `label sample`'s `--out` write goes
  // through, so the corpus read-only guarantee is untouched by it existing.
  {
    files: ['src/cli/artifact.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // The one module allowed to import node:child_process — see its own doc
  // comment for the MECHANICAL/CONVENTIONAL split. Turning the whole rule off
  // (rather than narrowing the pattern list) matches the strength of the two
  // exemptions above, and is the same trade: nothing stops this file from also
  // importing node:fs but the reviewer reading its charter comment.
  {
    files: ['src/llm/subprocess.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // `privacy-guard.test.ts` spawns the guard the way the pre-commit hook does.
  //
  // Named by exact path, and NOT as a blanket `tests/**`, for the reason the
  // node:fs block gives a few lines down: a blanket exemption would remove the
  // guard exactly where a test could spawn something against the real corpus.
  // The restriction above stays in force for every other test file.
  //
  // The subprocess is the point rather than an implementation detail. The
  // guard runs as `node scripts/privacy-guard.mjs <paths>` from lefthook, and
  // its exit code IS its verdict; importing the module in-process would test
  // different code than the hook executes, which for the one failure in M0
  // with no undo is not a trade worth making. Scoped to `no-restricted-imports`
  // alone, so node:fs stays barred here.
  {
    files: ['tests/integration/privacy-guard.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*'],
              message:
                'Import from src/corpus/fs.ts instead — the single choke point for filesystem access, which opens the corpus read-only.',
            },
          ],
        },
      ],
    },
  },

  // `evidence-run.test.ts` spawns the evidence script the way an operator does.
  //
  // Same shape as the privacy-guard exemption above, and named by exact path
  // for the same reason: a blanket `tests/**` would drop the restriction
  // everywhere, including in tests that could then spawn against the real
  // corpus.
  //
  // The subprocess is again the point rather than an incidental detail. The
  // script's EXIT CODE is its verdict — that is the entire defect it exists to
  // fix (`ateam-atn`: a procedure read stdout and ignored the code, reporting
  // a false PASS over two crashed scans). A test that imported the driver
  // in-process would verify something an operator never runs, which for a
  // check whose job is to make bad evidence inadmissible is not a trade worth
  // making. Note that the assertion LOGIC is imported and tested directly —
  // only the end-to-end refusals need the spawn.
  //
  // Scoped to `no-restricted-imports` alone, so node:fs stays barred here.
  {
    files: ['tests/integration/evidence-run.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*'],
              message:
                'Import from src/corpus/fs.ts instead — the single choke point for filesystem access, which opens the corpus read-only.',
            },
          ],
        },
      ],
    },
  },

  // `corpus verify` must share no code with the path it checks.
  //
  // Spec correction 14 (docs/specs/m0-corpus-seed-fingerprint.md:487): reading
  // the numbers through `openStore` "would share the entire query layer with
  // the thing being checked", so the harness would be reconciling production's
  // arithmetic against itself and calling the agreement evidence. Until now
  // that rule was held by two things, and neither is sufficient alone:
  // `VerifyDeps` makes no `Store` REPRESENTABLE (strong, but it constrains
  // only what the CLI injects, not what a check module imports for itself),
  // and an `openStore` spy in the CLI integration tests (which observes only
  // calls routed through the `store/db.ts` binding — a module reaching for
  // `better-sqlite3` directly is invisible to it).
  //
  // This closes the gap the same way the `node:fs` choke point above is
  // closed: at build time, in the one place a future edit cannot argue with.
  // `corpus/**` is restricted too, with `fs.ts` excepted — that module exports
  // only OS facts (directory entries, stat, bytes) and carries no inference,
  // while `walk.ts`, `schema.ts`, `text.ts`, and `tree.ts` are precisely the
  // production logic checks 1, 2, 3 and 7 exist to falsify.
  {
    files: ['src/app/verify*.ts'],
    rules: {
      // A per-file `no-restricted-imports` REPLACES the base rule rather than
      // adding to it, so every pattern the base config sets must be repeated
      // here or it is silently switched off for these files. That is not a
      // theoretical hazard: the `child_process` group below was missing from
      // this block and the one under it when the restriction was added, which
      // left `src/app/**` — the layer that will call the classifier — able to
      // spawn anything, while `pnpm lint` stayed green and the guard's own
      // test passed. Verified by probe: an `execFile` import lints clean in
      // `src/corpus/` (caught) but not in `src/app/` (missed). Anything added
      // to the base `patterns` list must be mirrored into EVERY block that
      // redeclares the rule — four of them now, not the two this sentence
      // originally counted. That obligation is hand-maintained and has been
      // paid for in comments three times; hoisting the shared groups into
      // one const would remove it instead (ateam-cim.56).
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*'],
              message:
                'Import from src/corpus/fs.ts instead — the single choke point for filesystem access, which opens the corpus read-only.',
            },
            {
              group: [
                'child_process',
                'child_process/*',
                'node:child_process',
                'node:child_process/*',
              ],
              message:
                'Import from src/llm/subprocess.ts instead — the single choke point for spawning subprocesses.',
            },
            {
              group: [
                '**/store/**',
                'better-sqlite3',
                '**/corpus/**',
                '!**/corpus/fs.ts',
                '**/app/stats.ts',
                '**/domain/tokens.ts',
              ],
              message:
                'corpus verify must share no code with the production path it checks (spec correction 14). Only corpus/fs.ts (OS facts, zero inference) and domain/ types are permitted.',
            },
          ],
        },
      ],
    },
  },

  // `src/fingerprint/**` is pure extractor logic: prompts in, claims out —
  // no store, no fs, no subprocess. The zone exists to make that a build-time
  // fact rather than a convention the next agent has to remember while under
  // deadline pressure to "just read the DB directly, it's faster".
  //
  // The charter also forbids reading a clock, and this rule CANNOT enforce
  // that — see the note at the end of this comment. Stated up front so the
  // list is never mistaken for the whole charter.
  //
  // Per-file `no-restricted-imports` REPLACES the base rule rather than
  // merging with it — same hazard `src/app/verify*.ts`'s block above already
  // paid for (see that comment: the `child_process` group went missing from
  // both blocks when the restriction was added, and `pnpm lint` stayed green
  // while `src/app/**` could spawn anything). So the `fs` and `child_process`
  // groups are repeated here verbatim rather than assumed inherited.
  // Anything added to the base `patterns` list must be mirrored into every
  // block that redeclares it, this one included.
  //
  // THE MESSAGES BELOW DELIBERATELY DIVERGE FROM EVERY OTHER ZONE, and that
  // divergence is the whole point. Elsewhere `corpus/fs.ts` and
  // `llm/subprocess.ts` are the SANCTIONED DOORS — the base rule bans
  // `node:fs` precisely to funnel callers through them. Here they are the I/O
  // being excluded, so a message reading "import from src/corpus/fs.ts
  // instead" would instruct the next agent to do the exact thing this zone
  // forbids, and lint would agree with it. Banning `node:fs` while leaving
  // `corpus/fs.ts` reachable is not a weaker guard, it is a guard that reads
  // as satisfied while filesystem access sits one import away — the same
  // escape the `verify*.ts` comment records, moved one level up the graph.
  // Caught by probing what the zone CLAIMS ("no fs, no subprocess") rather
  // than only what it lists; a probe of the four listed specifiers passed
  // while this file linted clean:
  //     import { readFileBytes } from '../corpus/fs.ts'
  //     import { runCommand } from '../llm/subprocess.ts'
  //
  // `**/llm/**` is banned on its own merits too, not merely as subprocess's
  // parent: an extractor that calls a classifier is non-deterministic, so it
  // could not be tested against hand-built literals even if it never spawned
  // anything. The LLM-backed extractors are a separate, later category.
  //
  // NOT banned, deliberately: `**/corpus/**` as a whole. `corpus/text.ts` and
  // `corpus/normalize.ts` are pure text logic an extractor may legitimately
  // reuse (`promptSha256`, the extractText join rule), and re-deriving them
  // would fork the human-prompt filter — the one thing `corpus/text.ts`'s own
  // doc comment says must live in one place. Only `corpus/fs.ts` is excluded,
  // by exact path. `src/domain/**` is unaffected either way: it imports
  // nothing outside itself, and `src/domain/corpus.ts` is a domain type
  // module that no `**/corpus/**` glob matches.
  //
  // NOT ENFORCED HERE, stated so the list is not mistaken for complete:
  // `Date.now()`, `new Date()` and `Math.random()` are globals, not imports,
  // so no import rule can see them. Determinism is instead pinned by test
  // (extract twice, canonical bytes equal) and by `asOf` being a parameter
  // threaded from `--as-of` at the `src/app/` seam. See ateam-cim.55.
  {
    files: ['src/fingerprint/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*', '**/corpus/fs.ts'],
              message:
                'src/fingerprint/** is pure: prompts in, claims out. Unlike every other zone, corpus/fs.ts is NOT the sanctioned door here — it IS the filesystem access this zone excludes. Take the bytes as an argument; the I/O seam lives in src/app/.',
            },
            {
              group: [
                'child_process',
                'child_process/*',
                'node:child_process',
                'node:child_process/*',
                '**/llm/**',
              ],
              message:
                'src/fingerprint/** is pure and deterministic, so it neither spawns processes nor calls a classifier. llm/subprocess.ts is NOT the sanctioned door here — it IS the subprocess access this zone excludes.',
            },
            {
              group: ['**/store/**', 'better-sqlite3', '**/cli/**'],
              message:
                'src/fingerprint/** modules are pure functions over Prompt values: prompts in, claims out, testable against hand-built literals with no store running. The store I/O seam lives in src/app/ — reach for a database here and the module can no longer be tested that way.',
            },
          ],
        },
      ],
    },
  },

  // `src/app/**` returns bytes; I/O belongs to `src/cli/**` (app/sample.ts's
  // doc comment). Barring the import mechanically, rather than trusting the
  // convention, is the same move as the two exemptions above: a future
  // `runSampleDraw` edit that "just writes the file here to save a step"
  // becomes a lint error instead of a silent layering violation that only a
  // code review would catch.
  {
    files: ['src/app/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'node:fs', 'node:fs/*'],
              message:
                'Import from src/corpus/fs.ts instead — the single choke point for filesystem access, which opens the corpus read-only.',
            },
            {
              group: [
                'child_process',
                'child_process/*',
                'node:child_process',
                'node:child_process/*',
              ],
              message:
                'Import from src/llm/subprocess.ts instead — the single choke point for spawning subprocesses.',
            },
            {
              group: ['**/cli/artifact.ts'],
              message:
                'src/app/** returns bytes; writing them is src/cli/**’s job. Return the serialized artifact and let the CLI call writeArtifactFile.',
            },
          ],
        },
      ],
    },
  },

  // Tests may assert on fixture data whose shape is known.
  //
  // Note that node:fs stays RESTRICTED in tests. Blanket-exempting them would
  // remove the guard exactly where the isolation defect lived — a test could
  // point a writable fs at the real corpus with no lint friction. Tests that
  // need the filesystem go through tests/helpers/.
  {
    files: ['tests/**/*.ts', '**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  // The test-side choke points, mirroring src/corpus/fs.ts.
  {
    files: ['tests/setup.ts', 'tests/helpers/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // Config and script files are plain JS, outside the type-aware program.
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },

  // Build and guard scripts run under Node and legitimately touch the
  // filesystem — they are the infrastructure that protects the corpus, not
  // readers of it. `no-undef` needs the globals declared because these files
  // sit outside the type-aware program that would otherwise supply them.
  {
    files: ['scripts/**/*.mjs', '*.config.js', 'eslint.config.js'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', Buffer: 'readonly' },
    },
    rules: { 'no-restricted-imports': 'off' },
  },
)
