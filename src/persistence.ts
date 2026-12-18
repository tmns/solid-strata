/**
 * cache persistence and same-profile tab fan-out.
 *
 * correctness contract:
 * - rows enter the live cache only through ingestRows, including idb hydration;
 *   pending entries and unconfirmed create seeds are session-only and are never
 *   persisted as truth (the design does not define durable seed semantics).
 * - persistence is per user inside one versioned database. sign-out/user-switch
 *   wipes the whole database because replica rows are private data at rest.
 * - quota pressure is the application's to shape: prepareSnapshot bounds what
 *   gets written on every pass (attempt 0), and on QuotaExceededError the
 *   writer retries with attempt 1 and 2 so the hook can shed progressively
 *   more. the canonical example — retaining only the newest N detail threads —
 *   is documented in docs/integration.md.
 */
import { isServer } from '@solidjs/web'
import { deleteIdbDatabase, idbRequest, idbTransactionDone, openIdbDatabase } from './idb'
import type { CacheRow, TableHelpers } from './tables'
import type { CacheEvent, DataCache, DataCacheState, QueryEntry } from './store'

const DEFAULT_WRITE_DEBOUNCE_MS = 150

export type PersistedCacheSnapshot = {
  schemaVersion: number
  userId: string
  savedAt: number
  tables: Record<string, Record<string, CacheRow>>
  singletons: Record<string, unknown | null>
  values: Record<string, unknown>
  queries: Record<string, QueryEntry>
  /** opaque application pass-through persisted with the snapshot: recency
   * ledgers for quota eviction, sync cursors, anything hydrate-side logic
   * needs back. the cache never interprets it. */
  meta: Record<string, unknown>
}

export type CachePersistenceStore = {
  read: (userId: string) => Promise<PersistedCacheSnapshot | null>
  write: (snapshot: PersistedCacheSnapshot) => Promise<void>
  clear: () => Promise<void>
}

export type CacheBroadcastMessage =
  | { type: 'merge'; origin: string; userId: string; table: string; rows: CacheRow[]; meta?: { source?: string; sourceKey?: string; overwriteUnconfirmed?: boolean; deletedKeys?: readonly string[] } }
  | { type: 'mutationCommit'; origin: string; userId: string; mutation: { tables: string[]; rows: Partial<Record<string, CacheRow[]>>; deletedKeys: Partial<Record<string, string[]>>; values?: Record<string, unknown> } }
  | { type: 'singleton'; origin: string; userId: string; name: string; value: unknown | null }
  | { type: 'value'; origin: string; userId: string; key: string; value: unknown }
  | { type: 'clear'; origin: string; userId: string }

export type PersistenceShape = {
  tables: TableHelpers
  singletons?: readonly string[]
  /** bump when query-key semantics change in ways a persisted snapshot cannot
   * honestly rename. mismatched snapshots discard and the network owns the
   * one-time rehydration. */
  snapshotVersion: number
  idbName?: string
  channelName?: string
  /** application pass-through collected into every snapshot. hydrate-side
   * logic reads it back from the snapshot; the cache never interprets it. */
  collectMeta?: () => Record<string, unknown>
  /** shape the snapshot before every write. attempt 0 is the ordinary write;
   * attempts 1 and 2 run only after QuotaExceededError, so the hook can shed
   * progressively more (drop evictable detail rows first, then drop more,
   * then drop everything evictable). the returned snapshot replaces the
   * input; treat it as immutable and return a new object. */
  prepareSnapshot?: (snapshot: PersistedCacheSnapshot, attempt: number) => PersistedCacheSnapshot
}

function jsonClone<T>(value: T): T {
  if (value === undefined || value === null) return value
  return JSON.parse(JSON.stringify(value)) as T
}

/** persisted representation of the live normalized state. unconfirmed create
 * seeds are filtered by their marker; ordinary pending PATCH/PUT ops never
 * touched base rows in the first place. query entries persist only when they
 * carry a completed freshness timestamp. */
export function snapshotCacheState(
  state: DataCacheState,
  userId: string,
  shape: PersistenceShape,
  savedAt = Date.now(),
): PersistedCacheSnapshot {
  const tableNames = shape.tables.tableNames
  const tables = Object.fromEntries(tableNames.map((table) => [table, {}])) as Record<string, Record<string, CacheRow>>
  for (const table of tableNames) {
    const unconfirmed = state.unconfirmed[table] ?? {}
    for (const [key, row] of Object.entries(state.tables[table])) {
      const marker = unconfirmed[key]
      if (marker && !marker.hadBase) continue
      tables[table][key] = jsonClone(row)
    }
  }
  const queries: Record<string, QueryEntry> = {}
  for (const [key, entry] of Object.entries(state.queries)) {
    if ((entry.status !== 'fresh' && entry.status !== 'stale') || entry.updatedAt <= 0) continue
    queries[key] = { status: entry.status, updatedAt: entry.updatedAt, error: null }
  }
  const singletons: Record<string, unknown | null> = {}
  for (const name of shape.singletons ?? []) singletons[name] = state.singletons[name] ?? null
  return {
    schemaVersion: shape.snapshotVersion,
    userId,
    savedAt,
    tables,
    singletons: jsonClone(singletons),
    values: jsonClone({ ...state.values }),
    queries,
    meta: jsonClone(shape.collectMeta?.() ?? {}),
  }
}

function persistenceSupported(): boolean {
  return !isServer && typeof indexedDB !== 'undefined'
}

function pk(parts: readonly string[]): string {
  return JSON.stringify(parts)
}

type RowRecord = { pk: string; userId: string; table: string; key: string; row: CacheRow }
type QueryRecord = { pk: string; userId: string; key: string; entry: QueryEntry }
type SingletonRecord = { pk: string; userId: string; name: string; value: unknown | null }
type ValueRecord = { pk: string; userId: string; key: string; value: unknown }
type MetaRecord = {
  userId: string
  schemaVersion: number
  savedAt: number
  meta: Record<string, unknown>
}

const IDB_STORES = ['rows', 'queries', 'singletons', 'values', 'meta'] as const
type IdbStoreName = (typeof IDB_STORES)[number]

function upgradeCacheDb(db: IDBDatabase): void {
  for (const name of ['rows', 'queries', 'singletons', 'values'] as const) {
    if (db.objectStoreNames.contains(name)) continue
    const store = db.createObjectStore(name, { keyPath: 'pk' })
    store.createIndex('byUser', 'userId', { unique: false })
  }
  if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'userId' })
}

function isQuotaError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
}

async function recordsByUser<T>(db: IDBDatabase, storeName: IdbStoreName, userId: string): Promise<T[]> {
  if (storeName === 'meta') {
    const tx = db.transaction('meta', 'readonly')
    const done = idbTransactionDone(tx)
    const value = await idbRequest(tx.objectStore('meta').get(userId)) as T | undefined
    await done
    return value ? [value] : []
  }
  const tx = db.transaction(storeName, 'readonly')
  const done = idbTransactionDone(tx)
  const index = tx.objectStore(storeName).index('byUser')
  const values = await idbRequest(index.getAll(IDBKeyRange.only(userId))) as T[]
  await done
  return values
}

export function createIdbCachePersistenceStore(
  shape: PersistenceShape,
): CachePersistenceStore {
  const name = shape.idbName ?? 'solid-strata-cache'
  const tableNames = shape.tables.tableNames
  const singletonNameSet = new Set(shape.singletons ?? [])
  let dbPromise: Promise<IDBDatabase> | null = null
  const open = () => {
    dbPromise ??= openIdbDatabase(name, 1, (db) => upgradeCacheDb(db)).then(
      (db) => {
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        db.onclose = () => {
          dbPromise = null
        }
        return db
      },
      (error) => {
        dbPromise = null
        throw error
      },
    )
    return dbPromise
  }
  const writeSnapshot = async (snapshot: PersistedCacheSnapshot) => {
    const db = await open()
    const userId = snapshot.userId
    const tx = db.transaction([...IDB_STORES], 'readwrite')
    const rowsStore = tx.objectStore('rows')
    const queriesStore = tx.objectStore('queries')
    const singletonsStore = tx.objectStore('singletons')
    const valuesStore = tx.objectStore('values')
    const metaStore = tx.objectStore('meta')
    const indexedStores = [
      {
        store: rowsStore,
        writeRecords: () => {
          for (const [table, rows] of Object.entries(snapshot.tables)) {
            if (!shape.tables.isTable(table)) continue
            for (const [key, row] of Object.entries(rows)) {
              const record: RowRecord = { pk: pk([userId, table, key]), userId, table, key, row }
              rowsStore.put(record)
            }
          }
        },
      },
      {
        store: queriesStore,
        writeRecords: () => {
          for (const [key, entry] of Object.entries(snapshot.queries)) {
            const record: QueryRecord = { pk: pk([userId, 'query', key]), userId, key, entry }
            queriesStore.put(record)
          }
        },
      },
      {
        store: singletonsStore,
        writeRecords: () => {
          for (const [name, value] of Object.entries(snapshot.singletons)) {
            const record: SingletonRecord = { pk: pk([userId, 'singleton', name]), userId, name, value }
            singletonsStore.put(record)
          }
        },
      },
      {
        store: valuesStore,
        writeRecords: () => {
          for (const [key, value] of Object.entries(snapshot.values)) {
            const record: ValueRecord = { pk: pk([userId, 'value', key]), userId, key, value }
            valuesStore.put(record)
          }
        },
      },
    ]
    for (const { store, writeRecords } of indexedStores) {
      const request = store.index('byUser').getAllKeys(IDBKeyRange.only(userId))
      request.onsuccess = () => {
        for (const key of request.result) store.delete(key)
        writeRecords()
      }
    }
    const meta: MetaRecord = {
      userId,
      schemaVersion: snapshot.schemaVersion,
      savedAt: snapshot.savedAt,
      meta: snapshot.meta,
    }
    metaStore.put(meta)
    await idbTransactionDone(tx)
  }
  return {
    read: async (userId) => {
      const db = await open()
      const [metaRows, rows, queries, singletons, values] = await Promise.all([
        recordsByUser<MetaRecord>(db, 'meta', userId),
        recordsByUser<RowRecord>(db, 'rows', userId),
        recordsByUser<QueryRecord>(db, 'queries', userId),
        recordsByUser<SingletonRecord>(db, 'singletons', userId),
        recordsByUser<ValueRecord>(db, 'values', userId),
      ])
      const meta = metaRows[0]
      if (!meta || meta.schemaVersion !== shape.snapshotVersion) return null
      const tables = Object.fromEntries(tableNames.map((table) => [table, {}])) as Record<string, Record<string, CacheRow>>
      for (const record of rows) {
        if (!shape.tables.isTable(record.table) || !record.key || !record.row || typeof record.row !== 'object') continue
        tables[record.table][record.key] = record.row
      }
      const queryEntries: Record<string, QueryEntry> = {}
      for (const record of queries) {
        const entry = record.entry
        if (!record.key || !entry || (entry.status !== 'fresh' && entry.status !== 'stale') || entry.updatedAt <= 0) continue
        queryEntries[record.key] = { status: entry.status, updatedAt: entry.updatedAt, error: null }
      }
      const singletonValues: Record<string, unknown | null> = {}
      for (const record of singletons) {
        if (singletonNameSet.has(String(record.name))) singletonValues[record.name] = record.value
      }
      const scalarValues: Record<string, unknown> = {}
      for (const record of values) if (record.key) scalarValues[record.key] = record.value
      return {
        schemaVersion: meta.schemaVersion,
        userId,
        savedAt: meta.savedAt,
        tables,
        singletons: singletonValues,
        values: scalarValues,
        queries: queryEntries,
        meta: meta.meta && typeof meta.meta === 'object' ? meta.meta : {},
      }
    },
    write: async (snapshot) => {
      let lastError: unknown = null
      for (const attempt of [0, 1, 2]) {
        try {
          await writeSnapshot(shape.prepareSnapshot ? shape.prepareSnapshot(snapshot, attempt) : snapshot)
          return
        } catch (error) {
          if (!isQuotaError(error)) throw error
          lastError = error
          if (!shape.prepareSnapshot) throw error
        }
      }
      throw lastError instanceof Error ? lastError : new Error('indexeddb quota exceeded')
    },
    clear: async () => {
      if (dbPromise) {
        try {
          (await dbPromise).close()
        } catch {
          // the handle may already be closed; the delete below is the truth.
        }
      }
      dbPromise = null
      await deleteIdbDatabase(name)
    },
  }
}

const unsupportedStore: CachePersistenceStore = {
  read: async () => null,
  write: async () => {},
  clear: async () => {},
}

let cachedTabId: string | null = null
function tabId(): string {
  cachedTabId ??= typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`
  return cachedTabId
}

function validRowArray(rows: unknown): rows is CacheRow[] {
  return Array.isArray(rows) && rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))
}

export function normalizeCacheBroadcastMessage(input: unknown, tables: TableHelpers, singletons: readonly string[]): CacheBroadcastMessage | null {
  if (!input || typeof input !== 'object') return null
  const message = input as Record<string, unknown>
  if (typeof message.origin !== 'string' || typeof message.userId !== 'string' || typeof message.type !== 'string') return null
  if (message.type === 'merge') {
    if (!tables.isTable(String(message.table)) || !validRowArray(message.rows)) return null
    return message as unknown as CacheBroadcastMessage
  }
  if (message.type === 'mutationCommit') {
    const mutation = message.mutation as { tables?: unknown; rows?: unknown; deletedKeys?: unknown; values?: unknown } | undefined
    if (!mutation || !Array.isArray(mutation.tables) || !mutation.rows || typeof mutation.rows !== 'object') return null
    if (mutation.values !== undefined && (!mutation.values || typeof mutation.values !== 'object')) return null
    return message as unknown as CacheBroadcastMessage
  }
  if (message.type === 'singleton') {
    if (!singletons.includes(String(message.name))) return null
    return message as unknown as CacheBroadcastMessage
  }
  if (message.type === 'value') {
    if (typeof message.key !== 'string' || !message.key) return null
    return message as unknown as CacheBroadcastMessage
  }
  if (message.type === 'clear') return message as unknown as CacheBroadcastMessage
  return null
}

/** apply one validated remote-tab message to the local cache. merge and
 * mutation-commit ingestion deliberately skip invalidation at ingest time:
 * the commit message invalidates touched tables exactly once after all rows
 * land, and plain merges leave local freshness alone — a sibling tab's read
 * of the same server truth must not cascade refetches in this tab. the
 * rebased scalar values a commit carries DO apply: they are the same
 * continuity the source tab folded into its own base truth, and the table
 * invalidation remains the exact authority one round trip later. */
export function applyCacheBroadcastMessage(cache: DataCache, message: CacheBroadcastMessage): void {
  if (message.type === 'merge') {
    cache.ingestRows(message.table, message.rows, {
      source: message.meta?.source ?? 'broadcast-merge',
      sourceKey: message.meta?.sourceKey,
      overwriteUnconfirmed: message.meta?.overwriteUnconfirmed,
      deletedKeys: message.meta?.deletedKeys,
      skipInvalidation: true,
    })
    return
  }
  if (message.type === 'mutationCommit') {
    for (const table of message.mutation.tables) {
      cache.ingestRows(table, message.mutation.rows[table] ?? [], {
        source: 'broadcast-mutation-commit',
        overwriteUnconfirmed: true,
        deletedKeys: message.mutation.deletedKeys[table] ?? [],
        skipInvalidation: true,
      })
    }
    for (const [key, value] of Object.entries(message.mutation.values ?? {})) {
      if (value !== undefined) cache.setQueryValue(key, value)
    }
    cache.invalidateTables(message.mutation.tables)
    return
  }
  if (message.type === 'singleton') cache.setSingleton(message.name, message.value)
  else if (message.type === 'value') cache.setQueryValue(message.key, message.value)
  else if (message.type === 'clear' && cache.ownerId() === message.userId) cache.resetForUser('')
}

export type CachePersistenceController = {
  /** hydrate the signed-in user's persisted snapshot. resolves to the
   * snapshot's opaque meta pass-through when a snapshot applied, false when
   * there was nothing honest to restore (no snapshot, version mismatch,
   * owner changed mid-flight). rows re-enter exclusively through ingestRows;
   * freshness entries restore without causality tokens by design. */
  hydrate: (userId: string) => Promise<Record<string, unknown> | false>
  flush: () => Promise<void>
  clear: () => Promise<boolean>
  dispose: () => void
}

const activePersistenceControllers = new Set<CachePersistenceController>()
const clearChannels = new Map<string, BroadcastChannel>()

function broadcastClear(userId: string, channelName: string): void {
  if (isServer || typeof BroadcastChannel === 'undefined') return
  let channel = clearChannels.get(channelName)
  if (!channel) {
    channel = new BroadcastChannel(channelName)
    clearChannels.set(channelName, channel)
  }
  channel.postMessage({ type: 'clear', origin: tabId(), userId } satisfies CacheBroadcastMessage)
}

/** sign-out/user-switch privacy wipe: reset the live cache synchronously,
 * notify sibling tabs so they wipe their in-memory state too, then delete
 * the whole per-profile database. waits for in-flight snapshot writes so a
 * racing persist cannot resurrect rows after the delete. */
export async function clearDataCacheSession(cache: DataCache | null, shape: PersistenceShape, store?: CachePersistenceStore): Promise<boolean> {
  const userId = cache?.ownerId() ?? ''
  if (cache) cache.resetForUser('')
  if (userId) broadcastClear(userId, shape.channelName ?? 'solid-strata-cache-v1')
  if (!persistenceSupported()) return true
  try {
    if (activePersistenceControllers.size) {
      const results = await Promise.all([...activePersistenceControllers].map((controller) => controller.clear()))
      return results.every(Boolean)
    }
    if (store) {
      await store.clear()
      return true
    }
    return true
  } catch (error) {
    console.error('[solid-strata] persistence clear failed', error)
    return false
  }
}

export function createCachePersistence(
  cache: DataCache,
  shape: PersistenceShape,
  options: {
    store?: CachePersistenceStore
    debounceMs?: number
    broadcast?: boolean
    now?: () => number
    /** override the per-instance broadcast identity. production never needs
     * this — each browser tab has its own module instance — but tests running
     * multiple caches in one process need distinct identities or every
     * message echo-suppresses as the instance's own. */
    instanceId?: string
  } = {},
): CachePersistenceController {
  const store = options.store ?? (persistenceSupported() ? createIdbCachePersistenceStore(shape) : unsupportedStore)
  const singletonNames = shape.singletons ?? []
  const channelName = shape.channelName ?? 'solid-strata-cache-v1'
  const debounceMs = options.debounceMs ?? DEFAULT_WRITE_DEBOUNCE_MS
  const now = options.now ?? (() => Date.now())
  let disposed = false
  let restoring = false
  let applyingRemote = false
  let writeTimer: ReturnType<typeof setTimeout> | null = null
  let writeLoop: Promise<void> | null = null
  let writeDirty = false
  let hasPendingWrite = false
  let writeEpoch = 0
  let hydrationVersion = 0
  let hydrationSettled = false
  const pendingBroadcastMessages: CacheBroadcastMessage[] = []
  let channel: BroadcastChannel | null = null
  const instanceId = options.instanceId ?? tabId()

  const snapshotNow = () => snapshotCacheState(cache.state, cache.ownerId(), shape, now())

  const writeNow = () => {
    if (disposed) return Promise.resolve()
    hasPendingWrite = false
    writeDirty = true
    const epoch = writeEpoch
    writeLoop ??= (async () => {
      while (writeDirty && !disposed && epoch === writeEpoch) {
        writeDirty = false
        const owner = cache.ownerId()
        if (!owner) continue
        try {
          await store.write(snapshotNow())
        } catch (error) {
          console.error('[solid-strata] persistence write failed', error)
        }
      }
    })().finally(() => {
      writeLoop = null
    })
    return writeLoop
  }

  const scheduleWrite = () => {
    if (disposed || restoring || !cache.ownerId()) return
    hasPendingWrite = true
    if (writeTimer) clearTimeout(writeTimer)
    writeTimer = setTimeout(() => {
      writeTimer = null
      void writeNow()
    }, debounceMs)
  }

  const flush = async () => {
    if (writeTimer) {
      clearTimeout(writeTimer)
      writeTimer = null
    }
    await writeNow()
  }

  const post = (message: CacheBroadcastMessage) => {
    if (options.broadcast === false || isServer || typeof BroadcastChannel === 'undefined') return
    try {
      channel?.postMessage(message)
    } catch (error) {
      console.error('[solid-strata] broadcast failed', error)
    }
  }

  const broadcastEvent = (event: CacheEvent) => {
    const userId = cache.ownerId()
    if (!userId) return
    if (event.type === 'merge') {
      post({ type: 'merge', origin: instanceId, userId, table: event.table, rows: event.rows, meta: event.meta })
    } else if (event.type === 'mutationCommit') {
      post({ type: 'mutationCommit', origin: instanceId, userId, mutation: event.mutation })
    } else if (event.type === 'singleton') {
      post({ type: 'singleton', origin: instanceId, userId, name: event.name, value: event.value })
    } else if (event.type === 'value') {
      post({ type: 'value', origin: instanceId, userId, key: event.key, value: event.value })
    }
  }

  const unsubscribe = cache.subscribeEvents((event) => {
    let mutatesPersistedState = true
    if (event.type === 'keyAccess') {
      // key access recency is application metadata, not cache truth. when the
      // application collects meta (a recency ledger for quota eviction is the
      // canonical use), access events are exactly what that ledger tracks, so
      // they schedule the debounced write like any other mutation; without a
      // collectMeta hook the event is pure control-plane noise.
      mutatesPersistedState = Boolean(shape.collectMeta)
    } else if (event.type === 'query') {
      mutatesPersistedState = (event.entry.status === 'fresh' || event.entry.status === 'stale') && event.entry.updatedAt > 0
    } else if (event.type === 'reset') {
      mutatesPersistedState = false
      hasPendingWrite = false
      writeDirty = false
      if (writeTimer) {
        clearTimeout(writeTimer)
        writeTimer = null
      }
    }
    if (!restoring && mutatesPersistedState) scheduleWrite()
    if (!restoring && !applyingRemote) broadcastEvent(event)
  })

  const receiveBroadcast = (message: CacheBroadcastMessage) => {
    if (!hydrationSettled) {
      pendingBroadcastMessages.push(message)
      return
    }
    applyingRemote = true
    try {
      applyCacheBroadcastMessage(cache, message)
    } catch (error) {
      console.error('[solid-strata] broadcast apply failed', error)
    } finally {
      applyingRemote = false
    }
    scheduleWrite()
  }

  const settleHydration = () => {
    hydrationSettled = true
    const queued = pendingBroadcastMessages.splice(0)
    for (const message of queued) {
      if (message.userId === cache.ownerId()) receiveBroadcast(message)
    }
  }

  if (!isServer && typeof BroadcastChannel !== 'undefined' && options.broadcast !== false) {
    channel = new BroadcastChannel(channelName)
    channel.onmessage = (event) => {
      if (disposed) return
      const message = normalizeCacheBroadcastMessage(event.data, shape.tables, singletonNames)
      if (!message || message.origin === instanceId || message.userId !== cache.ownerId()) return
      receiveBroadcast(message)
    }
  }

  const flushOnPageHide = () => {
    if (hasPendingWrite || writeTimer !== null || writeDirty) void flush()
  }
  const flushOnVisibilityChange = () => {
    if (document.visibilityState === 'hidden' && (hasPendingWrite || writeTimer !== null || writeDirty)) void flush()
  }
  if (!isServer && typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushOnPageHide)
    document.addEventListener('visibilitychange', flushOnVisibilityChange)
  }

  const controller: CachePersistenceController = {
    hydrate: async (userId) => {
      if (!userId || disposed) return false as const
      const version = ++hydrationVersion
      hydrationSettled = false
      pendingBroadcastMessages.length = 0
      try {
        let snapshot: PersistedCacheSnapshot | null = null
        try {
          snapshot = await store.read(userId)
        } catch (error) {
          console.error('[solid-strata] persistence hydration failed', error)
          return false
        }
        if (!snapshot || version !== hydrationVersion || cache.ownerId() !== userId || disposed) return false
        restoring = true
        try {
          for (const table of shape.tables.tableNames) {
            const rows = Object.values(snapshot.tables[table] ?? {})
            if (rows.length) cache.ingestRows(table, rows, { source: 'idb-hydration', skipInvalidation: true })
          }
          for (const [name, value] of Object.entries(snapshot.singletons)) {
            if (value !== null) cache.setSingleton(name, value)
          }
          for (const [key, value] of Object.entries(snapshot.values)) cache.setQueryValue(key, value)
          cache.restoreQueryEntries(snapshot.queries)
        } finally {
          restoring = false
        }
        return snapshot.meta
      } catch (error) {
        console.error('[solid-strata] persistence hydration apply failed', error)
        return false
      } finally {
        if (version === hydrationVersion) settleHydration()
      }
    },
    flush,
    clear: async () => {
      writeEpoch += 1
      if (writeTimer) {
        clearTimeout(writeTimer)
        writeTimer = null
      }
      writeDirty = false
      try {
        if (writeLoop) await writeLoop
        await store.clear()
        return true
      } catch (error) {
        console.error('[solid-strata] persistence clear failed', error)
        return false
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      activePersistenceControllers.delete(controller)
      unsubscribe()
      if (writeTimer) clearTimeout(writeTimer)
      if (channel) channel.close()
      if (!isServer && typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flushOnPageHide)
        document.removeEventListener('visibilitychange', flushOnVisibilityChange)
      }
    },
  }
  activePersistenceControllers.add(controller)
  return controller
}
