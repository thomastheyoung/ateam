/**
 * `report first-run` — routes to the one `report` subcommand.
 *
 * Mirrors `runCorpus`'s dispatch shape (`src/cli/corpus.ts`): the subcommand
 * token is read before anything else runs, and an unknown or missing one
 * throws `UsageError` with nothing open yet. Flags are parsed BEFORE the
 * store opens (`parseFirstRunArgs`, `app/args.ts`) so a typo'd flag is exit 2
 * with nothing to close — same discipline `runCorpus` documents for `scan`
 * and `stats`.
 *
 * This file is wiring only: `RevisionStore.head()`, `query.prompts({})`, and
 * `process.stdout.write`/`writeArtifactFile` live here because
 * `src/app/first-run.ts`/`first-run-render.ts` are barred from `node:fs` and
 * from `cli/artifact.ts` (eslint zone, `src/app/**`'s doc comment) — every
 * DECISION (validation, the blind projection, ref matching, exit code) lives
 * in those two modules and is tested there without a database. `src/cli/**`
 * is excluded from coverage (`vitest.config.ts`), so nothing here may decide
 * anything `first-run.test.ts`/`first-run-render.test.ts` could not already
 * prove against a literal.
 *
 * THE ARTIFACT-REFUSAL RULING (`sample.ts:107-119`, `first-run-render.ts`'s
 * doc comment): `writeArtifactFile` is called ONLY on the `'rendered'`
 * outcome, in `finish` below — every refusal outcome writes to stderr instead
 * and returns before `--out` is ever touched, so no refusal can leave a file
 * on disk for the human to score by mistake.
 */
import { createHash } from 'node:crypto'
import { UsageError, firstRunUsage } from '../app/usage.ts'
import { parseCliFlags, parseFirstRunArgs, type FirstRunOptions } from '../app/args.ts'
import { openStore } from '../store/db.ts'
import { createLogger } from '../domain/logging.ts'
import { asRecordUuid } from '../domain/ids.ts'
import type { Prompt } from '../domain/corpus.ts'
import { RATES_VERSION } from '../domain/tokens.ts'
import {
  allRefsVerified,
  buildReportModel,
  validateClaims,
  verifyEvidenceRefs,
  type FirstRunOutcome,
} from '../app/first-run.ts'
import { renderFirstRun } from '../app/first-run-render.ts'
import { firstRunExitCode } from '../app/first-run-exit.ts'
import { writeArtifactFile } from './artifact.ts'

/**
 * `StoredRevision.payloadBytes` is already the exact bytes hashed at append
 * time (`store/cow.ts`'s `toStoredRevision`, verified on every read) — this
 * re-hashes those same verified bytes rather than re-serializing `.payload`,
 * so the sheet header's `payload sha256` is provably the hash of what is
 * actually stored, not of a fresh (and possibly drifted) `JSON.stringify`.
 */
function sha256OfPayload(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Builds `ReadonlyMap<uuid, Prompt>` from every prompt `prompts({})` returns.
 * RULING 6 forbids any narrowing filter here (no `human`, no
 * `finalPathOnly`) — see `verifyEvidenceRefs`'s doc comment (`app/first-run.ts`)
 * for the index-completeness argument this depends on: "uuid not found" must
 * mean unambiguously "not in the corpus", not "excluded by a filter this
 * command happened to apply".
 */
function buildPromptIndex(prompts: readonly Prompt[]): ReadonlyMap<string, Prompt> {
  const index = new Map<string, Prompt>()
  for (const p of prompts) {
    index.set(asRecordUuid(p.uuid), p)
  }
  return index
}

/**
 * Renders `outcome`, writes it to `--out` ONLY on `'rendered'`, and returns
 * the process exit code.
 *
 * `pass` is the one CLI-level branch on `options.blind` — kept here rather
 * than inside `renderFirstRun` because "which pass to show" is a rendering
 * PARAMETER already threaded through that function's signature, not a
 * decision the renderer makes for itself.
 *
 * S1: `renderFirstRun` guarantees its return value never ends in a newline
 * (see that function's own doc comment) — every write path here appends
 * EXACTLY one `\n`, unconditionally, so a text artifact on disk, a JSON
 * artifact on disk, and either format printed to a terminal all end the same
 * way. Before that guarantee existed, this function's own `${rendered}\n`
 * on stdout/stderr silently doubled up with `renderRenderedText`'s internal
 * trailing newline, and `writeArtifactFile` below added none at all —
 * four call sites, four different endings.
 */
function finish(outcome: FirstRunOutcome, options: FirstRunOptions): number {
  const format = options.json ? 'json' : 'text'
  const pass = options.blind ? 'blind' : 'open'
  const rendered = `${renderFirstRun(outcome, format, pass)}\n`

  if (outcome.kind !== 'rendered') {
    // ARTIFACT-REFUSAL RULING: never write --out on any refusal, regardless
    // of whether one was requested. The human is about to spend an afternoon
    // scoring this; an artifact that exists is an artifact that can be
    // scored by mistake.
    process.stderr.write(rendered)
    return firstRunExitCode(outcome)
  }

  if (options.out !== undefined) {
    writeArtifactFile(options.out, rendered)
  } else {
    process.stdout.write(rendered)
  }
  return firstRunExitCode(outcome)
}

// Not `async`: nothing here awaits — better-sqlite3 is synchronous end to
// end. `runReport(rest)` is called with `await` regardless (`cli/index.ts`),
// and a plain function returning `Promise<number>` awaits the same as one
// declared `async`, matching `runFingerprint`'s stub comment on the same
// point.
export function runReport(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv
  if (subcommand !== 'first-run') {
    throw new UsageError(`usage: ateam report <first-run> ...\n\n${firstRunUsage()}`)
  }

  const { rest: cleanArgv, dbPath, logLevel } = parseCliFlags(rest)
  const options = parseFirstRunArgs(cleanArgv) // throws UsageError before any store opens
  const logger = createLogger({ level: logLevel, json: false })

  const store = openStore({ path: dbPath, logger })
  try {
    const head = store.revisions.head()
    if (head === null) {
      // RULING 7: head() === null -> refusal, exit 1, pointing at the
      // command that would fix it. The pointer lives in
      // `renderFirstRun`'s 'no-revision' text branch, not duplicated here.
      return Promise.resolve(finish({ kind: 'no-revision' }, options))
    }

    const validated = validateClaims(head.payload.categories)
    if (!validated.ok) {
      // RULING 4/5: our own store contains a claim violating an invariant we
      // control (zone 2 — `FatalError('our-schema-violation')`'s category).
      // Refusal is a VALUE here, not a thrown FatalError, so the full
      // per-claim problem list reaches the renderer and the human sees every
      // offender in one run rather than one FatalError message at a time.
      return Promise.resolve(
        finish({ kind: 'invalid-claims', problems: validated.problems }, options),
      )
    }

    const headerBase = {
      revisionId: Number(head.id),
      asOf: head.asOf,
      extractorVersion: head.extractorVersion,
      payloadSha256: sha256OfPayload(head.payloadBytes),
      ratesVersion: RATES_VERSION,
    }
    // RULING 1: decoys is always [] at H2 — the seam `buildReportModel`
    // exposes for H3 is exercised with zero decoys here, not special-cased
    // away. The merge this produces is identity over the real claims.
    const model = buildReportModel(validated.categories, [], headerBase)

    if (!options.verifyRefs) {
      return Promise.resolve(finish({ kind: 'rendered', model, refChecks: undefined }, options))
    }

    // RULING 6: run-level invalidity is checked FIRST and unconditionally,
    // before any per-ref result is interpreted — otherwise a partial or
    // empty store makes every ref report "dangling" for one global cause.
    const stats = store.query.corpusStats()
    if (stats.unfinishedScanRuns > 0) {
      return Promise.resolve(
        finish(
          {
            kind: 'run-invalid',
            invalidity: {
              reason: 'partial-store',
              detail:
                `${String(stats.unfinishedScanRuns)} scan run(s) started and never finished, ` +
                `so this store's prompt index is truncated (${String(stats.filesParsed)} of ` +
                `${String(stats.filesSeen)} files parsed). Every ref would report "dangling" ` +
                'for this one cause, not for a real extractor defect.',
            },
          },
          options,
        ),
      )
    }
    if (stats.totalUserRecords === 0) {
      return Promise.resolve(
        finish(
          {
            kind: 'run-invalid',
            invalidity: {
              reason: 'empty-corpus',
              detail: 'this store has zero user records — no prompt index to verify refs against.',
            },
          },
          options,
        ),
      )
    }

    // RULING 6: no filter — `prompts({})` draws every prompt in the store,
    // human or not, final-path or not, so "uuid not found" means
    // unambiguously "not in the corpus" rather than "excluded by a filter
    // this command applied on the way to answering the question".
    const index = buildPromptIndex(store.query.prompts({}))
    // Verify every DISTINCT claim once — blind/open share the same claim
    // objects for a real (non-decoy) claim, and de-duplicating here means
    // `--verify-refs --blind` and `--verify-refs` (open) verify identically
    // rather than one silently checking half the evidence.
    const seen = new Set<string>()
    const claimsForRefCheck = [...model.blind, ...model.open]
      .map((pc) => pc.claim)
      .filter((c) => {
        if (seen.has(c.id)) return false
        seen.add(c.id)
        return true
      })
    const refChecks = verifyEvidenceRefs(claimsForRefCheck, index)

    if (!allRefsVerified(refChecks)) {
      return Promise.resolve(finish({ kind: 'refs-failed', model, checks: refChecks }, options))
    }

    return Promise.resolve(finish({ kind: 'rendered', model, refChecks }, options))
  } finally {
    store.close()
  }
}
