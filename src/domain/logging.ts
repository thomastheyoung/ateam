/**
 * Structured logging.
 *
 * This exists because five agents building in parallel would otherwise produce
 * `console.log`, a custom logger, and silence in roughly equal measure. It is
 * deliberately small: an interface, a level, and one implementation.
 *
 * Two properties are non-negotiable and shape the design:
 *
 * 1. **Everything goes to stderr.** stdout is reserved for command output that
 *    a caller might pipe. A log line on stdout corrupts it.
 * 2. **Log records carry fields, not interpolated strings.** `corpus stats`
 *    ranks schema-rejection reasons and anomaly kinds, which means those have
 *    to be queryable values rather than text someone has to grep.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

/** Structured fields. Values stay primitive so records serialize cleanly. */
export type LogFields = Readonly<Record<string, string | number | boolean | null>>

export interface Logger {
  debug(message: string, fields?: LogFields): void
  info(message: string, fields?: LogFields): void
  warn(message: string, fields?: LogFields): void
  error(message: string, fields?: LogFields): void
  /** A logger with fields merged into every record — e.g. a file path. */
  child(fields: LogFields): Logger
}

function formatFields(fields: LogFields): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(fields)) {
    parts.push(`${key}=${typeof value === 'string' ? value : String(value)}`)
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

export interface LoggerOptions {
  readonly level: LogLevel
  /** Emit newline-delimited JSON instead of human-readable text. */
  readonly json: boolean
  readonly base?: LogFields
  /** Injectable so tests can capture output without touching stderr. */
  readonly write?: (line: string) => void
}

export function createLogger(options: LoggerOptions): Logger {
  const { level, json, base = {} } = options
  const write = options.write ?? ((line: string): void => void process.stderr.write(line))
  const threshold = LEVEL_ORDER[level]

  function emit(recordLevel: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_ORDER[recordLevel] < threshold) return

    const merged: LogFields = fields ? { ...base, ...fields } : base
    if (json) {
      write(`${JSON.stringify({ level: recordLevel, message, ...merged })}\n`)
    } else {
      write(`${recordLevel.padEnd(5)} ${message}${formatFields(merged)}\n`)
    }
  }

  return {
    debug: (message, fields) => {
      emit('debug', message, fields)
    },
    info: (message, fields) => {
      emit('info', message, fields)
    },
    warn: (message, fields) => {
      emit('warn', message, fields)
    },
    error: (message, fields) => {
      emit('error', message, fields)
    },
    child: (fields) => createLogger({ ...options, base: { ...base, ...fields } }),
  }
}

/**
 * For library code that has no logger injected. Silent rather than noisy: a
 * module that logs by default is a module that pollutes someone's piped
 * output the first time it is reused.
 */
/* eslint-disable @typescript-eslint/no-empty-function -- doing nothing is the entire contract */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
}
/* eslint-enable @typescript-eslint/no-empty-function */
