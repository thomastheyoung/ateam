/**
 * The pinned type vocabulary. Zero runtime dependencies, zero imports outside
 * this directory.
 *
 * This is the one legitimately shallow module in the codebase — it has no
 * implementation to hide, because it *is* the contract. It exists because five
 * agents build Phase 1 in parallel, and shapes that live in whichever module
 * "owns" them create import cycles (store needs corpus types, fingerprint
 * needs store types) and merge conflicts on the hottest files.
 *
 * FROZEN as of Phase 0.3. Changing anything here after fan-out requires
 * stopping the affected agents. See docs/adr/0004-domain-contracts.md.
 */

export * from './ids.ts'
export * from './tokens.ts'
export * from './corpus.ts'
export * from './errors.ts'
export * from './claims.ts'
export * from './labels.ts'
export * from './logging.ts'
export * from './canonical.ts'
