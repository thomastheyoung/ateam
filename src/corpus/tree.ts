import type { RecordUuid } from '../domain/ids.ts'
import type { ScanAnomaly } from '../domain/corpus.ts'
import { invariant } from '../domain/errors.ts'

/**
 * Pure tree reconstruction over one file's uuid-bearing records.
 *
 * Zone 1 (`domain/errors.ts`): corpus data is untrusted, so this module
 * throws nothing for data problems — a duplicate uuid, an orphan, a cycle, a
 * missing leaf are all `ScanAnomaly` values, never exceptions. No `node:fs`,
 * no Zod, no knowledge of record shapes beyond the four fields below:
 * `filePath` is an opaque string used only to populate `ScanAnomaly.file`.
 *
 * Production always walks root -> leaf. `onFinalPath` is needed for EVERY
 * record (the store persists it per-row), and cycle/orphan classification
 * needs GLOBAL reachability from the roots — a leaf-to-root-only walk marks
 * the path correctly but is blind to every cycle and abandoned subtree,
 * which would make `BranchStats` plausible and wrong. See
 * tests/unit/corpus-tree.test.ts for the independent leaf->root differential
 * test that keeps this walk honest.
 */

export interface TreeNode {
  readonly uuid: RecordUuid
  readonly parentUuid: RecordUuid | null
  readonly timestamp: string | null
  readonly line: number
}

export interface TreeResult {
  readonly onFinalPath: ReadonlySet<RecordUuid>
  readonly resolvedLeaf: RecordUuid | null
  readonly anomalies: readonly ScanAnomaly[]
  /**
   * File positions of records this module DROPPED as duplicate uuids, so the
   * caller drops exactly the same ones.
   *
   * Stated as a field rather than left to be re-derived, because the caller
   * has no safe way to guess. `normalize.ts` builds the arrays that reach
   * `loadSession`, where `records.uuid` is a PRIMARY KEY — so a record this
   * module excluded from the tree but the caller still inserts becomes a raw
   * better-sqlite3 UNIQUE throw, naming neither file nor record, at file N of
   * ~2,580. That is the failure dedup exists to prevent, reintroduced at the
   * seam.
   *
   * Re-deriving it from the `duplicate-uuid` anomalies' line numbers would
   * work and is exactly the kind of join a second implementation gets subtly
   * wrong. Empty for the overwhelming majority of files: the current corpus
   * contains no duplicate uuid in any of its 2,580 files.
   */
  readonly droppedLines: readonly number[]
}

/**
 * Reconstructs the conversation tree for one file and resolves its final
 * leaf.
 *
 * `nodes` must be uuid-bearing records in FILE ORDER — the order anomalies
 * are emitted in, and the order duplicate-uuid dedup and missing-leaf
 * fallback both depend on. `leafHint` is the `leafUuid` of the LAST
 * `last-prompt` record by file position (a session-level annotation, read by
 * the caller before this module ever sees the file — see ADR-0003).
 */
export function reconstructTree(
  nodes: readonly TreeNode[],
  leafHint: RecordUuid | null,
  filePath: string,
): TreeResult {
  const anomalies: ScanAnomaly[] = []

  const { kept, byUuid, droppedLines } = dedupe(nodes, filePath, anomalies)

  // Children index over the deduped set only — a dropped duplicate must not
  // contribute a phantom child edge under its own (unused) copy of the uuid.
  const childrenOf = new Map<RecordUuid, TreeNode[]>()
  for (const node of kept) {
    if (node.parentUuid === null) continue
    const siblings = childrenOf.get(node.parentUuid)
    if (siblings) siblings.push(node)
    else childrenOf.set(node.parentUuid, [node])
  }

  // Roots = declared roots (parentUuid null) PLUS orphans (parentUuid points
  // outside this file's uuid set). Promoting an orphan to root rather than
  // severing it is the point: records.parent_uuid has no FK, so a dangling
  // pointer reaches the store today, and the orphan's subtree is real
  // conversation — dropping it loses prompts that were actually typed.
  const roots: TreeNode[] = []
  for (const node of kept) {
    if (node.parentUuid === null) {
      roots.push(node)
      continue
    }
    if (!byUuid.has(node.parentUuid)) {
      roots.push(node)
      anomalies.push({
        kind: 'orphan-record',
        file: filePath,
        line: node.line,
        field: 'parentUuid',
        detail: `record ${node.uuid} has parentUuid ${node.parentUuid}, which is absent from this file`,
      })
    }
  }
  // NOTE: multiple roots emit NO anomaly, deliberately, and AnomalyKind must
  // NOT grow a `multiple-roots` member. Multiple roots are structurally
  // normal — the two multi-root files in the corpus are its two largest,
  // compacted or resumed sessions, and a compacted session legitimately
  // starts a second root with no parent at all. Do not add this kind; it has
  // already been considered and rejected. See ADR-0003 addendum.

  const reachable = reachableFromRoots(roots, childrenOf)

  // Everything unreachable is on or downstream of a cycle: every node has
  // exactly ONE parent pointer, and the BFS above never enters a cycle by
  // construction (it walks children from roots, and a cycle has no root
  // pointing in). So the complement of reachability is exactly "on or
  // downstream of a cycle" with no separate cycle-detection walk needed.
  const unreachable = kept.filter((node) => !reachable.has(node.uuid))
  const { cycleMembers, cycleAnomalies } = classifyCycles(unreachable, byUuid, filePath)
  anomalies.push(...cycleAnomalies)

  const { resolvedLeaf, missingLeaf } = resolveLeaf(kept, byUuid, reachable, cycleMembers, leafHint)
  if (missingLeaf) {
    anomalies.push({
      kind: 'missing-leaf',
      file: filePath,
      line: null,
      field: null,
      detail:
        leafHint === null
          ? 'no last-prompt record in this file'
          : `leafUuid ${leafHint} did not resolve to a reachable, non-cyclic record in this file`,
    })
  }

  const onFinalPath =
    resolvedLeaf === null ? new Set<RecordUuid>() : walkToRoot(resolvedLeaf, byUuid)

  // Anomalies are produced in three phases — duplicates, then orphans, then
  // cycles — each file-ordered internally, so the concatenation is NOT
  // file-ordered globally. A file with a cycle at line 2 and a duplicate at
  // line 6 emits the duplicate first.
  //
  // Sorted here rather than left to the caller because `normalize.ts` merges
  // these with its own per-line anomalies (`corrupt-line`, `schema-mismatch`),
  // and two out-of-order streams concatenated are harder to fix than one.
  // A stable sort keeps phase order as the tie-break for anomalies sharing a
  // line, which is the only case where the file gives no answer.
  //
  // `missing-leaf` carries `line: null` — it is a property of the session, not
  // of any record — so it sorts last rather than being treated as line 0.
  const ordered = [...anomalies].sort((a, b) => {
    if (a.line === null) return b.line === null ? 0 : 1
    if (b.line === null) return -1
    return a.line - b.line
  })

  return { onFinalPath, resolvedLeaf, anomalies: ordered, droppedLines }
}

/**
 * First pass: keep the first occurrence of each uuid, in file order, and
 * emit `duplicate-uuid` for every occurrence after it.
 *
 * `records.uuid` is a SQLite PRIMARY KEY, so any duplicate reaching the store
 * is a raw UNIQUE-constraint throw rather than a `FatalError` this module
 * chooses — dedup here is what keeps that from ever happening. The FIRST
 * sighting is the one kept, so it is not "the offender": a uuid appearing
 * three times yields two anomalies, not three.
 */
function dedupe(
  nodes: readonly TreeNode[],
  filePath: string,
  anomalies: ScanAnomaly[],
): {
  kept: readonly TreeNode[]
  byUuid: ReadonlyMap<RecordUuid, TreeNode>
  droppedLines: readonly number[]
} {
  const byUuid = new Map<RecordUuid, TreeNode>()
  const kept: TreeNode[] = []
  const droppedLines: number[] = []

  for (const node of nodes) {
    const existing = byUuid.get(node.uuid)
    if (existing !== undefined) {
      anomalies.push({
        kind: 'duplicate-uuid',
        file: filePath,
        line: node.line,
        field: 'uuid',
        detail: `uuid ${node.uuid} first seen at line ${String(existing.line)}, duplicated at line ${String(node.line)}`,
      })
      droppedLines.push(node.line)
      continue
    }
    byUuid.set(node.uuid, node)
    kept.push(node)
  }

  return { kept, byUuid, droppedLines }
}

/**
 * BFS from every root, following the children index, guarding on ENQUEUE
 * rather than dequeue.
 *
 * This is deliberately NOT an in-walk `seen`-on-dequeue set: guarding on
 * enqueue means a node can be added to the queue at most once, so the walk
 * from roots provably terminates without a cycle ever being reachable in the
 * first place — termination needs no runtime test to prove, it falls out of
 * roots-plus-children-index-plus-guarded-enqueue.
 *
 * No enqueue-guard on `roots` itself: `roots` is built upstream from `kept`,
 * whose uuids are unique post-dedup, so no uuid reaches this function twice.
 *
 * The inner `reachable.has(child.uuid)` guard IS load-bearing, even though
 * "every node has exactly one parentUuid" means a well-formed `childrenOf`
 * can never list the same child twice: it is the only thing standing between
 * a `childrenOf` invariant violation (a bug in the map built just above this
 * call, not a corpus surprise — Zone 2) and an infinite BFS. Kept as a real
 * guard rather than an `invariant()`, specifically because failing loudly
 * here would turn "this function's caller has a bug" into "the whole scan
 * hangs", which is a worse failure mode than silently not re-visiting a node
 * that could not legitimately need a second visit.
 */
function reachableFromRoots(
  roots: readonly TreeNode[],
  childrenOf: ReadonlyMap<RecordUuid, TreeNode[]>,
): ReadonlySet<RecordUuid> {
  const reachable = new Set<RecordUuid>()
  const queue: TreeNode[] = [...roots]
  for (const root of roots) reachable.add(root.uuid)

  for (const current of queue) {
    const children = childrenOf.get(current.uuid)
    if (children === undefined) continue
    for (const child of children) {
      if (reachable.has(child.uuid)) continue
      reachable.add(child.uuid)
      queue.push(child)
    }
  }

  return reachable
}

/**
 * Groups unreachable nodes into distinct cycles and emits one `cycle`
 * anomaly per cycle, keyed on the lowest-sorting member uuid.
 *
 * Definition of "one cycle" used here: two unreachable nodes belong to the
 * same cycle iff their parent chains (which, being unreachable, never reach
 * a root and therefore must eventually repeat a node — pigeonhole over a
 * finite set) first repeat at the SAME node. That repeated node is the
 * cycle's entry point, and it identifies the cycle uniquely regardless of
 * which unreachable node the walk started from. Nodes whose chain leads INTO
 * a cycle but are not themselves part of the repeating loop (an abandoned
 * subtree hanging off a cyclic ancestor) are attributed to that same cycle
 * for grouping purposes but are not counted as cycle MEMBERS for leaf
 * eligibility — only nodes on the actual loop are.
 *
 * Implementation: walk each unreachable node's parent chain, memoizing the
 * group id assigned to every node visited. The walk for one node stops as
 * soon as it reaches a node already assigned a group (join an existing
 * group) or revisits a node from its OWN current walk (found a fresh loop:
 * every node between the first and second sighting is a true cycle member,
 * assigned a new group). Every step stays within `unreachable`, whose size
 * is bounded, so a per-node walk plus memoization is linear overall — no
 * node is walked past once it already has a group.
 */
function classifyCycles(
  unreachable: readonly TreeNode[],
  byUuid: ReadonlyMap<RecordUuid, TreeNode>,
  filePath: string,
): { cycleMembers: ReadonlySet<RecordUuid>; cycleAnomalies: ScanAnomaly[] } {
  const unreachableSet = new Set(unreachable.map((node) => node.uuid))
  const groupOf = new Map<RecordUuid, number>()
  // Per group id: the uuids that are true loop members (not just downstream).
  const loopMembersByGroup = new Map<number, Set<RecordUuid>>()
  let nextGroupId = 0

  for (const start of unreachable) {
    if (groupOf.has(start.uuid)) continue

    // Walk the parent chain from `start`, staying within `unreachable`.
    // `path` holds this walk's own nodes in order, so a revisit within it
    // (not merely within `groupOf` globally) identifies a NEW loop's extent.
    //
    // The walk never falls off the end of the chain: every node in
    // `unreachable` is, by definition, unreachable from every root, and a
    // chain that hit a null `parentUuid` or stepped onto a REACHABLE node
    // would make `start` reachable too — contradiction. So the loop below
    // exits only by finding a revisit (a fresh cycle) or stepping onto a node
    // some earlier `start` already grouped (joining that group); an
    // `invariant()` documents that a step landing anywhere else is this
    // module's own bug, not a corpus surprise, and stays in Zone 2 rather
    // than being modelled as another silently-skipped branch.
    const path: TreeNode[] = []
    const indexInPath = new Map<RecordUuid, number>()
    let current = start

    for (;;) {
      const existingGroup = groupOf.get(current.uuid)
      if (existingGroup !== undefined) {
        // Joined a group an earlier `start` already fully classified.
        for (const node of path) groupOf.set(node.uuid, existingGroup)
        break
      }

      const seenAt = indexInPath.get(current.uuid)
      if (seenAt !== undefined) {
        // Closed a fresh loop: path[seenAt..] are the true cycle members.
        const groupId = nextGroupId
        nextGroupId += 1
        loopMembersByGroup.set(groupId, new Set(path.slice(seenAt).map((n) => n.uuid)))
        for (const node of path) groupOf.set(node.uuid, groupId)
        break
      }

      indexInPath.set(current.uuid, path.length)
      path.push(current)

      invariant(
        current.parentUuid !== null,
        `classifyCycles: unreachable node ${current.uuid} has a null parentUuid, which would make it a root and therefore reachable`,
      )
      const parent = byUuid.get(current.parentUuid)
      invariant(
        parent !== undefined && unreachableSet.has(parent.uuid),
        `classifyCycles: unreachable node ${current.uuid}'s parent chain left the unreachable set without closing a loop`,
      )
      current = parent
    }
  }

  const cycleMembers = new Set<RecordUuid>()
  for (const members of loopMembersByGroup.values()) {
    for (const uuid of members) cycleMembers.add(uuid)
  }

  // One anomaly per group, keyed on the lowest-sorting member uuid so the
  // choice is data-determined rather than iteration-order-determined — see
  // domain/corpus.ts's AnomalyKind doc and the ADR-0003 addendum. Anomalies
  // are emitted in FILE ORDER of the anomaly's own key node, so sort groups
  // by the line number of their key member.
  const groupsByKey: { key: RecordUuid; rest: RecordUuid[]; keyNode: TreeNode }[] = []
  for (const members of loopMembersByGroup.values()) {
    const sorted = [...members].sort()
    const [key, ...rest] = sorted
    // A group is only ever created from `path.slice(seenAt)` where
    // `seenAt < path.length` (see the loop above), so `members`, and
    // therefore `sorted`, is never empty — `key` always exists.
    invariant(key !== undefined, 'classifyCycles: a cycle group was created with no members')
    // `key` is a member uuid, and every member came from `unreachable`
    // (itself drawn from `kept`), so it is always present in `byUuid`.
    const keyNode = byUuid.get(key)
    invariant(keyNode !== undefined, `classifyCycles: cycle key ${key} missing from byUuid`)
    groupsByKey.push({ key, rest, keyNode })
  }
  groupsByKey.sort((a, b) => a.keyNode.line - b.keyNode.line)

  const cycleAnomalies: ScanAnomaly[] = groupsByKey.map((group) => ({
    kind: 'cycle',
    file: filePath,
    line: group.keyNode.line,
    field: 'parentUuid',
    detail:
      group.rest.length > 0
        ? `cycle among records: ${group.key}, ${group.rest.join(', ')}`
        : `cycle among records: ${group.key}`,
  }))

  return { cycleMembers, cycleAnomalies }
}

/**
 * Resolves the session's final leaf.
 *
 * `leafHint` (the last `last-prompt`'s `leafUuid` by file position) is
 * authoritative when it names a record that is both present and reachable
 * and not itself a cycle member. The cycle check is belt-and-braces rather
 * than load-bearing — `reachable` already excludes every cycle member, since
 * cycle members are drawn from the complement of reachability — but it states
 * the requirement at the point that depends on it: accepting a cycle member
 * here would hand `walkToRoot` a start with no path to any root.
 *
 * Fallback: the REACHABLE, non-null-timestamp node with the greatest
 * timestamp; ties broken by later file position (later in `kept`, which is
 * file order). If no such node exists (a file with no reachable timestamped
 * record at all), `resolvedLeaf` is null and `onFinalPath` is empty — no
 * further anomaly beyond the one `missing-leaf` already emitted.
 *
 * THE REACHABILITY FILTER IS A DELIBERATE DEPARTURE FROM THE SPEC, which
 * states rule 3 as simply "the uuid-bearing record with the latest timestamp"
 * with no such qualifier. An unreachable node has, by definition, no path to
 * any root, so walking up from one yields a partial path or never terminates
 * — the fallback would produce a wrong `onFinalPath` rather than a wrong
 * leaf, which is the silent-failure shape this module exists to prevent. The
 * spec's rule is written for the ordinary case and does not contemplate a
 * cyclic file; recorded here rather than silently, so the next reader
 * reconciling code against spec finds an argument instead of a discrepancy.
 *
 * Timestamps compare lexicographically, which is exact only while the corpus
 * writes uniform precision. ADR-0003 measures 100% `Z`-suffixed but says
 * nothing about fractional digits, and `...T00:00:00Z` sorts ABOVE
 * `...T00:00:00.000Z` ('Z' > '.') despite naming the same instant. Harmless
 * today; the fix if it ever bites is to parse rather than to compare wider.
 */
function resolveLeaf(
  kept: readonly TreeNode[],
  byUuid: ReadonlyMap<RecordUuid, TreeNode>,
  reachable: ReadonlySet<RecordUuid>,
  cycleMembers: ReadonlySet<RecordUuid>,
  leafHint: RecordUuid | null,
): { resolvedLeaf: RecordUuid | null; missingLeaf: boolean } {
  if (leafHint !== null) {
    const hinted = byUuid.get(leafHint)
    if (hinted !== undefined && reachable.has(leafHint) && !cycleMembers.has(leafHint)) {
      return { resolvedLeaf: leafHint, missingLeaf: false }
    }
  }

  let best: TreeNode | undefined
  let bestTimestamp: string | undefined
  for (const node of kept) {
    if (node.timestamp === null) continue
    if (!reachable.has(node.uuid)) continue
    // `>=` so a later file-position tie overwrites the earlier one, giving
    // "ties broken by last file position" for free from the forward scan.
    if (bestTimestamp === undefined || node.timestamp >= bestTimestamp) {
      best = node
      bestTimestamp = node.timestamp
    }
  }

  return { resolvedLeaf: best?.uuid ?? null, missingLeaf: true }
}

/**
 * Walks parent pointers from `leaf` up to its root, collecting every uuid
 * visited. Bounded by `|reachable|`: `leaf` is only ever passed in already
 * known reachable and non-cyclic (see `resolveLeaf`), so its parent chain
 * strictly ascends toward a root with no cycle to loop on.
 */
function walkToRoot(
  leaf: RecordUuid,
  byUuid: ReadonlyMap<RecordUuid, TreeNode>,
): ReadonlySet<RecordUuid> {
  const path = new Set<RecordUuid>()
  let current: TreeNode | undefined = byUuid.get(leaf)

  while (current !== undefined && !path.has(current.uuid)) {
    path.add(current.uuid)
    current = current.parentUuid === null ? undefined : byUuid.get(current.parentUuid)
  }

  return path
}
