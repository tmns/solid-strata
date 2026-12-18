/**
 * normalized-cache table contracts and the generic pending-op interpreter.
 * the interpreter is deliberately data-only: PUT upserts a materialized row,
 * PATCH merges into an already visible row, DELETE removes it. applying the
 * same ordered op list over base truth is what lets writes land before the
 * destination collection has completed its first fetch.
 *
 * this module is row-shape agnostic. the application supplies a TablesConfig
 * declaring each table's key columns and membership fields; everything here
 * derives from that config.
 */
import { compositeKey, parseCompositeKey } from './keys'

export type CacheRow = Record<string, unknown> & { id?: string; userId?: string }

export type CacheWriteOp = {
  table: string
  op: 'PUT' | 'PATCH' | 'DELETE'
  id: string
  data?: Record<string, unknown>
}

/** declarative identity and continuity contract for one normalized table.
 *
 * key columns in replica-id order:
 * - ['id'] — ordinary row-keyed table.
 * - ['userId'] — per-user singleton table (settings, goals, profiles): one
 *   row per user, keyed by the session user id itself.
 * - ['userId', ...dims] — composite-keyed table. the literal column 'userId'
 *   binds to the session user at runtime and must be first, because the wire
 *   id format joins the columns with '.' in key order and ops address rows
 *   through it.
 *
 * membershipFields are the scalar leaf fields the continuity machinery tracks
 * through causal evidence, op replay, and commit capture — the fields that
 * decide whether a row is inside a scoped collection (a count, a filtered
 * window) even when this replica never cached the row itself. choose exactly
 * the fields your scope evaluators read; row projections at transition
 * boundaries carry these fields plus id/userId. */
export type TableConfig = {
  key: readonly string[]
  membershipFields?: readonly string[]
}

export type TablesConfig = Record<string, TableConfig>

/** causal evidence captured when a mutation enters the pending lane. the
 * record is keyed `${table}:${key}` because one mutation object is shared by
 * every table bucket its ops touch. `uncached` means a DELETE was ordered
 * before any same-batch create seed for the key and no local row (confirmed or
 * seed) existed at the DELETE's causal position, so the user-visible write is
 * evidence that server truth contained a row this replica had never cached.
 * later overlapping mutations touching the key carry a copy of that proof:
 * rollback of the first flight does not erase the causal knowledge its delete
 * already supplied. `consumed` is flipped when any DELETE for the same key
 * commits: duplicate flights refer to the one server-side row that commit
 * already removed, not to a second row hiding behind the same key.
 * facts carries the membership-field hints the DELETE op's data offered at
 * capture time; they are the pre-image scope evidence for a row no local read
 * ever materialized. */
export type PendingDeleteEvidence = {
  uncached: boolean
  consumed: boolean
  facts: Record<string, unknown>
}

export type PendingMutation = {
  id: string
  ops: CacheWriteOp[]
  startedAt: number
  status: 'flight'
  deleteEvidence: Record<string, PendingDeleteEvidence>
  /** absent or true is the ordinary optimistic write: the snapshot derivation
   * applies the ops over base truth for the whole flight. false is the
   * awaited-write lane: the mutation rides the pending buckets purely as
   * causal bookkeeping — its delete evidence still captures, inherits, and
   * consumes exactly like a visible write, and its commit ingests
   * authoritative truth identically — but the overlay derivation skips its
   * ops entirely, so visible truth holds at pre-write confirmed state until
   * the server flight resolves. the flag is per mutation, never per op: one
   * call is one visibility mode. */
  optimistic?: boolean
}

/** the membership-relevant facts of one key's before/after transition across
 * a write boundary. both continuity lanes — the pending-overlay derivation
 * and the commit-time scalar rebase — produce this exact shape, so a count
 * can never move differently than the membership transition it derives from.
 *
 * before/after are per-membership-field scalar channels. undefined means the
 * rows and operations available locally cannot say; scope evaluators own the
 * continuity fallback for that case (the conventional fallback treats unknown
 * as in-scope, because a row the user could act on in this scope is treated
 * as in scope until the refetch re-confirms exact truth). beforeRow/afterRow
 * are leaf projections of the row itself when it exists locally — evaluators
 * that need fields beyond the scalar channels (search text, ordering leaves)
 * read them here and own the absent-row fallback themselves. */
export type MembershipTransition = {
  beforeExists: boolean
  afterExists: boolean
  before: Record<string, unknown>
  after: Record<string, unknown>
  beforeRow?: CacheRow
  afterRow?: CacheRow
}

/** the single per-table derivation every rows/count/membership consumer
 * shares. rows is the visible base ⊕ pending record — the LIVE base object
 * itself when the table has no pending ops (consumers iterate its keys in
 * their own tracking scope, so the pass-through costs nothing per flush),
 * an overlaid copy only while ops are in flight. transitions carries the
 * membership facts of every op-touched key, empty when nothing is pending:
 * count deltas ARE the scoped membership-length change of this same record,
 * so rows/count/windows derive one computation and cannot disagree. */
export type TableSnapshot = {
  rows: Record<string, CacheRow>
  transitions: Record<string, MembershipTransition>
}

/** one key's scoped membership delta: the count contribution of its
 * transition, -1, 0, or 1. the evaluator is application scope logic; the
 * existence bookkeeping is the cache's. */
export function transitionDelta(
  transition: MembershipTransition,
  inScope: (facts: Record<string, unknown>, row: CacheRow | undefined) => boolean,
): number {
  const before = transition.beforeExists && inScope(transition.before, transition.beforeRow) ? 1 : 0
  const after = transition.afterExists && inScope(transition.after, transition.afterRow) ? 1 : 0
  return after - before
}

/** the conventional unknown-is-in-scope fallback for one scalar membership
 * dimension. null is a real value the application may give meaning (a row
 * with no scope assignment counts everywhere when the server query says so);
 * undefined means local evidence cannot say, and the overlay treats the row
 * as in scope until the invalidation refetch re-confirms exact truth. */
export function fieldInScope(
  factValue: unknown,
  scopeValue: unknown,
  options?: { includeNull?: boolean },
): boolean {
  if (scopeValue === undefined) return true
  if (factValue === scopeValue) return true
  if (options?.includeNull === true && factValue === null) return true
  return factValue === undefined
}

export type TableHelpers = {
  config: TablesConfig
  tableNames: readonly string[]
  isTable: (table: string) => boolean
  keyForRow: (table: string, row: CacheRow) => string | null
  keyForOp: (table: string, op: CacheWriteOp, userId: string) => string | null
  materializeOpRow: (table: string, op: CacheWriteOp, userId: string) => CacheRow | null
  membershipFactsForRow: (table: string, row: CacheRow | undefined) => CacheRow | undefined
  factHints: (table: string, data: Record<string, unknown> | undefined) => Record<string, unknown>
  deleteKeyFor: (table: string, id: string, userId: string) => string
  computeTableSnapshot: (
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    unconfirmed: Record<string, { mutationIds: string[]; hadBase: boolean }> | undefined,
    table: string,
    userId: string,
  ) => TableSnapshot
  overlayTableRows: (
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    table: string,
    userId: string,
  ) => CacheRow[]
  overlayTableRecord: (
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    table: string,
    userId: string,
  ) => Record<string, CacheRow>
}

/** bind the table config into the helper set the cache and every consumer
 * derivation share. one application has one tables object, created once at
 * module scope and passed to createDataCache. */
export function defineTables(config: TablesConfig): TableHelpers {
  const tableNames = Object.keys(config)
  const tableSet = new Set(tableNames)

  function keyColumns(table: string): readonly string[] {
    const columns = config[table]?.key
    if (!columns?.length) throw new Error(`unknown cache table: ${table}`)
    return columns
  }

  function membershipFields(table: string): readonly string[] {
    return config[table]?.membershipFields ?? []
  }

  function isTable(table: string): boolean {
    return tableSet.has(table)
  }

  /** canonical normalized key for a confirmed row. composite and singleton rows
   * also receive that key as their client-only `id` when they enter the cache. */
  function keyForRow(table: string, row: CacheRow): string | null {
    const parts: string[] = []
    for (const column of keyColumns(table)) {
      const value = row[column]
      if (typeof value !== 'string' || !value) return null
      parts.push(value)
    }
    return compositeKey(parts)
  }

  /** canonical key for a wire op. PUTs prefer key columns present in data (they
   * are the materializing form), then fall back to the concatenated op id; PATCH
   * and DELETE normally only carry the id. malformed composite ids return null
   * and therefore cannot affect visible data. */
  function keyForOp(table: string, op: CacheWriteOp, userId: string): string | null {
    const keyCols = keyColumns(table)
    if (keyCols.length === 1) {
      return keyCols[0] === 'id' ? op.id : userId
    }
    const dataParts = [userId]
    let dataComplete = true
    for (const column of keyCols.slice(1)) {
      const value = op.data?.[column]
      if (typeof value === 'string' && value) dataParts.push(value)
      else {
        dataComplete = false
        break
      }
    }
    if (dataComplete) return compositeKey(dataParts)
    const parsed = parseCompositeKey(keyCols, op.id, userId)
    return parsed ? compositeKey([userId, ...parsed]) : null
  }

  function keyParts(table: string, key: string): string[] {
    const parts = key.split('.')
    return parts.length === keyColumns(table).length ? parts : []
  }

  /** singleton-per-user tables key on the session user id; every other table
   * keys deletes on the row id the op or server result carried. */
  function deleteKeyFor(table: string, id: string, userId: string): string {
    const keyCols = keyColumns(table)
    if (keyCols.length === 1 && keyCols[0] === 'userId') return userId
    return id
  }

  /** materialize the user-authored portion of a PUT. missing database defaults
   * stay absent; overlaying this partial-but-real row is intentional and the
   * row-returning write response replaces it with authoritative truth. */
  function materializeOpRow(table: string, op: CacheWriteOp, userId: string): CacheRow | null {
    const key = keyForOp(table, op, userId)
    if (!key) return null
    const row: CacheRow = { ...(op.data ?? {}) }
    const keyCols = keyColumns(table)
    const parts = keyParts(table, key)
    for (let i = 0; i < keyCols.length; i++) {
      const column = keyCols[i]!
      if (column === 'userId') row.userId = userId
      else if (column === 'id') row.id = op.id
      else if (row[column] === undefined && parts[i]) row[column] = parts[i]
    }
    if (keyCols.length !== 1 || keyCols[0] !== 'id') row.id = key
    return row
  }

  function applyOpToRows(
    rows: Record<string, CacheRow>,
    table: string,
    op: CacheWriteOp,
    userId: string,
  ): void {
    const key = keyForOp(table, op, userId)
    if (!key) return
    if (op.op === 'DELETE') {
      delete rows[key]
      return
    }
    if (op.op === 'PUT') {
      const materialized = materializeOpRow(table, op, userId)
      if (!materialized) return
      rows[key] = { ...(rows[key] ?? {}), ...materialized }
      return
    }
    const existing = rows[key]
    if (existing) rows[key] = { ...existing, ...(op.data ?? {}) }
  }

  /** small leaf-only membership projection used at transition boundaries. this
   * intentionally avoids row copies: commit captures leaves before ingestion
   * moves the live row, and every count/window evaluator reads the same facts. */
  function membershipFactsForRow(table: string, row: CacheRow | undefined): CacheRow | undefined {
    if (!row) return undefined
    const projection: CacheRow = { id: row.id, userId: row.userId }
    for (const field of membershipFields(table)) projection[field] = row[field]
    return projection
  }

  /** capture the membership-field hints one op's data carries. undefined leaf
   * values are absent evidence, never instructions to clear. */
  function factHints(table: string, data: Record<string, unknown> | undefined): Record<string, unknown> {
    const hints: Record<string, unknown> = {}
    if (!data) return hints
    for (const field of membershipFields(table)) {
      if (data[field] !== undefined) hints[field] = data[field]
    }
    return hints
  }

  /** replay write ops against scalar membership facts. PATCH preserves existence
   * exactly like the server writer: it never creates a missing row and never
   * removes an existing one. this is the count lane's existence model when local
   * row knowledge is incomplete; physical overlay rows alone cannot represent
   * uncached rows that pending non-delete writes merely continue. */
  function replayMembershipScalars(
    table: string,
    input: {
      beforeExists: boolean
      before: Record<string, unknown>
      ops: readonly Pick<CacheWriteOp, 'op' | 'data'>[]
    },
  ): { exists: boolean; facts: Record<string, unknown> } {
    const fields = membershipFields(table)
    let exists = input.beforeExists
    const facts: Record<string, unknown> = { ...input.before }
    for (const op of input.ops) {
      if (op.op === 'DELETE') {
        exists = false
        for (const field of fields) delete facts[field]
        continue
      }
      if (op.op === 'PUT') exists = true
      if (!exists) continue
      for (const field of fields) {
        if (op.data?.[field] !== undefined) facts[field] = op.data[field]
      }
    }
    return { exists, facts }
  }

  /** pure snapshot computation over explicit inputs, so tests exercise the
   * exact semantics the reactive memo uses. pending must already be the
   * table's own bucket; ops of other tables inside shared multi-table
   * mutations are skipped by the interpreter as before. */
  function computeTableSnapshot(
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    unconfirmed: Record<string, { mutationIds: string[]; hadBase: boolean }> | undefined,
    table: string,
    userId: string,
  ): TableSnapshot {
    let hasOps = false
    for (const mutation of pending) {
      if (mutation.status !== 'flight' || mutation.optimistic === false) continue
      for (const op of mutation.ops) {
        if (op.table === table) {
          hasOps = true
          break
        }
      }
      if (hasOps) break
    }
    if (!hasOps) return { rows: baseRows, transitions: {} }
    const overlaid: Record<string, CacheRow> = { ...baseRows }
    for (const mutation of pending) {
      if (mutation.status !== 'flight' || mutation.optimistic === false) continue
      for (const op of mutation.ops) {
        if (op.table === table) applyOpToRows(overlaid, table, op, userId)
      }
    }
    const touched = new Map<string, {
      uncachedDeleteEvidence: boolean
      evidenceFacts: Record<string, unknown>
      hintFacts: Record<string, unknown>
      ops: CacheWriteOp[]
    }>()
    for (const mutation of pending) {
      if (mutation.status !== 'flight' || mutation.optimistic === false) continue
      for (const op of mutation.ops) {
        if (op.table !== table) continue
        const rowKey = keyForOp(table, op, userId)
        if (!rowKey) continue
        const entry = touched.get(rowKey) ?? {
          uncachedDeleteEvidence: false,
          evidenceFacts: {},
          hintFacts: {},
          ops: [],
        }
        entry.ops.push(op)
        // evidence belongs to the key lineage, not to the op type that happens
        // to be present in this mutation. a PUT-only recreate must still know
        // that an overlapping uncached DELETE proved base-scalar membership;
        // otherwise rolling back that first delete reclassifies the upsert as a
        // brand-new create and the count invents a second row under one key.
        const evidence = mutation.deleteEvidence[`${table}:${rowKey}`]
        if (evidence?.uncached && !evidence.consumed) {
          entry.uncachedDeleteEvidence = true
          // the delete's causal pre-image facts outrank the recreate's
          // post-image facts. after the originating delete rolls back, the
          // inherited evidence is still the only local proof that this PUT was
          // an upsert moving an existing row between scopes rather than a
          // brand-new create.
          for (const [field, value] of Object.entries(evidence.facts)) {
            if (entry.evidenceFacts[field] === undefined) entry.evidenceFacts[field] = value
          }
        }
        for (const [field, value] of Object.entries(factHints(table, op.data))) {
          if (entry.hintFacts[field] === undefined) entry.hintFacts[field] = value
        }
        touched.set(rowKey, entry)
      }
    }
    const fields = membershipFields(table)
    const transitions: Record<string, MembershipTransition> = {}
    for (const [rowKey, entry] of touched) {
      const baseRow = baseRows[rowKey]
      const marker = unconfirmed?.[rowKey]
      // confirmed rows are leaf-merged live truth; an unconfirmed create seed
      // sits in the same record but is not confirmed truth until its own write
      // commits, which is exactly what the marker-aware existence encodes.
      const confirmedExistence = Boolean(baseRow) && Boolean(marker ? marker.hadBase : true)
      const afterRow = overlaid[rowKey]
      const before: Record<string, unknown> = {}
      for (const field of fields) {
        // a seed row is post-image truth, never pre-image evidence: when a
        // delete/recreate chain materializes the recreate into the base record,
        // its membership leaves must not overwrite the facts carried by the
        // delete evidence that ordered before it.
        const rowValue = confirmedExistence && baseRow ? baseRow[field] : undefined
        before[field] = rowValue !== undefined
          ? rowValue
          : entry.evidenceFacts[field] !== undefined
            ? entry.evidenceFacts[field]
            : entry.hintFacts[field]
      }
      const beforeExists = confirmedExistence || entry.uncachedDeleteEvidence
      const replay = replayMembershipScalars(table, {
        beforeExists,
        before,
        ops: entry.ops,
      })
      const after: Record<string, unknown> = {}
      for (const field of fields) {
        after[field] = afterRow && afterRow[field] !== undefined ? afterRow[field] : replay.facts[field]
      }
      transitions[rowKey] = {
        beforeExists,
        afterExists: replay.exists,
        before,
        after,
        beforeRow: confirmedExistence && baseRow ? membershipFactsForRow(table, baseRow) : undefined,
        afterRow: afterRow ? membershipFactsForRow(table, afterRow) : undefined,
      }
    }
    return { rows: overlaid, transitions }
  }

  function overlayTableRecord(
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    table: string,
    userId: string,
  ): Record<string, CacheRow> {
    const overlaid: Record<string, CacheRow> = { ...baseRows }
    for (const mutation of pending) {
      if (mutation.status !== 'flight' || mutation.optimistic === false) continue
      for (const op of mutation.ops) {
        if (op.table === table) applyOpToRows(overlaid, table, op, userId)
      }
    }
    return overlaid
  }

  function overlayTableRows(
    baseRows: Record<string, CacheRow>,
    pending: readonly PendingMutation[],
    table: string,
    userId: string,
  ): CacheRow[] {
    return Object.values(overlayTableRecord(baseRows, pending, table, userId))
  }

  return {
    config,
    tableNames,
    isTable,
    keyForRow,
    keyForOp,
    materializeOpRow,
    membershipFactsForRow,
    factHints,
    deleteKeyFor,
    computeTableSnapshot,
    overlayTableRows,
    overlayTableRecord,
  }
}
