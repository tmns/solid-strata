/**
 * session data cache: normalized confirmed rows, an explicit pending-write
 * layer, and the query lifecycle registry. network callers never write view
 * state directly; every confirmed row enters through mergeRows/ingestRows and
 * every user write enters through beginMutation, so all consumers derive the
 * same base ⊕ pending truth.
 *
 * the cache is row-shape agnostic: table identity and membership continuity
 * semantics come from the TableHelpers produced by defineTables, and domain
 * meaning (what a row is, what a count counts) lives in the application's
 * query definitions.
 */
import { createMemo, createStore, reconcile, runWithOwner, untrack } from 'solid-js'
import { isServer } from '@solidjs/web'
import type { CacheRow, CacheWriteOp, PendingMutation, TableHelpers, TableSnapshot } from './tables'

export type QueryStatus = 'never' | 'loading' | 'fresh' | 'stale' | 'error'

export type QueryEntry = {
  status: QueryStatus
  updatedAt: number
  error: string | null
}

export type DataCacheState = {
  tables: Record<string, Record<string, CacheRow>>
  /** in-flight mutations bucketed per cache table. the overlay for table X
   * reads only X's bucket, so a mutation on one table never re-derives the
   * projections of unrelated tables (the wholesale-read fan-out cost scaled
   * with every table's row count on every mutation enter/commit). mutations
   * are inserted in begin order into every bucket their ops touch, preserving
   * mutation-start ordering per table; multi-table mutations share one object
   * across buckets. */
  pendingByTable: Record<string, PendingMutation[]>
  unconfirmed: Partial<Record<string, Record<string, { mutationIds: string[]; hadBase: boolean }>>>
  singletons: Record<string, unknown | null>
  values: Record<string, unknown>
  queries: Record<string, QueryEntry>
}

export type MergeMeta = {
  source?: string
  /** query key whose own response is being ingested; invalidating that key in
   * response to its own rows would create a fetch loop. */
  sourceKey?: string
  /** write-completion ingestion may replace create seeds with authoritative rows. */
  overwriteUnconfirmed?: boolean
  deletedKeys?: readonly string[]
  /** collection-window reconciliation. the predicate must encode the window;
   * mergeRows itself never treats a partial array as proof that unrelated rows
   * are gone. unconfirmed create seeds are always preserved. presentKeys may
   * widen the presence proof beyond the row payload when the same read carried
   * an exact lightweight inventory; keys are normalized cache keys. */
  removeMissing?: (key: string, row: CacheRow) => boolean
  presentKeys?: readonly string[]
  skipInvalidation?: boolean
}

export type CacheMutationResult = {
  rows?: Record<string, readonly CacheRow[] | undefined>
  /** authoritative deletions reported by the server. hints carry whatever
   * membership-field values the server knew about the row before deleting it;
   * they are the only scope evidence for rows this replica never cached, so
   * cascade endpoints should include them (see docs/server-contract.md). */
  deleted?: readonly { table: string; id: string; hints?: Record<string, unknown> }[]
}

/** opaque causal position for one read flight, captured against the cache's
 * per-table invalidation watermarks. ordinary cache reads capture this at the
 * moment the store invokes their fetcher; a network read started outside the
 * registry (a bootstrap preflight, for example) must carry the position
 * captured before that network issue, because attaching the promise later is
 * not the causal start of the read. the generation makes tokens from a prior
 * owner/session generation invalid even if their per-table numbers happen to
 * line up. */
export type QueryReadCausality = {
  generation: number
  tableVersions: Partial<Record<string, number>>
}

export const EXTERNAL_QUERY_FLIGHT = Symbol('solid-strata.external-query-flight')

export type ExternallyIssuedQueryFlight<TResult> = {
  readonly [EXTERNAL_QUERY_FLIGHT]: true
  readonly result: TResult | Promise<TResult>
  readonly causality: QueryReadCausality
}

/** tag a network read whose request was issued before the cache query flight
 * that is attaching to it. the store still owns ingestion, invalidation, and
 * corrective refetch; this wrapper only prevents promise-attachment time from
 * masquerading as network-issue time. */
export function externallyIssuedQueryFlight<TResult>(
  result: TResult | Promise<TResult>,
  causality: QueryReadCausality,
): ExternallyIssuedQueryFlight<TResult> {
  return { [EXTERNAL_QUERY_FLIGHT]: true, result, causality }
}

function isExternallyIssuedQueryFlight(value: unknown): value is ExternallyIssuedQueryFlight<unknown> {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { [EXTERNAL_QUERY_FLIGHT]?: unknown })[EXTERNAL_QUERY_FLIGHT] === true,
  )
}

export type CacheMutationHandle = {
  id: string
  commit: (result?: CacheMutationResult) => void
  rollback: () => void
}

/** serializable mutation-commit fan-out. rows are whole confirmed rows keyed
 * implicitly by their row id; deletedKeys are normalized cache keys. other
 * tabs apply the rows and then invalidate only the touched tables so scalar
 * windows (counts) refetch without an echo loop. */
export type CacheMutationMerge = {
  tables: string[]
  rows: Partial<Record<string, CacheRow[]>>
  deletedKeys: Partial<Record<string, string[]>>
  /** query scalars rebased inside the source commit batch. broadcasting these
   * continuity values lets a sibling tab fold the same membership transition
   * into base truth immediately; its invalidation refetch remains the exact
   * authority one round trip later. */
  values?: Record<string, unknown>
}

export type CacheEvent =
  | { type: 'merge'; table: string; rows: CacheRow[]; meta?: Omit<MergeMeta, 'removeMissing' | 'presentKeys'> }
  | { type: 'mutationCommit'; mutation: CacheMutationMerge }
  | { type: 'singleton'; name: string; value: unknown | null }
  | { type: 'value'; key: string; value: unknown }
  | { type: 'query'; key: string; entry: QueryEntry }
  | { type: 'reset'; userId: string; previousUserId: string }
  | { type: 'keyAccess'; key: string; at: number }

export type CacheEventListener = (event: CacheEvent) => void

/** one normalized row write confirmed by a committed mutation, expressed as
 * the same membership-transition shape the pending overlay derives. the
 * captured before/after row projections are leaf reads, never whole-row
 * copies: confirmed rows are store proxies, and detaching one costs ~80x a
 * plain copy per row — multi-target commits (bulk deletes) would pay that per
 * row in the commit critical section. count continuity consumes exactly
 * existence plus the membership-field leaves, so that is what the capture
 * carries. before/after are the composed scalar channels per membership
 * field: confirmed row value when the row existed in base truth, else causal
 * delete evidence, else the hint the op or server result carried. undefined
 * means local evidence cannot say. baseExisted is confirmed-truth existence,
 * never seed visibility: an unconfirmed create seed is not a base row until
 * its own write commits. uncachedDeleteEvidence is the causal pre-image fact
 * captured when the DELETE entered the pending lane (or, for cascade-only
 * rows, proved by the server's authoritative deleted list); it is not
 * re-derived from whether a post-image seed happens to occupy the table at
 * commit time. serverReported marks cascade rows present in the authoritative
 * deleted list but not in the client op set. */
export type CommittedWrite = {
  table: string
  key: string
  op: 'PUT' | 'PATCH' | 'DELETE'
  beforeExists: boolean
  afterExists: boolean
  before: Record<string, unknown>
  after: Record<string, unknown>
  beforeRow?: CacheRow
  afterRow?: CacheRow
  baseExisted: boolean
  uncachedDeleteEvidence: boolean
  serverReported: boolean
}

export type CacheQueryDefinition<
  TArgs extends readonly unknown[] = readonly unknown[],
  TResult = unknown,
> = {
  name: string
  ttl: number
  tables: readonly string[]
  fetch: (...args: TArgs) => TResult | Promise<TResult> | ExternallyIssuedQueryFlight<TResult>
  ingest?: (cache: DataCache, result: TResult, args: TArgs) => void
  causalityTables?: readonly string[]
  /** cached-value continuity across the commit boundary. count and membership
   * answers are fetch-time truth: pending overlay deltas can carry them for
   * the whole flight, and the commit batch that drops the overlay is the same
   * moment server truth changes. unless those transitions fold into confirmed
   * cached values inside that batch, derived truth regresses to pre-write
   * truth until the invalidation refetch lands. return undefined for no
   * adjustment. */
  adjustForCommittedWrites?: (
    value: TResult,
    writes: readonly CommittedWrite[],
    args: TArgs,
    state: DataCacheState,
  ) => TResult | undefined
  /** declarative cold retention for tiny stable shell singletons whose
   * keyspace cannot grow (unlike time-bucketed or paginated queries). the
   * registration remains alive so invalidation/count continuity still work;
   * this is not a fetch owner while unmounted. */
  retainWhenCold?: boolean
  /** fetchers are uncached reads. this registry alone owns dedupe, freshness,
   * invalidation, and ingestion for app data. */
}

export interface DataCache {
  state: DataCacheState
  ownerId: () => string
  resetForUser: (userId: string) => void
  /** the single per-table base ⊕ pending derivation every rows/count/membership
   * consumer shares, memoized so one write batch recomputes a table at most
   * once per flush no matter how many surfaces read it. rows is the live base
   * record itself when the table has no pending ops — consumers iterate its
   * keys in their own tracking scope, so an idle table costs nothing — and an
   * overlaid copy only while ops are in flight. transitions carries the
   * membership facts of every op-touched key: count deltas are the scoped
   * membership-length change of this same record, so rows/count/windows
   * derive one computation and cannot disagree. reactive: read inside a
   * tracked scope exactly like state. */
  tableSnapshot: (table: string) => TableSnapshot
  /** returns whether confirmed cache truth actually changed. identical network
   * payloads are free: they must not invalidate, broadcast, or persist again. */
  mergeRows: (table: string, rows: readonly CacheRow[], meta?: MergeMeta) => boolean
  ingestRows: (table: string, rows: readonly CacheRow[], meta?: MergeMeta) => boolean
  /** optimistic: false enters the awaited-write lane — no overlay, no seeds,
   * visible truth holds at confirmed base until commit ingests authoritative
   * rows in the same synchronous batch an optimistic commit would use. */
  beginMutation: (ops: readonly CacheWriteOp[], options?: { optimistic?: boolean }) => CacheMutationHandle
  defineQuery: <TArgs extends readonly unknown[], TResult>(definition: CacheQueryDefinition<TArgs, TResult>) => void
  keyForQuery: <TArgs extends readonly unknown[], TResult>(definition: CacheQueryDefinition<TArgs, TResult>, args: TArgs) => string
  /** register exact freshness for a query whose answer is already covered by a
   * broader payload the caller has just ingested. callers must prove the scope
   * is identical or broader; this is freshness metadata, never row synthesis. */
  satisfyQuery: <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    args: TArgs,
    updatedAt?: number,
  ) => void
  /** capture the causal position at which an externally started network read
   * is about to be issued. the token is opaque control-plane metadata for
   * externallyIssuedQueryFlight; feature code never reads or compares it. */
  captureReadCausality: (tables: readonly string[]) => QueryReadCausality
  ensure: (key: string, force?: boolean) => Promise<boolean>
  ensureQuery: <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    ...args: TArgs
  ) => Promise<boolean>
  refreshQuery: <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    ...args: TArgs
  ) => Promise<boolean>
  mountKey: (key: string) => () => void
  /** retain a registered value against cold-key eviction without making this
   * key a fetch owner. unlike mountKey, a pin never participates in
   * invalidation-triggered refetches; use it only when a paired mounted query
   * is the authoritative healing lane for the pinned value. */
  pinKey: (key: string) => () => void
  invalidateTables: (tables: readonly string[], exceptKey?: string) => void
  revalidateStaleMounted: () => void
  setSingleton: (name: string, value: unknown | null) => void
  setQueryValue: (key: string, value: unknown) => void
  restoreQueryEntries: (entries: Record<string, QueryEntry>) => void
  subscribeEvents: (listener: CacheEventListener) => () => void
}

export type DataCacheConfig = {
  tables: TableHelpers
  singletons?: readonly string[]
}

/** router-compatible stable argument encoding: name + JSON.stringify(args),
 * with plain-object keys sorted exactly like the solid router's hashKey. */
export function cacheQueryKey(name: string, args: readonly unknown[]): string {
  return name + JSON.stringify(args, (_, value: unknown) => {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return value
    const proto = Object.getPrototypeOf(value)
    if (proto && proto !== Object.prototype) return value
    const sorted: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value).sort()) sorted[key] = (value as Record<string, unknown>)[key]
    return sorted
  })
}

function cloneOps(ops: readonly CacheWriteOp[]): CacheWriteOp[] {
  return ops.map((op) => ({ ...op, data: op.data ? { ...op.data } : undefined }))
}

// confirmed rows replace by id. fields in this table are the exception: they
// are client-authored annotations that the server row does not carry. there
// are no such fields in the reference schema, but the merge contract has one
// explicit place for them instead of every caller inventing merge semantics.
const LOCAL_ONLY_FIELDS: Partial<Record<string, readonly string[]>> = {}

/** structural equality for the json-shaped rows/scalars that cross server
 * functions. object properties whose value is undefined are equivalent to
 * absent properties because reconcile deletes both forms. non-plain objects
 * are only equal by identity; app rows are plain serialized data. */
export function cacheValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const aArray = Array.isArray(a)
  const bArray = Array.isArray(b)
  if (aArray || bArray) {
    if (!aArray || !bArray || a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (!cacheValueEqual(a[index], b[index])) return false
    }
    return true
  }
  const aProto = Object.getPrototypeOf(a)
  const bProto = Object.getPrototypeOf(b)
  const aPlain = aProto === Object.prototype || aProto === null
  const bPlain = bProto === Object.prototype || bProto === null
  if (!aPlain || !bPlain || aProto !== bProto) return false
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined)
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  const bKeySet = new Set(bKeys)
  for (const key of aKeys) {
    if (!bKeySet.has(key) || !cacheValueEqual(aRecord[key], bRecord[key])) return false
  }
  return true
}

type RowMergeResult = {
  /** input keys this payload authoritatively covers, whether or not they changed. */
  covered: Set<string>
  /** keys whose confirmed row/delete/unconfirmed state actually changed. */
  changed: Set<string>
}

/** both sides plain containers of the same arrayness: the shape reconcile can
 * diff leaf-wise. scalar/mismatched/type-changing values replace wholesale —
 * there is no live container content to preserve across a shape change. */
function mergeableValuePair(current: unknown, incoming: unknown): boolean {
  if (!current || !incoming || typeof current !== 'object' || typeof incoming !== 'object') return false
  if (Array.isArray(current) || Array.isArray(incoming)) return Array.isArray(current) && Array.isArray(incoming)
  const currentProto = Object.getPrototypeOf(current)
  const incomingProto = Object.getPrototypeOf(incoming)
  const currentPlain = currentProto === Object.prototype || currentProto === null
  const incomingPlain = incomingProto === Object.prototype || incomingProto === null
  return currentPlain && incomingPlain
}

function writeQueryEntry(draft: DataCacheState, key: string, next: QueryEntry): void {
  const entry = draft.queries[key]
  if (!entry) {
    draft.queries[key] = next
    return
  }
  entry.status = next.status
  entry.updatedAt = next.updatedAt
  entry.error = next.error
}

function liveQuerySnapshot(state: DataCacheState, key: string): QueryEntry | undefined {
  return untrack(() => {
    const entry = state.queries[key]
    return entry ? { status: entry.status, updatedAt: entry.updatedAt, error: entry.error } : undefined
  })
}

/** cold-key eviction tuning, injectable for contract tests and dev probes.
 * the grace dwarfs ordinary query ttls on purpose: a key unmounted long
 * enough to evict would have refetched on its next mount anyway. ordinary
 * cold keys therefore evict completely; bounded shell/rolling pins are the
 * explicit exceptions that keep small stale-while-revalidate surfaces alive. */
export type CacheLifecycleOptions = {
  coldKeyGraceMs?: number
  maxColdKeys?: number
  evictionScanMs?: number
}

const COLD_KEY_GRACE_MS = 5 * 60_000
const MAX_COLD_KEYS = 200
const EVICTION_SCAN_MS = 60_000

function lifecycleOptions(options?: CacheLifecycleOptions): Required<CacheLifecycleOptions> {
  // dev-only probe override, set before cache creation (addInitScript or
  // console): eviction behavior is otherwise unobservable inside probe
  // timescales because the production grace is minutes. read defensively:
  // import.meta.env is a vite-ism other bundlers may not provide.
  let overrides: CacheLifecycleOptions | undefined
  const env = (import.meta as { env?: { DEV?: boolean } }).env
  if (!isServer && env?.DEV) {
    overrides = (globalThis as { __replicaCacheEviction?: CacheLifecycleOptions }).__replicaCacheEviction
  }
  return {
    coldKeyGraceMs: options?.coldKeyGraceMs ?? overrides?.coldKeyGraceMs ?? COLD_KEY_GRACE_MS,
    maxColdKeys: options?.maxColdKeys ?? overrides?.maxColdKeys ?? MAX_COLD_KEYS,
    evictionScanMs: options?.evictionScanMs ?? overrides?.evictionScanMs ?? EVICTION_SCAN_MS,
  }
}

export function createDataCache(
  initialUserId: string,
  cacheConfig: DataCacheConfig,
  options?: CacheLifecycleOptions,
): DataCache {
  const tables = cacheConfig.tables
  const tableNames = tables.tableNames
  const singletonNames = cacheConfig.singletons ?? []
  const lifecycle = lifecycleOptions(options)

  const emptyTables = () => Object.fromEntries(tableNames.map((table) => [table, {}])) as Record<string, Record<string, CacheRow>>
  const freshState = (): DataCacheState => ({
    tables: emptyTables(),
    pendingByTable: Object.fromEntries(tableNames.map((table) => [table, [] as PendingMutation[]])) as Record<string, PendingMutation[]>,
    unconfirmed: {},
    singletons: Object.fromEntries(singletonNames.map((name) => [name, null])) as Record<string, unknown | null>,
    values: {},
    queries: {},
  })

  const [state, setState] = createStore<DataCacheState>(freshState())
  let ownerId = initialUserId
  let generation = 0
  let mutationCounter = 0
  const inFlight = new Map<string, Promise<boolean>>()
  const queryDefinitions = new Map<string, CacheQueryDefinition<readonly unknown[], unknown>>()
  const queryRegistrations = new Map<string, { definition: CacheQueryDefinition<readonly unknown[], unknown>; args: readonly unknown[] }>()
  const invalidationVersions = new Map<string, number>()
  /** synchronous per-table causality watermarks. unlike the per-key versions
   * above they exist whether or not the later consumer key was registered at
   * invalidation time, which is what lets a read whose network issue happened
   * outside the registry prove where it causally started. these are control
   * plane facts, never render-facing state, so they advance before any store
   * write or refetch scheduling in invalidateTables. */
  const tableInvalidationVersions = new Map<string, number>()
  /** invalidation version satisfied by the newest accepted fresh answer for
   * each key. an overlapping authoritative answer (for example a bootstrap's
   * exact home windows) can therefore retire a redundant in-flight read without
   * weakening invalidations that happen after that answer. */
  const freshVersions = new Map<string, number>()
  /** non-reactive completion timestamps for those same accepted answers. solid
   * store writes can remain batched for a few milliseconds after a fetch
   * continuation runs; freshness checks are correctness/control-flow logic, so
   * they cannot wait for the render-facing query entry to flush. */
  const freshUpdatedAts = new Map<string, number>()
  /** causality accepted with each fresh answer. persisted entries deliberately
   * have no token: they may satisfy ttl freshness, but they cannot retire a
   * read invalidated by live-session writes they never observed. */
  const freshCausalities = new Map<string, QueryReadCausality>()
  const mountedKeys = new Map<string, number>()
  /** eviction-only retention for values healed by a paired mounted query.
   * pins deliberately do not make invalidateTables treat the key as mounted:
   * the sibling window's payload owns refetching and rewriting the scalar. */
  const pinnedKeys = new Map<string, number>()
  const keyIsRetained = (key: string) => (mountedKeys.get(key) ?? 0) > 0
    || (pinnedKeys.get(key) ?? 0) > 0
    || Boolean(queryRegistrations.get(key)?.definition.retainWhenCold)
  /** when each unmounted key last had any session use: the moment its mount
   * count reached zero, or the registration/restore time of a key never
   * mounted at all. this is the cold-key eviction ordering — every registered
   * unmounted key carries an entry here, so the population the scan walks is
   * exactly the population eviction can free. */
  const coldSince = new Map<string, number>()
  let evictionTimer: ReturnType<typeof setTimeout> | null = null
  const eventListeners = new Set<CacheEventListener>()
  /** lazily-created per-table snapshot memos. creation must not happen inside
   * a consumer computation — the memo would be owned and disposed with it,
   * defeating the cross-consumer dedupe — so memos are created unowned like
   * the write lane. bounded at one per cache table for the cache's lifetime;
   * tables nobody reads never compute at all. */
  const snapshotMemos = new Map<string, () => TableSnapshot>()
  const tableSnapshot = (table: string): TableSnapshot => {
    if (!snapshotMemos.has(table)) {
      runWithOwner(null, () => {
        snapshotMemos.set(table, createMemo(() => tables.computeTableSnapshot(
          state.tables[table],
          state.pendingByTable[table],
          state.unconfirmed[table],
          table,
          ownerId,
        )))
      })
    }
    return snapshotMemos.get(table)!()
  }

  const cloneForEvent = <T,>(value: T): T => {
    if (value === undefined || value === null) return value
    return JSON.parse(JSON.stringify(value)) as T
  }

  const emit = (event: CacheEvent) => {
    for (const listener of eventListeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[solid-strata] event listener failed', error)
      }
    }
  }

  const emitQueryEntry = (key: string, entry: QueryEntry) => {
    // the entry travels with the emit: store writes fold at flush time, so
    // re-reading state in this tick would serve the pre-write entry — nothing
    // at all for a first write — and the event would contradict the write it
    // announces.
    emit({ type: 'query', key, entry: { ...entry } })
  }

  const write = (update: (draft: DataCacheState) => void) => {
    // the cache is session infrastructure shared by imperative lanes. writes
    // must not become owned by whichever effect, preload, or async continuation
    // happened to trigger them.
    runWithOwner(null, () => {
      setState((draft) => {
        update(draft as DataCacheState)
      })
    })
  }

  /** cold-key eviction. per-key lifecycle state (registration, version
   * watermarks, query entry, scalar/window value) is dead weight once nobody
   * mounts the key: the entry can never be invalidated, rebased, or refetched
   * while unmounted, yet invalidation and the commit rebase scan walk every
   * registration on each write — letting dead keys accumulate makes the write
   * hot path scale with total keys ever seen instead of keys in use.
   *
   * eviction drops the whole per-key state atomically, and that atomicity is
   * the correctness argument for ordinary evictable keys:
   * - the freshness claim (freshVersions/freshUpdatedAts/query entry) dies
   *   together with the registration, so missing later invalidations cannot
   *   serve stale truth — an evicted key claims nothing, and a remount
   *   re-registers and refetches instead of reviving a pre-invalidation answer.
   * - the cached value dies in the same batch, so the commit-time count
   *   rebase can never skip a key whose scalar later resurfaces as continuous
   *   truth. a remounted key derives from exact server truth or nothing.
   * - bounded shell/rolling pins may explicitly opt out of eviction;
   *   those keys keep their registrations, so invalidation and count rebases
   *   continue to reach them and their persisted values are lawful SWR truth.
   * - mounted keys are exempt by construction (their coldness entry is
   *   cleared at mount and re-checked here), and in-flight keys are exempt
   *   because flight completion reads invalidationVersions to decide whether
   *   its answer may retire; deleting that watermark mid-flight would make a
   *   valid answer look invalidated. */
  const runColdKeyScan = () => {
    evictionTimer = null
    if (!coldSince.size) return
    const now = Date.now()
    const entries = [...coldSince.entries()].sort((a, b) => a[1] - b[1])
    // newest-first pass protects the warmest cold keys up to the cap; every
    // grace-expired key evicts regardless, and the oldest within-grace keys
    // evict when the cold population overflows. the cap is the pathological
    // backstop (mass preloading), the grace is the ordinary path.
    const evict: string[] = []
    let survivors = 0
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, since] = entries[index]!
      const expired = now - since >= lifecycle.coldKeyGraceMs
      if (!expired && survivors < lifecycle.maxColdKeys) {
        survivors += 1
        continue
      }
      evict.push(key)
    }
    const dropped: string[] = []
    for (const key of evict) {
      // re-verify at execution: the scan snapshot predates whatever mounts or
      // flights landed since. a remounted key is warm regardless of its
      // coldness entry; an in-flight key keeps its watermark continuity.
      if (keyIsRetained(key)) {
        coldSince.delete(key)
        continue
      }
      if (inFlight.has(key)) continue
      queryRegistrations.delete(key)
      invalidationVersions.delete(key)
      freshVersions.delete(key)
      freshUpdatedAts.delete(key)
      freshCausalities.delete(key)
      coldSince.delete(key)
      dropped.push(key)
    }
    if (dropped.length) {
      write((draft) => {
        for (const key of dropped) {
          delete draft.queries[key]
          delete draft.values[key]
        }
      })
    }
    if (coldSince.size) scheduleColdKeyScan()
  }

  function scheduleColdKeyScan() {
    // the server render never mounts keys, so nothing ever goes cold there —
    // but a registration path running server-side must still not start a
    // timer chain that pins the per-request cache object past the response.
    if (isServer || evictionTimer !== null || !coldSince.size) return
    evictionTimer = setTimeout(runColdKeyScan, lifecycle.evictionScanMs)
  }

  function noteKeyCold(key: string, at = Date.now()) {
    if (!key || keyIsRetained(key)) return
    // first-coldness wins: re-registration of an already cold key neither
    // extends nor shortens its countdown. grace dwarfs every ttl, so the
    // distinction is invisible to freshness either way.
    if (!coldSince.has(key)) coldSince.set(key, at)
    scheduleColdKeyScan()
  }

  const captureReadCausality = (causalityTables: readonly string[]): QueryReadCausality => {
    const tableVersions: Partial<Record<string, number>> = {}
    for (const table of causalityTables) tableVersions[table] = tableInvalidationVersions.get(table) ?? 0
    return { generation, tableVersions }
  }

  const readCausalityCurrent = (causality: QueryReadCausality, causalityTables: readonly string[]): boolean => {
    if (causality.generation !== generation) return false
    for (const table of causalityTables) {
      if ((tableInvalidationVersions.get(table) ?? 0) !== (causality.tableVersions[table] ?? 0)) return false
    }
    return true
  }

  const invalidateTables = (invalidate: readonly string[], exceptKey?: string) => {
    if (!invalidate.length) return
    const tableSet = new Set(invalidate)
    // the causality watermark is the synchronous truth boundary itself. it
    // must move before any overlapping read continuation or corrective
    // refetch can run, and it deliberately does not depend on the reactive
    // store producer having flushed.
    for (const table of tableSet) {
      tableInvalidationVersions.set(table, (tableInvalidationVersions.get(table) ?? 0) + 1)
    }
    const refetch: string[] = []
    write((draft) => {
      for (const [key, registration] of queryRegistrations) {
        if (key === exceptKey) continue
        if (!registration.definition.tables.some((table) => tableSet.has(table))) continue
        invalidationVersions.set(key, (invalidationVersions.get(key) ?? 0) + 1)
        const entry = draft.queries[key]
        if (entry && (entry.status === 'fresh' || entry.status === 'stale')) entry.status = 'stale'
        if ((mountedKeys.get(key) ?? 0) > 0 && !inFlight.has(key)) refetch.push(key)
      }
    })
    for (const key of refetch) {
      const registration = queryRegistrations.get(key)
      if (!registration) continue
      // already-loading keys dedupe onto their current flight; its completion
      // observes the invalidation version and starts the corrective read.
      setTimeout(() => void ensureRegistered(key, registration, false), 0)
    }
  }

  /** leaf-wise application of user-authored op data onto an existing draft
   * row. assigns leaves instead of replacing the container so only readers of
   * the touched fields re-run and the row object keeps its identity.
   * undefined means absent on the wire, never an instruction to clear. */
  function mergeOpLeaves(target: CacheRow, patch: Record<string, unknown>): void {
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue
      target[field] = value
    }
  }

  function writeIncomingRow(tableRows: Record<string, CacheRow>, key: string, incoming: CacheRow): void {
    const existing = tableRows[key]
    if (!existing) {
      tableRows[key] = incoming
      return
    }
    // server rows are whole-row snapshots. reconcile diffs them into the
    // existing draft leaf-wise, which is the whole reactivity contract:
    // consumers read live store rows directly, so only readers of the leaves
    // that actually moved may re-run, the row's object identity must survive
    // the write (keyed list DOM, memo identity comparisons), and the store
    // never sees a mostly-identical container replacement
    // (IMMUTABLE_UPDATE_IN_STORE). unchanged rows never reach this write at
    // all because rowsForDraft compares content first.
    untrack(() => reconcile(incoming)(existing))
  }

  function activeUncachedDeleteEvidence(
    draft: DataCacheState,
    table: string,
    key: string,
  ): PendingMutation['deleteEvidence'][string] | null {
    const evidenceKey = `${table}:${key}`
    for (const pendingMutation of draft.pendingByTable[table]) {
      const evidence = pendingMutation.deleteEvidence[evidenceKey]
      if (evidence?.uncached && !evidence.consumed) return evidence
    }
    return null
  }

  function hasActiveUncachedDeleteEvidence(draft: DataCacheState, table: string, key: string): boolean {
    return Boolean(activeUncachedDeleteEvidence(draft, table, key))
  }

  function rowsForDraft(
    table: string,
    rows: readonly CacheRow[],
    meta: MergeMeta | undefined,
    draft: DataCacheState,
  ): RowMergeResult {
    const covered = new Set<string>()
    const changed = new Set<string>()
    const tableRows = draft.tables[table]
    // deletions apply before rows: rows are the payload's final state and win
    // any collision, mirroring the commit path's server-ordering contract.
    for (const deleted of meta?.deletedKeys ?? []) {
      let stateChanged = false
      if (Object.prototype.hasOwnProperty.call(tableRows, deleted)) {
        delete tableRows[deleted]
        stateChanged = true
      }
      const unconfirmed = draft.unconfirmed[table]
      if (unconfirmed && Object.prototype.hasOwnProperty.call(unconfirmed, deleted)) {
        delete unconfirmed[deleted]
        stateChanged = true
      }
      if (stateChanged) changed.add(deleted)
    }
    for (const input of rows) {
      const key = tables.keyForRow(table, input)
      if (!key) continue
      covered.add(key)
      const unconfirmed = draft.unconfirmed[table]?.[key]
      // a true create seed owns its key until its own write settles, but a
      // delete-backed recreate seed is only the post-image of a server row the
      // DELETE proved. when authoritative revalidation carries that row, it is
      // confirmed pre-image truth: merge it under the pending overlay and mark
      // the seed as having a base row instead of hiding the server row behind
      // optimistic truth.
      const evidenceBackedRecreate = Boolean(
        unconfirmed && !meta?.overwriteUnconfirmed && hasActiveUncachedDeleteEvidence(draft, table, key),
      )
      if (unconfirmed && !meta?.overwriteUnconfirmed && !evidenceBackedRecreate) continue
      const incoming: CacheRow = { ...input }
      if (!incoming.id) incoming.id = key
      const existing = tableRows[key]
      if (existing) {
        for (const field of LOCAL_ONLY_FIELDS[table] ?? []) {
          if (incoming[field] === undefined && existing[field] !== undefined) incoming[field] = existing[field]
        }
      }
      // compare the whole serialized row before writing and skip
      // content-identical echoes outright: the merge layer needs the change
      // fact for invalidation, and byte-identical overlapping answers must not
      // turn over row identity (keyed list DOM) nor retrigger dependent reads.
      const rowChanged = !existing || !cacheValueEqual(existing, incoming)
      if (rowChanged) writeIncomingRow(tableRows, key, incoming)
      let stateChanged = rowChanged
      if (evidenceBackedRecreate && unconfirmed && !unconfirmed.hadBase) {
        unconfirmed.hadBase = true
        stateChanged = true
      }
      if (meta?.overwriteUnconfirmed && unconfirmed) {
        delete draft.unconfirmed[table]![key]
        stateChanged = true
      }
      if (stateChanged) changed.add(key)
    }
    if (meta?.removeMissing) {
      const present = new Set(rows.map((row) => tables.keyForRow(table, row)).filter(Boolean))
      for (const key of meta.presentKeys ?? []) present.add(key)
      for (const [key, row] of Object.entries(tableRows)) {
        if (present.has(key) || draft.unconfirmed[table]?.[key]) continue
        if (!meta.removeMissing(key, row)) continue
        delete tableRows[key]
        changed.add(key)
      }
    }
    return { covered, changed }
  }

  const mergeRows = (table: string, rows: readonly CacheRow[], meta?: MergeMeta): boolean => {
    let changed = 0
    write((draft) => {
      changed = rowsForDraft(table, rows, meta, draft).changed.size
    })
    // only a real confirmed-truth transition may invalidate dependent reads.
    // byte-identical overlapping answers are consistency evidence, not a new
    // version of the table; treating them as change is what made bootstrap and
    // the domain windows refetch one another forever.
    if (changed && !meta?.skipInvalidation) invalidateTables([table], meta?.sourceKey)
    if (changed) {
      const eventMeta = meta ? cloneForEvent({ ...meta, removeMissing: undefined, presentKeys: undefined }) as Omit<MergeMeta, 'removeMissing' | 'presentKeys'> : undefined
      emit({ type: 'merge', table, rows: cloneForEvent([...rows]), meta: eventMeta })
    }
    return changed > 0
  }

  const ingestRows = (table: string, rows: readonly CacheRow[], meta?: MergeMeta): boolean => {
    return mergeRows(table, rows, meta)
  }

  const removePending = (draft: DataCacheState, mutationId: string, pendingTables: readonly string[]) => {
    for (const table of pendingTables) {
      const bucket = draft.pendingByTable[table]
      const index = bucket.findIndex((mutation) => mutation.id === mutationId)
      if (index >= 0) bucket.splice(index, 1)
    }
  }

  const cleanupConfirmation = (draft: DataCacheState, table: string, key: string) => {
    const bucket = draft.unconfirmed[table]
    if (!bucket) return
    delete bucket[key]
    if (!Object.keys(bucket).length) delete draft.unconfirmed[table]
  }

  const beginMutation = (ops: readonly CacheWriteOp[], mutationOptions?: { optimistic?: boolean }) => {
    const optimistic = mutationOptions?.optimistic !== false
    const mutationOps = cloneOps(ops)
    const id = `m${++mutationCounter}`
    const seeds: Array<{ table: string; key: string }> = []
    const seenSeeds = new Set<string>()
    // one mutation object shared across every bucket its ops touch. bucket
    // membership is computed once here: commit and rollback must remove the
    // mutation from exactly the same buckets, and ops never change in flight.
    const pendingTables: string[] = []
    for (const op of mutationOps) {
      if (tables.isTable(op.table) && !pendingTables.includes(op.table)) pendingTables.push(op.table)
    }
    write((draft) => {
      // capture delete evidence at the op's causal position, before this
      // mutation's create seeds are materialized below. a DELETE that precedes
      // a same-key PUT proves an uncached server row even though the PUT seed
      // will physically occupy draft.tables for the rest of the flight; a
      // DELETE after such a PUT (or after an earlier flight's seed) only
      // deletes unconfirmed local truth and carries no pre-image evidence.
      const deleteEvidence: PendingMutation['deleteEvidence'] = {}
      // uncached-delete evidence is causal knowledge about the key, not a
      // write effect owned by the mutation that happened to observe it first.
      // carry an unconsumed proof into every later overlapping flight while it
      // is still active. otherwise rolling back that first delete (which means
      // its server write never happened, not that the row never existed) would
      // silently reclassify a still-pending delete/recreate as a create-only
      // seed and the count would regain a row the remaining overlay removes.
      for (const op of mutationOps) {
        if (!tables.isTable(op.table)) continue
        const key = tables.keyForOp(op.table, op, ownerId)
        if (!key) continue
        const evidenceKey = `${op.table}:${key}`
        const inherited = activeUncachedDeleteEvidence(draft, op.table, key)
        if (inherited) deleteEvidence[evidenceKey] = { ...inherited, facts: { ...inherited.facts }, consumed: false }
      }
      const createdInBatch = new Set<string>()
      const pendingVisibilityMemo = new Map<string, boolean>()
      const visibleFromEarlierPending = (table: string, key: string): boolean => {
        const evidenceKey = `${table}:${key}`
        const memoized = pendingVisibilityMemo.get(evidenceKey)
        if (memoized !== undefined) return memoized
        let visible = false
        for (const pendingMutation of draft.pendingByTable[table]) {
          for (const pendingOp of pendingMutation.ops) {
            if (pendingOp.table !== table || tables.keyForOp(table, pendingOp, ownerId) !== key) continue
            if (pendingOp.op === 'PUT') visible = true
            else if (pendingOp.op === 'DELETE') visible = false
          }
        }
        pendingVisibilityMemo.set(evidenceKey, visible)
        return visible
      }
      for (const op of mutationOps) {
        if (!tables.isTable(op.table)) continue
        const key = tables.keyForOp(op.table, op, ownerId)
        if (!key) continue
        const evidenceKey = `${op.table}:${key}`
        if (op.op === 'PUT') {
          if (!draft.tables[op.table][key]) createdInBatch.add(evidenceKey)
          continue
        }
        if (op.op !== 'DELETE') continue
        const uncached = !draft.tables[op.table][key] && !createdInBatch.has(evidenceKey) && !visibleFromEarlierPending(op.table, key)
        const existingEvidence = deleteEvidence[evidenceKey]
        if (existingEvidence) {
          existingEvidence.uncached = existingEvidence.uncached || uncached
          for (const [field, value] of Object.entries(tables.factHints(op.table, op.data))) {
            if (existingEvidence.facts[field] === undefined) existingEvidence.facts[field] = value
          }
        } else {
          deleteEvidence[evidenceKey] = {
            uncached,
            consumed: false,
            facts: tables.factHints(op.table, op.data),
          }
        }
      }
      const pending: PendingMutation = {
        id,
        ops: mutationOps,
        startedAt: Date.now(),
        status: 'flight',
        deleteEvidence,
        ...(optimistic ? {} : { optimistic: false as const }),
      }
      for (const table of pendingTables) {
        draft.pendingByTable[table].push(pending)
      }
      // create seeds materialize only for optimistic writes. an awaited write
      // has no visible post-image yet, so there is no seed row to render, no
      // row to mark, nothing for rollback to remove, and nothing for the
      // commit path to replace — its authoritative ingestion is seed-agnostic.
      // the mutation still rides the buckets above: delete-evidence capture,
      // cross-mutation inheritance, key-wide consumption at commit, and
      // removePending are causal bookkeeping that must behave identically
      // whether or not the write was ever visible.
      if (optimistic) {
        for (const op of mutationOps) {
          if (op.op !== 'PUT' || !tables.isTable(op.table)) continue
          const key = tables.keyForOp(op.table, op, ownerId)
          if (!key) continue
          const seedId = `${op.table}:${key}`
          if (seenSeeds.has(seedId)) continue
          seenSeeds.add(seedId)
          seeds.push({ table: op.table, key })
          const existing = draft.tables[op.table][key]
          const bucket = draft.unconfirmed[op.table] ?? {}
          if (!draft.unconfirmed[op.table]) draft.unconfirmed[op.table] = bucket
          const marker = bucket[key]
          if (marker) {
            if (!marker.mutationIds.includes(id)) marker.mutationIds.push(id)
          } else if (!existing) {
            const materialized = tables.materializeOpRow(op.table, op, ownerId)
            if (materialized) {
              draft.tables[op.table][key] = materialized
              bucket[key] = { mutationIds: [id], hadBase: false }
            }
          }
        }
      }
    })

    return {
      id,
      commit: (result?: CacheMutationResult) => {
        const touchedTables = new Set<string>()
        const rebasedValues: Record<string, unknown> = {}
        const affectedOps: Array<{ table: string; op: CacheWriteOp; key: string }> = []
        for (const op of mutationOps) {
          if (!tables.isTable(op.table)) continue
          const key = tables.keyForOp(op.table, op, ownerId)
          if (key) affectedOps.push({ table: op.table, op, key })
        }
        // post-batch truth for the commit fan-out, captured inside the write.
        // store writes fold at flush time, so state reads after the write call
        // still serve pre-batch truth in this tick: a row the batch deleted
        // reads as present, and the fan-out's rows-win filter would then drop
        // the delete entry — sibling tabs would ingest the deleted row as live
        // truth and never learn about the deletion. the draft inside the batch
        // is the only correct post-batch read there is in this tick.
        const capturedFinals: Array<{ table: string; key: string; row: CacheRow | null }> = []
        write((draft) => {
          // write-scope facts must be captured before rows move: authoritative
          // rows replace create seeds and delete rows in this same batch, while
          // count-style scalars need the before/after membership transition to
          // fold the exact same delta into confirmed truth before the overlay lifts.
          type WriteTarget = {
            table: string
            key: string
            op: 'PUT' | 'PATCH' | 'DELETE'
            serverReported: boolean
            hints: Record<string, unknown>
            uncachedDeleteEvidence: boolean
          }
          const targets: WriteTarget[] = []
          const seenTargets = new Set<string>()
          const activeEvidenceMemo = new Map<string, PendingMutation['deleteEvidence'][string] | null>()
          const activeUncachedEvidence = (table: string, key: string): PendingMutation['deleteEvidence'][string] | null => {
            const evidenceKey = `${table}:${key}`
            if (activeEvidenceMemo.has(evidenceKey)) return activeEvidenceMemo.get(evidenceKey) ?? null
            let active: PendingMutation['deleteEvidence'][string] | null = null
            for (const pendingMutation of draft.pendingByTable[table]) {
              const evidence = pendingMutation.deleteEvidence[evidenceKey]
              if (evidence?.uncached && !evidence.consumed) {
                active = evidence
                break
              }
            }
            activeEvidenceMemo.set(evidenceKey, active)
            return active
          }
          const addTarget = (table: string, key: string | null, op: 'PUT' | 'PATCH' | 'DELETE', serverReported: boolean, factHints: Record<string, unknown>) => {
            if (!key) return
            const dedupe = `${table}:${key}`
            if (seenTargets.has(dedupe)) return
            seenTargets.add(dedupe)
            const evidence = activeUncachedEvidence(table, key)
            const hints: Record<string, unknown> = {}
            for (const field of cacheConfig.tables.config[table]?.membershipFields ?? []) {
              // a server-only deleted entry is proof the cascade endpoint saw
              // the row before deleting it. pending evidence is keyed, not
              // op-type-scoped: when a recreate commits before its causally
              // preceding delete, that evidence is still the only local proof
              // the PUT was an upsert of an uncached row rather than a create.
              if (!serverReported && evidence && evidence.facts[field] !== undefined) hints[field] = evidence.facts[field]
              else if (factHints[field] !== undefined) hints[field] = factHints[field]
            }
            targets.push({
              table,
              key,
              op,
              serverReported,
              hints,
              uncachedDeleteEvidence: serverReported || Boolean(evidence),
            })
          }
          const mutationOpsByKey = new Map<string, CacheWriteOp[]>()
          for (const op of mutationOps) {
            if (!tables.isTable(op.table)) continue
            const key = tables.keyForOp(op.table, op, ownerId)
            if (!key) continue
            const bucketKey = `${op.table}:${key}`
            const bucket = mutationOpsByKey.get(bucketKey) ?? []
            bucket.push(op)
            mutationOpsByKey.set(bucketKey, bucket)
            addTarget(op.table, key, op.op, false, tables.factHints(op.table, op.data))
          }
          for (const deleted of result?.deleted ?? []) {
            if (!tables.isTable(deleted.table)) continue
            addTarget(deleted.table, tables.deleteKeyFor(deleted.table, deleted.id, ownerId), 'DELETE', true, tables.factHints(deleted.table, deleted.hints))
          }
          for (const [tableName, rows] of Object.entries(result?.rows ?? {})) {
            if (!tables.isTable(tableName) || !rows) continue
            for (const row of rows) {
              addTarget(tableName, tables.keyForRow(tableName, row), 'PUT', false, tables.factHints(tableName, row as Record<string, unknown>))
            }
          }
          const beforeFacts = new Map<string, { facts: Record<string, unknown>; row?: CacheRow; baseExisted: boolean }>()
          for (const target of targets) {
            const marker = draft.unconfirmed[target.table]?.[target.key]
            const row = draft.tables[target.table][target.key]
            const baseExisted = Boolean(row) && Boolean(marker ? marker.hadBase : true)
            const facts: Record<string, unknown> = {}
            for (const field of cacheConfig.tables.config[target.table]?.membershipFields ?? []) {
              // confirmed rows are leaf-merged in place, so the before-image
              // must be captured before rows move — but as leaf reads, not row
              // copies: reading a proxy row's leaves is ~40x cheaper than
              // detaching the row, and count continuity consumes no other leaf.
              // a seed's facts are post-image truth and must never mask the
              // DELETE evidence's pre-image facts in a delete/recreate chain.
              if (baseExisted && row && row[field] !== undefined) facts[field] = row[field]
            }
            beforeFacts.set(`${target.table}:${target.key}`, {
              facts,
              row: baseExisted && row ? tables.membershipFactsForRow(target.table, row) : undefined,
              baseExisted,
            })
          }
          // authoritative deletions land before authoritative rows: the
          // server's rows list is the post-batch final state, so a row the
          // batch deleted and then recreated (an ordered delete+put of one
          // key) is reported in BOTH lists and must end confirmed-present.
          // applying rows first would let the stale deletion erase final
          // truth; applying deletions first makes rows the winner, matching
          // the server exactly.
          const coveredDeleted = new Map<string, Set<string>>()
          for (const deleted of result?.deleted ?? []) {
            if (!tables.isTable(deleted.table)) continue
            const key = tables.deleteKeyFor(deleted.table, deleted.id, ownerId)
            const bucket = coveredDeleted.get(deleted.table) ?? new Set<string>()
            if (!coveredDeleted.has(deleted.table)) coveredDeleted.set(deleted.table, bucket)
            bucket.add(key)
            delete draft.tables[deleted.table][key]
            cleanupConfirmation(draft, deleted.table, key)
            touchedTables.add(deleted.table)
          }
          const covered = new Map<string, Set<string>>()
          for (const [tableName, rows] of Object.entries(result?.rows ?? {})) {
            if (!tables.isTable(tableName) || !rows) continue
            const keys = rowsForDraft(tableName, rows, { overwriteUnconfirmed: true }, draft)
            covered.set(tableName, keys.covered)
            touchedTables.add(tableName)
          }
          for (const op of mutationOps) {
            if (!tables.isTable(op.table)) continue
            const key = tables.keyForOp(op.table, op, ownerId)
            if (!key) continue
            touchedTables.add(op.table)
            // the authoritative lists are final post-batch state for every
            // key they name. re-applying the op on top would re-delete a
            // recreated row or resurrect a deleted one, so op semantics are
            // the fallback only for keys the response did not cover.
            const authoritativelyCovered = covered.get(op.table)?.has(key) || coveredDeleted.get(op.table)?.has(key)
            if (!authoritativelyCovered) {
              if (op.op === 'DELETE') {
                delete draft.tables[op.table][key]
                cleanupConfirmation(draft, op.table, key)
              } else if (op.op === 'PUT') {
                const materialized = tables.materializeOpRow(op.table, op, ownerId)
                if (materialized) {
                  const target = draft.tables[op.table][key]
                  if (target) mergeOpLeaves(target, materialized)
                  else draft.tables[op.table][key] = materialized
                }
              } else if (op.op === 'PATCH' && draft.tables[op.table][key]) {
                mergeOpLeaves(draft.tables[op.table][key]!, op.data ?? {})
              }
            }
            // only a PUT in this mutation can confirm a create seed: PATCH and
            // DELETE commit coverage says nothing about a row another in-flight
            // PUT materialized locally. clearing the marker here would turn that
            // still-unconfirmed seed into base truth when the non-create flight
            // commits first (out-of-order commit of overlapping operations).
            if (op.op === 'PUT') cleanupConfirmation(draft, op.table, key)
          }
          const membershipFieldsFor = (table: string) => cacheConfig.tables.config[table]?.membershipFields ?? []
          const replayFor = (table: string, input: { beforeExists: boolean; before: Record<string, unknown>; ops: readonly Pick<CacheWriteOp, 'op' | 'data'>[] }) => {
            const fields = membershipFieldsFor(table)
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
          const committedWrites: CommittedWrite[] = targets.map((target) => {
            const before = beforeFacts.get(`${target.table}:${target.key}`)
            const afterRow = draft.tables[target.table][target.key]
            const afterMarker = draft.unconfirmed[target.table]?.[target.key]
            const afterConfirmed = Boolean(afterRow) && Boolean(afterMarker ? afterMarker.hadBase : true)
            const mutationTargetOps = mutationOpsByKey.get(`${target.table}:${target.key}`) ?? []
            const beforeComposed: Record<string, unknown> = {}
            for (const field of membershipFieldsFor(target.table)) {
              beforeComposed[field] = before?.facts[field] !== undefined ? before.facts[field] : target.hints[field]
            }
            const replay = replayFor(target.table, {
              beforeExists: Boolean(before?.baseExisted) || target.uncachedDeleteEvidence,
              before: beforeComposed,
              ops: mutationTargetOps.length
                ? mutationTargetOps
                : [{ op: target.op, data: target.hints }],
            })
            const afterComposed: Record<string, unknown> = {}
            for (const field of membershipFieldsFor(target.table)) {
              afterComposed[field] = afterConfirmed && afterRow && afterRow[field] !== undefined ? afterRow[field] : replay.facts[field]
            }
            return {
              table: target.table,
              key: target.key,
              op: target.op,
              serverReported: target.serverReported,
              uncachedDeleteEvidence: target.uncachedDeleteEvidence,
              baseExisted: before?.baseExisted ?? false,
              beforeExists: Boolean(before?.baseExisted) || target.uncachedDeleteEvidence,
              afterExists: replay.exists,
              before: beforeComposed,
              after: afterComposed,
              beforeRow: before?.row,
              afterRow: afterConfirmed && afterRow ? tables.membershipFactsForRow(target.table, afterRow) : undefined,
            }
          })
          // one key names one server-side row lineage for the purpose of delete
          // evidence. once any DELETE for that key commits, every still-pending
          // duplicate is a no-op against the post-delete truth, not proof of a
          // second uncached row: consume the evidence key-wide before the
          // overlay recomputes. committedWrites above already captured this
          // flight's pre-consumption facts, so the first delete still rebases.
          // scan the wire ops rather than the deduped transition targets: in an
          // ordered PUT-then-DELETE batch the PUT owns the key's single rebase
          // target, but the DELETE still committed server-side and must retire
          // the lineage evidence for every overlapping flight.
          const committedDeleteKeys = new Map<string, Set<string>>()
          const addCommittedDeleteKey = (table: string, key: string | null) => {
            if (!key) return
            const keys = committedDeleteKeys.get(table) ?? new Set<string>()
            if (!committedDeleteKeys.has(table)) committedDeleteKeys.set(table, keys)
            keys.add(key)
          }
          for (const op of mutationOps) {
            if (op.op === 'DELETE' && tables.isTable(op.table)) addCommittedDeleteKey(op.table, tables.keyForOp(op.table, op, ownerId))
          }
          for (const deleted of result?.deleted ?? []) {
            if (tables.isTable(deleted.table)) addCommittedDeleteKey(deleted.table, tables.deleteKeyFor(deleted.table, deleted.id, ownerId))
          }
          for (const [table, keys] of committedDeleteKeys) {
            for (const pendingMutation of draft.pendingByTable[table]) {
              for (const key of keys) {
                const evidence = pendingMutation.deleteEvidence[`${table}:${key}`]
                if (evidence) evidence.consumed = true
              }
            }
          }
          // a committed write whose row ends confirmed-present improves the
          // pre-image facts still-pending overlapping mutations carry: their
          // evidence was captured when nothing local could say what the row
          // was, and the now-confirmed row is strictly better evidence for the
          // same lineage.
          for (const committedWrite of committedWrites) {
            if (!committedWrite.afterExists) continue
            const evidenceKey = `${committedWrite.table}:${committedWrite.key}`
            for (const pendingMutation of draft.pendingByTable[committedWrite.table]) {
              const evidence = pendingMutation.deleteEvidence[evidenceKey]
              if (!evidence?.uncached || evidence.consumed) continue
              for (const [field, value] of Object.entries(committedWrite.after)) {
                if (value !== undefined) evidence.facts[field] = value
              }
            }
          }
          removePending(draft, id, pendingTables)
          if (committedWrites.length) {
            for (const [key, registration] of queryRegistrations) {
              const adjust = registration.definition.adjustForCommittedWrites
              if (!adjust) continue
              const current = draft.values[key]
              if (current === undefined) continue
              const next = adjust(current, committedWrites, registration.args, draft)
              if (next !== undefined && next !== current && !cacheValueEqual(current, next)) {
                if (mergeableValuePair(current, next)) untrack(() => reconcile(next as Record<string, unknown>)(current as Record<string, unknown>))
                else draft.values[key] = next
                rebasedValues[key] = Array.isArray(next) ? [...next] : next
              }
            }
          }
          const seenFinals = new Set<string>()
          for (const affected of affectedOps) {
            const dedupe = `${affected.table}:${affected.key}`
            if (seenFinals.has(dedupe)) continue
            seenFinals.add(dedupe)
            const row = draft.tables[affected.table][affected.key]
            capturedFinals.push({ table: affected.table, key: affected.key, row: row ? cloneForEvent(row) : null })
          }
        })
        invalidateTables([...touchedTables])

        const eventRows: Partial<Record<string, CacheRow[]>> = {}
        const eventDeleted: Partial<Record<string, string[]>> = {}
        const addEventRow = (table: string, row: CacheRow | undefined) => {
          if (!row) return
          const key = tables.keyForRow(table, row)
          if (!key) return
          const rows = eventRows[table] ?? []
          if (!rows.some((existing) => tables.keyForRow(table, existing) === key)) rows.push(cloneForEvent({ ...row }))
          eventRows[table] = rows
        }
        const addEventDelete = (table: string, key: string) => {
          const keys = eventDeleted[table] ?? []
          if (!keys.includes(key)) keys.push(key)
          eventDeleted[table] = keys
        }
        for (const [tableName, rows] of Object.entries(result?.rows ?? {})) {
          if (!tables.isTable(tableName) || !rows) continue
          for (const row of rows) addEventRow(tableName, row)
        }
        for (const deleted of result?.deleted ?? []) {
          if (tables.isTable(deleted.table)) addEventDelete(deleted.table, tables.deleteKeyFor(deleted.table, deleted.id, ownerId))
        }
        for (const captured of capturedFinals) {
          if (captured.row) {
            const rows = eventRows[captured.table] ?? []
            if (!rows.some((existing) => tables.keyForRow(captured.table, existing) === captured.key)) rows.push(captured.row)
            eventRows[captured.table] = rows
          } else {
            addEventDelete(captured.table, captured.key)
          }
        }
        for (const [table, rows] of Object.entries(eventRows) as [string, CacheRow[]][]) {
          const deletedKeys = eventDeleted[table]
          if (!deletedKeys?.length) continue
          const rowKeys = new Set(rows.map((row) => tables.keyForRow(table, row)).filter(Boolean))
          const filtered = deletedKeys.filter((key) => !rowKeys.has(key))
          if (filtered.length) eventDeleted[table] = filtered
          else delete eventDeleted[table]
        }
        if (touchedTables.size) {
          emit({
            type: 'mutationCommit',
            mutation: {
              tables: [...touchedTables],
              rows: eventRows,
              deletedKeys: eventDeleted,
              values: Object.keys(rebasedValues).length ? rebasedValues : undefined,
            },
          })
        }
      },
      rollback: () => {
        const touchedTables = new Set<string>()
        write((draft) => {
          for (const op of mutationOps) if (tables.isTable(op.table)) touchedTables.add(op.table)
          for (const seed of seeds.reverse()) {
            const bucket = draft.unconfirmed[seed.table]
            const marker = bucket?.[seed.key]
            if (!bucket || !marker) continue
            marker.mutationIds = marker.mutationIds.filter((mutationId) => mutationId !== id)
            if (!marker.mutationIds.length) {
              if (!marker.hadBase) delete draft.tables[seed.table][seed.key]
              delete bucket[seed.key]
            }
            if (!Object.keys(bucket).length) delete draft.unconfirmed[seed.table]
          }
          removePending(draft, id, pendingTables)
        })
        if (optimistic) invalidateTables([...touchedTables])
      },
    }
  }

  const defineQuery = <TArgs extends readonly unknown[], TResult>(definition: CacheQueryDefinition<TArgs, TResult>) => {
    queryDefinitions.set(definition.name, definition as CacheQueryDefinition<readonly unknown[], unknown>)
  }

  const keyForQuery = <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    args: TArgs,
  ) => cacheQueryKey(definition.name, args)

  function registrationFor<TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    args: TArgs,
  ): { definition: CacheQueryDefinition<readonly unknown[], unknown>; args: readonly unknown[] } {
    return {
      definition: definition as CacheQueryDefinition<readonly unknown[], unknown>,
      args: args as readonly unknown[],
    }
  }

  function markKeyFresh(key: string, updatedAt = Date.now(), causality?: QueryReadCausality): void {
    const at = Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : Date.now()
    write((draft) => {
      writeQueryEntry(draft, key, { status: 'fresh', updatedAt: at, error: null })
    })
    freshVersions.set(key, invalidationVersions.get(key) ?? 0)
    freshUpdatedAts.set(key, at)
    const registration = queryRegistrations.get(key)
    freshCausalities.set(key, causality ?? captureReadCausality(registration ? (registration.definition.causalityTables ?? registration.definition.tables) : []))
    if (!keyIsRetained(key)) {
      coldSince.set(key, at)
      scheduleColdKeyScan()
    }
    emitQueryEntry(key, { status: 'fresh', updatedAt: at, error: null })
  }

  const satisfyQuery = <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    args: TArgs,
    updatedAt?: number,
  ): void => {
    defineQuery(definition)
    const key = keyForQuery(definition, args)
    queryRegistrations.set(key, registrationFor(definition, args))
    noteKeyCold(key)
    markKeyFresh(key, updatedAt)
  }

  function ensureRegistered(
    key: string,
    registration: { definition: CacheQueryDefinition<readonly unknown[], unknown>; args: readonly unknown[] },
    force = false,
  ): Promise<boolean> {
    const existing = inFlight.get(key)
    if (existing) {
      if (!force) return existing
      invalidationVersions.set(key, (invalidationVersions.get(key) ?? 0) + 1)
    }
    const now = Date.now()
    const invalidationNow = invalidationVersions.get(key) ?? 0
    const acceptedFreshAt = (freshVersions.get(key) ?? -1) >= invalidationNow
      ? freshUpdatedAts.get(key) ?? 0
      : 0
    if (!force && acceptedFreshAt > 0 && now - acceptedFreshAt < registration.definition.ttl) {
      return Promise.resolve(true)
    }
    const generationAtStart = generation
    const invalidationAtStart = invalidationVersions.get(key) ?? 0
    let loadingEntry: QueryEntry = { status: 'loading', updatedAt: 0, error: null }
    write((draft) => {
      const current = draft.queries[key]
      loadingEntry = {
        status: current?.updatedAt ? 'stale' : 'loading',
        updatedAt: current?.updatedAt ?? 0,
        error: null,
      }
      writeQueryEntry(draft, key, loadingEntry)
    })
    emitQueryEntry(key, loadingEntry)
    let result: unknown
    const causalityTables = registration.definition.causalityTables ?? registration.definition.tables
    let causalityAtIssue = captureReadCausality(causalityTables)
    try {
      const produced = registration.definition.fetch(...registration.args)
      if (isExternallyIssuedQueryFlight(produced)) {
        causalityAtIssue = produced.causality
        result = produced.result
      } else {
        result = produced
      }
    } catch (error) {
      result = Promise.reject(error)
    }
    const flight = Promise.resolve(result).then(
      (value) => {
        if (generationAtStart !== generation) return false
        if (inFlight.has(key) && inFlight.get(key) !== flight) return false
        const invalidationAtFinish = invalidationVersions.get(key) ?? 0
        const causalityInvalid = !readCausalityCurrent(causalityAtIssue, causalityTables)
        const invalidated = invalidationAtFinish !== invalidationAtStart || causalityInvalid
        if (invalidated) {
          // an overlapping authoritative answer that causally post-dates the
          // invalidation may retire this flight: its freshness is strictly
          // better than what the late answer would write. otherwise the answer
          // is pre-invalidation truth and must not land.
          const acceptedCausality = freshCausalities.get(key)
          if (
            (freshVersions.get(key) ?? -1) >= invalidationAtFinish
            && acceptedCausality
            && readCausalityCurrent(acceptedCausality, causalityTables)
          ) return true
          let staleEntry: QueryEntry = { status: 'stale', updatedAt: 0, error: null }
          freshVersions.delete(key)
          freshUpdatedAts.delete(key)
          freshCausalities.delete(key)
          write((draft) => {
            const current = draft.queries[key]
            staleEntry = { status: 'stale', updatedAt: current?.updatedAt ?? 0, error: null }
            writeQueryEntry(draft, key, staleEntry)
          })
          emitQueryEntry(key, staleEntry)
          if ((mountedKeys.get(key) ?? 0) > 0) setTimeout(() => void ensureRegistered(key, registration, false), 0)
          return false
        }
        registration.definition.ingest?.(cache, value, registration.args)
        markKeyFresh(key, Date.now(), causalityAtIssue)
        return true
      },
      (error: unknown) => {
        if (generationAtStart !== generation) return false
        if (inFlight.has(key) && inFlight.get(key) !== flight) return false
        let errorEntry: QueryEntry = { status: 'error', updatedAt: 0, error: null }
        write((draft) => {
          const current = draft.queries[key]
          errorEntry = {
            status: current?.updatedAt ? 'stale' : 'error',
            updatedAt: current?.updatedAt ?? 0,
            error: error instanceof Error ? error.message : String(error),
          }
          writeQueryEntry(draft, key, errorEntry)
        })
        emitQueryEntry(key, errorEntry)
        return false
      },
    )
    inFlight.set(key, flight)
    void flight.finally(() => {
      if (inFlight.get(key) === flight) inFlight.delete(key)
    })
    return flight
  }

  const ensure = (key: string, force = false): Promise<boolean> => {
    const registration = queryRegistrations.get(key)
    if (!registration) return Promise.resolve(false)
    return ensureRegistered(key, registration, force)
  }

  const ensureQuery = <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    ...args: TArgs
  ): Promise<boolean> => {
    defineQuery(definition)
    const key = keyForQuery(definition, args)
    const erased = registrationFor(definition, args)
    queryRegistrations.set(key, erased)
    noteKeyCold(key)
    return ensureRegistered(key, erased)
  }

  /** force one network read past any fresh ttl. use this for explicit healing
   * lanes — server-originated writes the user is waiting on, job completion,
   * detail refreshes after provider writes — because ttl freshness inside
   * ensureQuery is exactly what cannot observe those changes. */
  const refreshQuery = <TArgs extends readonly unknown[], TResult>(
    definition: CacheQueryDefinition<TArgs, TResult>,
    ...args: TArgs
  ): Promise<boolean> => {
    const key = cacheQueryKey(definition.name, args)
    const registration = registrationFor(definition, args)
    queryRegistrations.set(key, registration)
    noteKeyCold(key)
    return ensureRegistered(key, registration, true)
  }

  const mountKey = (key: string) => {
    mountedKeys.set(key, (mountedKeys.get(key) ?? 0) + 1)
    coldSince.delete(key)
    emit({ type: 'keyAccess', key, at: Date.now() })
    return () => {
      const count = (mountedKeys.get(key) ?? 0) - 1
      if (count > 0) mountedKeys.set(key, count)
      else {
        mountedKeys.delete(key)
        noteKeyCold(key)
      }
    }
  }

  const pinKey = (key: string) => {
    pinnedKeys.set(key, (pinnedKeys.get(key) ?? 0) + 1)
    coldSince.delete(key)
    emit({ type: 'keyAccess', key, at: Date.now() })
    return () => {
      const count = (pinnedKeys.get(key) ?? 0) - 1
      if (count > 0) pinnedKeys.set(key, count)
      else {
        pinnedKeys.delete(key)
        noteKeyCold(key)
      }
    }
  }

  /** focus/visibility revalidation: every mounted key whose freshness is
   * stale, errored, or ttl-expired refetches in the background. existing
   * content renders through the whole lane — revalidation never blanks. */
  const revalidateStaleMounted = () => {
    const now = Date.now()
    for (const [key, registration] of queryRegistrations) {
      const entry = liveQuerySnapshot(state, key)
      if (!entry) continue
      const invalidationNow = invalidationVersions.get(key) ?? 0
      const acceptedFreshAt = (freshVersions.get(key) ?? -1) >= invalidationNow
        ? freshUpdatedAts.get(key) ?? 0
        : 0
      const expired = acceptedFreshAt <= 0 || now - acceptedFreshAt >= registration.definition.ttl
      const needsRevalidation = entry.status === 'stale' || entry.status === 'error' || (entry.status === 'fresh' && expired)
      if (!needsRevalidation) continue
      if ((mountedKeys.get(key) ?? 0) > 0) void ensureRegistered(key, registration)
    }
  }

  /** ownership reset on sign-in, sign-out, and user switch. everything keyed
   * by the previous owner — confirmed rows, pending lanes, freshness claims,
   * causality watermarks, coldness bookkeeping — dies in one synchronous
   * batch, and the generation counter invalidates every in-flight read and
   * causality token captured before the reset. */
  const resetForUser = (userId: string) => {
    const previousUserId = ownerId
    generation += 1
    ownerId = userId
    inFlight.clear()
    invalidationVersions.clear()
    freshVersions.clear()
    freshUpdatedAts.clear()
    freshCausalities.clear()
    queryRegistrations.clear()
    tableInvalidationVersions.clear()
    coldSince.clear()
    pinnedKeys.clear()
    if (evictionTimer !== null) {
      clearTimeout(evictionTimer)
      evictionTimer = null
    }
    write((draft) => {
      for (const table of tableNames) {
        const rows = draft.tables[table]
        for (const key of Object.keys(rows)) delete rows[key]
      }
      for (const table of tableNames) {
        const bucket = draft.pendingByTable[table]
        if (bucket.length) bucket.splice(0, bucket.length)
      }
      for (const table of Object.keys(draft.unconfirmed)) delete draft.unconfirmed[table]
      for (const name of Object.keys(draft.singletons)) draft.singletons[name] = null
      for (const key of Object.keys(draft.values)) delete draft.values[key]
      for (const key of Object.keys(draft.queries)) delete draft.queries[key]
    })
    emit({ type: 'reset', userId, previousUserId })
  }

  const setSingleton = (name: string, value: unknown | null) => {
    const unchanged = untrack(() => cacheValueEqual(state.singletons[name], value))
    if (unchanged) return
    write((draft) => {
      const current = draft.singletons[name]
      if (
        value && current &&
        typeof value === 'object' && !Array.isArray(value) &&
        typeof current === 'object' && !Array.isArray(current)
      ) {
        untrack(() => reconcile(value)(current as object))
      } else {
        draft.singletons[name] = value
      }
    })
    emit({ type: 'singleton', name, value: cloneForEvent(value) })
  }

  const setQueryValue = (key: string, value: unknown) => {
    const unchanged = untrack(() => cacheValueEqual(state.values[key], value))
    if (unchanged) return
    write((draft) => {
      const current = draft.values[key]
      if (mergeableValuePair(current, value)) {
        untrack(() => reconcile(value as Record<string, unknown>)(current as Record<string, unknown>))
      } else {
        draft.values[key] = value
      }
    })
    emit({ type: 'value', key, value: cloneForEvent(value) })
  }

  /** rehydrate freshness entries from a persisted snapshot. entries carry no
   * causality token by design: they may satisfy ttl freshness for warm paint,
   * but they can never retire a read invalidated by live-session writes the
   * snapshot never observed. */
  const restoreQueryEntries = (entries: Record<string, QueryEntry>) => {
    const restored: Array<{ key: string; entry: QueryEntry }> = []
    write((draft) => {
      for (const [key, entry] of Object.entries(entries)) {
        if (!entry || !Number.isFinite(entry.updatedAt) || entry.updatedAt <= 0) continue
        if (entry.status !== 'fresh' && entry.status !== 'stale') continue
        const written: QueryEntry = {
          status: entry.status,
          updatedAt: entry.updatedAt,
          error: typeof entry.error === 'string' ? entry.error : null,
        }
        writeQueryEntry(draft, key, written)
        restored.push({ key, entry: written })
        if (entry.status === 'fresh') {
          freshUpdatedAts.set(key, Math.floor(entry.updatedAt))
          freshVersions.set(key, invalidationVersions.get(key) ?? 0)
        }
      }
    })
    for (const { key, entry } of restored) {
      noteKeyCold(key, entry.updatedAt)
      emitQueryEntry(key, entry)
    }
  }

  const subscribeEvents = (listener: CacheEventListener) => {
    eventListeners.add(listener)
    return () => eventListeners.delete(listener)
  }

  const cache: DataCache = {
    state,
    ownerId: () => ownerId,
    resetForUser,
    tableSnapshot,
    mergeRows,
    ingestRows,
    beginMutation,
    defineQuery,
    keyForQuery,
    satisfyQuery,
    captureReadCausality,
    ensure,
    ensureQuery,
    refreshQuery,
    mountKey,
    pinKey,
    invalidateTables,
    revalidateStaleMounted,
    setSingleton,
    setQueryValue,
    restoreQueryEntries,
    subscribeEvents,
  }
  return cache
}
