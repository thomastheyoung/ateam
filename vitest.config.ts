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
      // exactly what CI does. The two raised globs are the layers whose bugs
      // are silent: a wrong filter or tree walk produces plausible numbers
      // that poison every downstream claim, and a CoW bug loses history with
      // no error. Everything else is a floor for review attention.
      thresholds: {
        'src/corpus/**': { lines: 90, branches: 90, functions: 90 },
        'src/store/cow.ts': { lines: 90, branches: 90, functions: 90 },
        lines: 70,
        branches: 70,
        functions: 70,
      },
    },
  },
})
