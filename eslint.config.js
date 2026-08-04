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

      // `no-restricted-imports` does not see dynamic import, so the static
      // form alone leaves `await import('node:fs')` open.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression > Literal[value=/^(node:)?fs(\\/|$)/]',
          message: 'Dynamic import of fs is restricted. Import from src/corpus/fs.ts instead.',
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
