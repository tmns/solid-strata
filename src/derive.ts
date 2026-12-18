/**
 * the consumer derivation layer: how components read base ⊕ pending truth.
 * every read here derives from cache.tableSnapshot, so rows, filtered rows,
 * counts, and windows can never disagree — they are projections of one
 * computation.
 */
import { createMemo, untrack } from 'solid-js'
import type { CacheRow } from './tables'
import type { CacheQueryDefinition, DataCache, QueryStatus } from './store'

/** visible base ⊕ pending rows for a normalized table. creates/deletes count
 * before confirmation; failed writes disappear only at rollback. rows is the
 * live base array when nothing is pending, so reading it in a component
 * render tracks per-key membership and must stay leaf-only. */
export function rows(cache: DataCache, table: string): () => CacheRow[] {
  return createMemo(() => Object.values(cache.tableSnapshot(table).rows))
}

/** visible rows as a normalized lookup keyed by canonical key. this is the
 * keyed-list/detail identity input; do not reconstruct it with another
 * Object.fromEntries(rows()) in feature code because that creates a new
 * object every render pass. */
export function rowsRecord(cache: DataCache, table: string): () => Record<string, CacheRow> {
  return createMemo(() => cache.tableSnapshot(table).rows)
}

/** row-level lookup: the row of a create is visible before its server id
 * exists, including in the same click frame. the returned object is the live
 * store row, so read it inside tracked scopes and never mutate it. */
export function row(cache: DataCache, table: string, id: () => string | null | undefined): () => CacheRow | undefined {
  return createMemo(() => {
    const value = id()
    if (!value) return undefined
    return cache.tableSnapshot(table).rows[value]
  })
}

/** one scalar leaf of one row. the memo is keyed on the leaf value, not the
 * row object: an unrelated update to another leaf of the same row does not
 * re-run whatever consumes this memo (inline text nodes track fine, but any
 * intermediate memo or effect would otherwise reflow). this is the read
 * pattern for scalar rendering in keyed rows; reading row()!.leaf inline is
 * equivalent only when nothing downstream memoizes. */
export function detailLeaf<T = unknown>(cache: DataCache, table: string, id: () => string | null | undefined, leaf: string): () => T | undefined {
  return createMemo(() => {
    const value = id()
    if (!value) return undefined
    return cache.tableSnapshot(table).rows[value]?.[leaf] as T | undefined
  })
}

/** the identity of the live normalized row object in the current store. the
 * store merges incoming server truth leaf-wise, so this object survives
 * content-identical refetches; content changes to other leaves do not
 * invalidate the identity, which is what keyed lists depend on for DOM
 * preservation. consumers must use it as an opaque identity token — never
 * read leaves through it in a tracked scope, because those reads subscribe
 * to every leaf change on the row. */
export function rowIdentity(cache: DataCache, table: string, id: () => string | null | undefined): () => object | null {
  return createMemo(() => {
    const value = id()
    if (!value) return null
    return (cache.tableSnapshot(table).rows[value] as object | undefined) ?? null
  })
}

/** visible rows filtered/sorted through the same base ⊕ pending derivation.
 * the filter receives the live overlay row, so pending PATCH leaves affect
 * membership immediately and rollback restores the before-filtering state. */
export function filteredRows(
  cache: DataCache,
  table: string,
  filter: (row: CacheRow) => boolean,
  compare?: (a: CacheRow, b: CacheRow) => number,
): () => CacheRow[] {
  return createMemo(() => {
    const visible = Object.values(cache.tableSnapshot(table).rows).filter(filter)
    if (compare) visible.sort(compare)
    return visible
  })
}

/** count reads through the same pending-overlay snapshot membership uses.
 * the invariant is layered: while ops are pending the count is base + the
 * scoped membership-length delta of the visible rows record (pending PATCHes
 * that move a row across the scope boundary net to zero, delete/recreate
 * re-pairs match by key); at commit the overlay drops before the
 * invalidation refetch can land, so adjustForCommittedWrites folds the
 * exact committed-write transitions into confirmed scalar truth inside the
 * commit batch itself, and the invalidation refetch heals exact truth. */
export function overlaidCount(
  cache: DataCache,
  table: string,
  baseCount: () => number,
  inScope: (facts: Record<string, unknown>, row: CacheRow | undefined) => boolean,
): number {
  const snapshot = cache.tableSnapshot(table)
  let delta = 0
  for (const transition of Object.values(snapshot.transitions)) {
    const before = transition.beforeExists && inScope(transition.before, transition.beforeRow) ? 1 : 0
    const after = transition.afterExists && inScope(transition.after, transition.afterRow) ? 1 : 0
    delta += after - before
  }
  // negative counts are always derivation noise, never truth: evidence for an
  // uncached row can at worst overestimate what the replica never saw, and
  // the invalidation refetch re-confirms the exact scalar.
  return Math.max(0, baseCount() + delta)
}

export type WindowOrder = {
  leaf: string
  direction?: 'asc' | 'desc'
}

export function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === undefined) return 1
  if (b === undefined) return -1
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : 1
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1
  return String(a) < String(b) ? -1 : 1
}

export function compareRowsByOrder(order: readonly WindowOrder[]): (a: CacheRow | undefined, b: CacheRow | undefined) => number {
  return (a, b) => {
    if (!a) return b ? 1 : 0
    if (!b) return -1
    for (const field of order) {
      const direction = field.direction === 'asc' ? 1 : -1
      const result = compareValues(a[field.leaf], b[field.leaf]) * direction
      if (result !== 0) return result
    }
    return compareValues(a.id, b.id)
  }
}

/** windowed list membership derivation. windows are membership queries: the
 * server answer says which rows occupy [offset, offset+limit) in the full
 * ordered collection, and that ordering fact is the one thing the normalized
 * table cannot derive — rows ingested through other windows or detail reads
 * hold arbitrary positions. the ordered id list is the query value; the rows
 * themselves render from the normalized overlay.
 *
 * the full continuity contract:
 * - offset-zero creates sort ahead of answered rows when the ordering leads
 *   with the newest write; rows never reorder into the answered range no
 *   matter how local edits change their ordering leaves, because a partial
 *   inventory cannot prove ordering beyond its own coverage.
 * - contiguous page chains join through pageKeyFor: page 2 renders against
 *   the membership of pages 0..N the session has answered, not just its own.
 * - a contiguous window that came back SHORT of its limit is the end of the
 *   server answer — the chain is then the complete result set and position
 *   proofs are unnecessary: every in-scope overlaid row is a member wherever
 *   it sorts. this is the only shape that can represent creates sorting
 *   behind answered rows (an ascending due-date order, where a fresh row
 *   lands after the overdue ones) without waiting on an invalidation refetch.
 * - members keep their answered backbone order while non-members splice in
 *   by comparator: a merge of two sorted sequences, never a wholesale
 *   re-sort. ingested rows retain server order, and re-sorting the backbone
 *   would contradict the server's positional truth.
 *
 * this is a plain derivation, not a memo: call it inside your own createMemo
 * so the memo boundary is where the consumer is. reads reactive state.
 */
export function windowedRows(
  cache: DataCache,
  table: string,
  options: {
    /** the query key holding this page's answered id array. */
    key: string
    offset: number
    limit: number
    /** derive the query key of a sibling page. the chain walk uses offsets
     * 0, limit, 2*limit... — this callback encodes your key structure. */
    pageKeyFor: (offset: number) => string
    inScope: (row: CacheRow) => boolean
    compare: (a: CacheRow, b: CacheRow) => number
  },
): CacheRow[] {
  const ids = cache.state.values[options.key]
  if (!Array.isArray(ids)) return []
  const overlaid = cache.tableSnapshot(table).rows
  const rows: CacheRow[] = []
  const membership = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue
    membership.add(id)
    const row = overlaid[id]
    if (row && options.inScope(row)) rows.push(row)
  }
  if (options.offset === 0) {
    const first = rows[0]
    const ahead = Object.values(overlaid).filter((row) => {
      const id = String(row.id ?? '')
      if (!id || membership.has(id) || !options.inScope(row)) return false
      if (!first) return true
      return options.compare(row, first) < 0
    })
    if (ahead.length) rows.unshift(...ahead.sort(options.compare))
  }
  const limit = options.limit
  if (limit > 0 && options.offset % limit === 0) {
    const chainMembership = new Set<string>()
    const chainOrder: string[] = []
    let boundary: CacheRow | undefined
    let covered = false
    let exhaustive = false
    for (let chainOffset = 0; ; chainOffset += limit) {
      const chainIds = cache.state.values[options.pageKeyFor(chainOffset)]
      if (!Array.isArray(chainIds)) break
      const shortWindow = chainIds.length < limit
      if (shortWindow) {
        exhaustive = true
        if (options.offset >= chainOffset) covered = true
      }
      if (chainOffset === options.offset) covered = true
      let firstInWindow: CacheRow | undefined
      for (const id of chainIds) {
        if (typeof id !== 'string' || !id) continue
        if (!chainMembership.has(id)) {
          chainMembership.add(id)
          chainOrder.push(id)
        }
        const row = overlaid[id]
        if (!firstInWindow && row && options.inScope(row)) firstInWindow = row
      }
      if (firstInWindow) boundary = firstInWindow
      if (shortWindow) break
    }
    if (covered && exhaustive) {
      const backbone: CacheRow[] = []
      for (const id of chainOrder) {
        const row = overlaid[id]
        if (row && options.inScope(row)) backbone.push(row)
      }
      const joining = Object.values(overlaid)
        .filter((row) => {
          const id = String(row.id ?? '')
          return Boolean(id) && !chainMembership.has(id) && options.inScope(row)
        })
        .sort(options.compare)
      const complete: CacheRow[] = []
      let backboneIndex = 0
      let joiningIndex = 0
      while (backboneIndex < backbone.length && joiningIndex < joining.length) {
        if (options.compare(joining[joiningIndex]!, backbone[backboneIndex]!) < 0) {
          complete.push(joining[joiningIndex++]!)
        } else {
          complete.push(backbone[backboneIndex++]!)
        }
      }
      while (backboneIndex < backbone.length) complete.push(backbone[backboneIndex++]!)
      while (joiningIndex < joining.length) complete.push(joining[joiningIndex++]!)
      return complete.slice(options.offset, options.offset + limit)
    }
    if (covered && boundary) {
      const continuous = Object.values(overlaid)
        .filter((row) => {
          const id = String(row.id ?? '')
          if (!id || !options.inScope(row)) return false
          if (chainMembership.has(id)) return true
          return options.compare(row, boundary!) <= 0
        })
        .sort(options.compare)
      return continuous.slice(options.offset, options.offset + limit)
    }
  }
  if (options.offset === 0 && rows.length > limit) return rows.slice(0, limit)
  return rows
}

/** window ingestion: the ordered membership is the query value, rows enter
 * the normalized table as observational snapshots. window reads are NOT write
 * events — their rows must not invalidate sibling windows in flight, or
 * adjacent prefetch reads invalidate one another, drop unmounted flights at
 * stale(0), and force duplicate corrective network lanes. */
export function ingestWindowRows(
  cache: DataCache,
  table: string,
  rows: readonly CacheRow[],
  key: string,
): void {
  cache.ingestRows(table, rows, { sourceKey: key, skipInvalidation: true })
  cache.setQueryValue(key, rows.map((row) => String(row.id ?? '')).filter(Boolean))
}

/** raw query value read. undefined means never answered; callers pair this
 * with the status entry when the empty/loading distinction matters — the
 * empty state means confirmed empty only after a fetch completes. */
export function value<T = unknown>(cache: DataCache, key: () => string | null | undefined): () => T | undefined {
  return createMemo(() => {
    const valueKey = key()
    if (!valueKey) return undefined
    return cache.state.values[valueKey] as T | undefined
  })
}

export function queryStatus(cache: DataCache, key: () => string | null | undefined): () => { status: QueryStatus; error: string | null } {
  return createMemo(() => {
    const valueKey = key()
    if (!valueKey) return { status: 'never', error: null }
    const entry = cache.state.queries[valueKey]
    if (!entry) return { status: 'never', error: null }
    return { status: entry.status, error: entry.error }
  })
}

/** the generalized commit-time scalar rebase for count-shaped query values.
 * wire it as a query definition's adjustForCommittedWrites. counts are
 * fetch-time truth: the pending overlay carries them for the whole flight,
 * and the commit batch that drops the overlay is the same moment server truth
 * changes. unless the committed-write transitions fold into confirmed scalar
 * truth inside that batch, derived truth regresses to pre-write truth until
 * the invalidation refetch lands. this fold uses the same before/after
 * membership transitions the overlay derivation used, so rows/count/windows
 * move through one computation and cannot disagree.
 *
 * the inScope evaluator is application logic: it receives the composed
 * membership-fact channels (undefined means local evidence cannot say — treat
 * unknown as in scope, because a row the user could act on in this scope is
 * in scope until the refetch re-confirms exact truth) plus the row projection
 * when it exists locally, and the query args when the scope is
 * argument-parameterized. only writes on the rebound table participate. */
export function countRebase(input: {
  table: string
  inScope: (facts: Record<string, unknown>, row: CacheRow | undefined, args: readonly unknown[]) => boolean
}): (value: number, writes: readonly import('./store').CommittedWrite[], args: readonly unknown[]) => number | undefined {
  return (value, writes, args) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    let delta = 0
    for (const write of writes) {
      if (write.table !== input.table) continue
      const before = write.beforeExists && input.inScope(write.before, write.beforeRow, args) ? 1 : 0
      const after = write.afterExists && input.inScope(write.after, write.afterRow, args) ? 1 : 0
      delta += after - before
    }
    return delta ? value + delta : undefined
  }
}
