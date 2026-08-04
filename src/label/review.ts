import type { Label, LabelSetId, LabelValues, SampleItem } from '../domain/index.ts'
import type { LabelApi } from '../store/types.ts'

/**
 * `label review` — the terminal labeling UI.
 *
 * Three properties the spec pins, in order of how expensive it is to get them
 * wrong:
 *
 *  1. BLIND. This module never reads or displays a machine label. The idea
 *     doc's open question — "pre-label to speed up the human pass, or label
 *     blind and compare after?" — resolves here as "label blind, then
 *     compare; accept the cost." A pre-label makes labeling faster but
 *     anchors the labeler on the machine's answer, which corrupts the ground
 *     truth every M1 score is measured against. There is no parameter that
 *     lets a caller opt back into showing one: `ReviewDeps` has no field a
 *     machine label could flow through.
 *  2. RESUMABLE. Already-labeled items (by the `human` labeler, read via
 *     `labels.labels(labelSetId, 'human')`) are skipped, and presentation
 *     order is `SampleItem.position` ascending — the order the sample froze.
 *  3. SANITIZED ON DISPLAY. Corpus text is untrusted: a prompt containing ANSI
 *     escapes or other control characters can repaint the terminal, hide
 *     text, or move the cursor to make the labeler see something other than
 *     what is stored. Stripping happens ONLY in the string handed to
 *     `output.write` — the stored `text` and its `promptSha256` are never
 *     touched, so the hash a labeler is asked to trust still matches what
 *     `label report` checks later.
 *
 * TESTABILITY: `runReview` takes every effectful dependency as a parameter.
 * No `process.stdin`, `process.stdout`, or `process.argv` appears here, and
 * no CLI command is wired — `src/cli/index.ts` is Phase 3.1's file. A test
 * drives this with an in-memory `LabelApi` fake and a scripted `input`/
 * `output` pair, with no real terminal involved.
 */

/**
 * One labeler turn: prompt for an answer, receive the raw string typed.
 *
 * A single `ask(promptText): Promise<string>` rather than separate methods
 * per field, because the review loop is the same shape for every field in
 * `LabelValues` — reimplementing it five times would be five places to get
 * the resumability and blindness rules subtly wrong.
 */
export interface ReviewInput {
  ask(promptText: string): Promise<string>
}

export interface ReviewOutput {
  write(text: string): void
}

export interface ReviewDeps {
  readonly labels: LabelApi
  readonly input: ReviewInput
  readonly output: ReviewOutput
  /** Wall-clock source for `labeledAt`. Defaults to `() => new Date().toISOString()`. */
  readonly now?: () => string
}

export interface ReviewOptions {
  readonly labelSetId: LabelSetId
  /** Fixed identity for hand labels — `Labeler` is `'human'` in the domain type. */
  readonly labeler?: 'human'
}

export interface ReviewSummary {
  readonly total: number
  readonly alreadyLabeled: number
  readonly labeledThisSession: number
  readonly quit: boolean
}

/**
 * Strips ANSI escape sequences and other control characters before display.
 *
 * Scope, deliberately narrow:
 *  - CSI sequences (`ESC [ ... <final byte>`), which cover cursor movement,
 *    screen clearing, and SGR color/style codes — the mechanism behind a
 *    prompt hiding or rewriting what appears on screen.
 *  - OSC sequences (`ESC ] ... BEL` or `ESC ] ... ESC \\`), which cover
 *    terminal title changes and, on some terminals, clipboard writes.
 *  - Bare C0 control characters other than `\n` and `\t`, which are kept
 *    because a labeler needs to read multi-line, tab-indented prompt text.
 *
 * This is display sanitization only. It runs on a COPY of the text used
 * purely for the `output.write` call; `item.text` and `item.promptSha256`
 * pass through untouched everywhere else, because mutating stored text would
 * break the very checksum this module exists to protect.
 */
export function stripForDisplay(text: string): string {
  // eslint-disable-next-line no-control-regex -- the control characters ARE the pattern being matched
  const CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
  // eslint-disable-next-line no-control-regex -- same: OSC sequences are control-character delimited
  const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g
  const withoutEscapes = text.replace(OSC, '').replace(CSI, '')

  let result = ''
  for (const ch of withoutEscapes) {
    const code = ch.codePointAt(0) ?? 0
    const isControl = code < 0x20 || code === 0x7f
    const isAllowed = ch === '\n' || ch === '\t'
    result += isControl && !isAllowed ? '' : ch
  }
  return result
}

const FIELD_PROMPTS = {
  isFeedback: 'Is this feedback? (y/n): ',
  tier: 'Tier — executable/judged/one-off (blank if not feedback): ',
  crossProject: 'Cross-project? (y/n, blank if not feedback): ',
  dimension: 'Dimension — process/output (blank if not feedback): ',
  polarity: 'Polarity — standing/negative/praise (blank if not feedback): ',
  notes: 'Notes (optional, enter to skip): ',
} as const

function parseBool(raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  return normalized === 'y' || normalized === 'yes' || normalized === 'true'
}

function parseTier(raw: string): LabelValues['tier'] {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'executable' || normalized === 'judged' || normalized === 'one-off') {
    return normalized
  }
  return null
}

function parseDimension(raw: string): LabelValues['dimension'] {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'process' || normalized === 'output') return normalized
  return null
}

function parsePolarity(raw: string): LabelValues['polarity'] {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'standing' || normalized === 'negative' || normalized === 'praise') {
    return normalized
  }
  return null
}

/** A typed `:q` or `:quit` at the first prompt of an item ends the session early. */
function isQuit(raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  return normalized === ':q' || normalized === ':quit'
}

async function collectLabelValues(input: ReviewInput, isFeedbackRaw: string): Promise<LabelValues> {
  const isFeedback = parseBool(isFeedbackRaw)
  if (!isFeedback) {
    return { isFeedback: false, tier: null, crossProject: null, dimension: null, polarity: null }
  }

  const tier = parseTier(await input.ask(FIELD_PROMPTS.tier))
  const crossProject = parseBool(await input.ask(FIELD_PROMPTS.crossProject))
  const dimension = parseDimension(await input.ask(FIELD_PROMPTS.dimension))
  const polarity = parsePolarity(await input.ask(FIELD_PROMPTS.polarity))

  return { isFeedback: true, tier, crossProject, dimension, polarity }
}

/**
 * Runs one labeling session over a sample, presenting unlabeled items in
 * position order and writing each answer immediately — so a session killed
 * partway through has already persisted everything answered so far.
 */
export async function runReview(deps: ReviewDeps, options: ReviewOptions): Promise<ReviewSummary> {
  const { labels, input, output } = deps
  const now = deps.now ?? ((): string => new Date().toISOString())
  const labeler = options.labeler ?? 'human'

  const items: readonly SampleItem[] = [...labels.sampleItems(options.labelSetId)].sort(
    (a, b) => a.position - b.position,
  )
  const alreadyDone = new Set(
    labels.labels(options.labelSetId, labeler).map((label) => label.promptUuid),
  )

  let labeledThisSession = 0
  let quit = false

  for (const item of items) {
    if (alreadyDone.has(item.promptUuid)) continue

    output.write(`\n--- item ${String(item.position + 1)} of ${String(items.length)} ---\n`)
    output.write(`${stripForDisplay(item.text)}\n\n`)

    const isFeedbackRaw = await input.ask(FIELD_PROMPTS.isFeedback)
    if (isQuit(isFeedbackRaw)) {
      quit = true
      break
    }

    const values = await collectLabelValues(input, isFeedbackRaw)
    const notes = (await input.ask(FIELD_PROMPTS.notes)).trim()

    const label: Label = {
      promptUuid: item.promptUuid,
      labeler,
      labeledAt: now(),
      promptSha256: item.promptSha256,
      ...values,
      ...(notes.length > 0 ? { notes } : {}),
    }

    labels.upsertLabel(options.labelSetId, label)
    labeledThisSession += 1
  }

  return {
    total: items.length,
    alreadyLabeled: alreadyDone.size,
    labeledThisSession,
    quit,
  }
}
