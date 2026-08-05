import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

/**
 * Proves the `child_process` lint restriction actually fires, the same
 * discipline `tests/integration/privacy-guard.test.ts` applies to the
 * privacy guard: a rule that is only asserted to exist in a code review can
 * silently rot (a typo'd selector, a rule accidentally turned off, a glob
 * that stops matching after a file move) while `eslint.config.js` keeps
 * looking correct to a human skimming it.
 *
 * Grepping `eslint.config.js` for the string `child_process` would pass even
 * if the rule were misconfigured into a no-op — it proves the text exists,
 * not that ESLint enforces it. So this drives the real ESLint Node API
 * (`new ESLint().lintText`) against synthetic source, which is the same
 * mechanism `pnpm lint` itself uses.
 *
 * `lintText` requires `filePath` to name a file INCLUDED in the type-aware
 * program (`tsconfig.eslint.json` globs `src/**\/*.ts`) for parsing to
 * succeed — a wholly synthetic path like `src/llm/fake.ts` fails with a
 * "TSConfig does not include this file" parse error before the restricted-
 * import rule ever runs. So the non-exempt case targets `src/llm/types.ts`,
 * an existing file this agent's scope forbids modifying — `lintText` never
 * touches the file on disk, it only borrows the path to place the synthetic
 * source in the already-configured program.
 */

const RESTRICTED_IMPORT =
  "import { execFile } from 'node:child_process'\nexport const x = execFile\n"

function makeLinter(): ESLint {
  return new ESLint()
}

/**
 * One path per directory that carries its OWN `no-restricted-imports` block.
 *
 * A per-file `no-restricted-imports` REPLACES the base rule rather than
 * merging with it, so a directory with its own block silently drops every
 * pattern that block does not repeat. That is not hypothetical: when this
 * restriction first landed, `src/app/**` and `src/app/verify*.ts` both had
 * their own blocks listing only `fs` and `cli/artifact.ts`, so `child_process`
 * was unguarded across the entire use-case layer — the layer that calls the
 * classifier — while `pnpm lint` stayed green AND this test passed, because it
 * only ever probed `src/llm/`, a directory with no override.
 *
 * So the probe is per-directory by construction. A new `files:` block in
 * `eslint.config.js` that forgets the pattern must turn this red.
 */
const NON_EXEMPT_PATHS = [
  'src/llm/types.ts', // no per-directory override
  'src/app/sample.ts', // has its own block (cli/artifact.ts bar)
  'src/app/verify.ts', // has its own block (correction 14 bars)
  'src/corpus/text.ts',
  'src/store/db.ts',
  'src/cli/label.ts',
] as const

describe('child_process lint restriction', () => {
  it.each(NON_EXEMPT_PATHS)('reports an error for %s', async (filePath) => {
    const eslint = makeLinter()
    const results = await eslint.lintText(RESTRICTED_IMPORT, { filePath })

    const messages = results[0]?.messages ?? []
    const restricted = messages.filter((m) => m.ruleId === 'no-restricted-imports')
    expect(restricted.length).toBeGreaterThan(0)
    expect(restricted[0]?.message).toContain('src/llm/subprocess.ts')
  })

  it('reports an error for the bare (no node: prefix) specifier too', async () => {
    // `paths` would have caught only `node:child_process` and left the
    // prefix-less form open — the same gap the existing `node:fs` block's
    // comment calls out. This proves `patterns` actually closes it here too.
    const eslint = makeLinter()
    const code = "import { execFile } from 'child_process'\nexport const x = execFile\n"
    const results = await eslint.lintText(code, { filePath: 'src/llm/types.ts' })

    const messages = results[0]?.messages ?? []
    const restricted = messages.filter((m) => m.ruleId === 'no-restricted-imports')
    expect(restricted.length).toBeGreaterThan(0)
  })

  it('reports an error for the dynamic import form', async () => {
    // `no-restricted-imports` does not see `import()`, so the static-form
    // test above cannot stand in for this one.
    const eslint = makeLinter()
    const code = "export async function f() { return import('node:child_process') }\n"
    const results = await eslint.lintText(code, { filePath: 'src/llm/types.ts' })

    const messages = results[0]?.messages ?? []
    const restricted = messages.filter((m) => m.ruleId === 'no-restricted-syntax')
    expect(restricted.length).toBeGreaterThan(0)
    expect(restricted[0]?.message).toContain('src/llm/subprocess.ts')
  })

  it('reports none for src/llm/subprocess.ts, the one exempt file', async () => {
    const eslint = makeLinter()
    const results = await eslint.lintText(RESTRICTED_IMPORT, { filePath: 'src/llm/subprocess.ts' })

    const messages = results[0]?.messages ?? []
    const restricted = messages.filter(
      (m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax',
    )
    expect(restricted).toEqual([])
  })
})
