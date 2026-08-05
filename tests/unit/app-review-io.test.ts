import { describe, expect, it } from 'vitest'
import { ReviewAborted, translateAskError } from '../../src/app/review-io.ts'

/**
 * `translateAskError`'s only job is a narrow-translate-explicit-rethrow, and
 * the rethrow branch is the one that matters most: get it wrong and a real
 * I/O failure gets laundered into "the labeler pressed Ctrl-D" (see the
 * module doc comment in `src/app/review-io.ts`). Every test below either
 * proves the one narrow translation or proves everything else survives
 * untouched.
 */

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  // Node's AbortError carries `code: 'ABORT_ERR'`; there is no exported class
  // to `instanceof` against, so construct the shape by hand, same as the
  // production adapter would receive it from `readline`'s `question()`.
  ;(error as unknown as { code: string }).code = 'ABORT_ERR'
  return error
}

describe('ReviewAborted', () => {
  it('is a distinct Error subclass named ReviewAborted', () => {
    const error = new ReviewAborted()
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ReviewAborted')
  })
})

describe('translateAskError — the ABORT_ERR translation', () => {
  it('throws ReviewAborted when given an AbortError with code ABORT_ERR', () => {
    expect(() => translateAskError(abortError())).toThrow(ReviewAborted)
  })

  it('the thrown ReviewAborted is not the original AbortError object', () => {
    const original = abortError()
    try {
      translateAskError(original)
      throw new Error('translateAskError did not throw')
    } catch (caught) {
      expect(caught).toBeInstanceOf(ReviewAborted)
      expect(caught).not.toBe(original)
    }
  })
})

describe('translateAskError — the rethrow discipline (the branch that matters most)', () => {
  it('rethrows a plain Error with no code untouched', () => {
    const original = new Error('boom')
    expect(() => translateAskError(original)).toThrow(original)
  })

  it('rethrows a TypeError from a coding mistake untouched — never mistaken for EOF', () => {
    const original = new TypeError('cannot read properties of undefined')
    let caught: unknown
    try {
      translateAskError(original)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(original)
    expect(caught).not.toBeInstanceOf(ReviewAborted)
  })

  it('rethrows a Node I/O error (e.g. EIO) untouched — a broken pipe is not "Ctrl-D"', () => {
    const original = new Error('EIO: i/o error, read')
    ;(original as unknown as { code: string }).code = 'EIO'
    let caught: unknown
    try {
      translateAskError(original)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(original)
    expect(caught).not.toBeInstanceOf(ReviewAborted)
  })

  it('rethrows an Error whose name is AbortError but whose code is not ABORT_ERR', () => {
    const original = new Error('some other abort')
    original.name = 'AbortError'
    ;(original as unknown as { code: string }).code = 'ERR_SOMETHING_ELSE'
    let caught: unknown
    try {
      translateAskError(original)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(original)
    expect(caught).not.toBeInstanceOf(ReviewAborted)
  })

  it('rethrows non-Error, non-object thrown values untouched (unknown narrowing)', () => {
    expect(() => translateAskError('a string was thrown')).toThrow('a string was thrown')
    expect(() => translateAskError(undefined)).toThrow()
    expect(() => translateAskError(42)).toThrow()
  })

  it('rethrows an object with a numeric code field untouched (code must be a string to translate)', () => {
    const original = new Error('weird code')
    ;(original as unknown as { code: number }).code = 1
    let caught: unknown
    try {
      translateAskError(original)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(original)
  })
})
