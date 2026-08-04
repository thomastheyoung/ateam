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
        lines: 70,
        branches: 70,
        functions: 70,
      },
    },
  },
})
