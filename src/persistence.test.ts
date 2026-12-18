/**
 * persistence and cross-tab contracts: snapshot honesty (confirmed truth
 * only), hydration, privacy wipe, malformed broadcast rejection, and the
 * fan-out merge/apply rules.
 */
import 'fake-indexeddb/auto'
import { createRoot, flush } from 'solid-js'
import { describe, expect, test } from 'vitest'
import {
  createDataCache,
  cacheQueryKey,
  createCachePersistence,
  createIdbCachePersistenceStore,
  snapshotCacheState,
  applyCacheBroadcastMessage,
  normalizeCacheBroadcastMessage,
  type DataCache,
  type PersistedCacheSnapshot,
} from './index'
import { tables } from '../example/domain'
import { withCache } from './testkit'

const userId = 'user1'

function shape(overrides: Partial<Parameters<typeof createIdbCachePersistenceStore>[0]> = {}) {
  return {
    tables,
    singletons: ['profile'] as const,
    snapshotVersion: 1,
    idbName: `test-cache-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  }
}

function note(id: string, updatedAt = 1, listId = 'inbox') {
  return { id, userId, listId, status: 'active', title: `note ${id}`, body: '', updatedAt }
}

describe('snapshot honesty', () => {
  test('unconfirmed create seeds are never persisted as truth', () => withCache((cache) => {
    cache.ingestRows('note', [note('confirmed')], { skipInvalidation: true })
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'seed', data: { listId: 'inbox', status: 'active' } }])
    flush()
    const snapshot = snapshotCacheState(cache.state, userId, shape())
    expect(Object.keys(snapshot.tables.note)).toEqual(['confirmed'])
  }))

  test('delete-backed recreate seeds persist only when revalidation proved a base row', () => withCache((cache) => {
    // an uncached DELETE proves the server row exists; a recreate seed then
    // materializes. until revalidation merges the server row under the seed,
    // the seed is post-image only and must not persist.
    cache.beginMutation([
      { table: 'note', op: 'DELETE', id: 'x', data: { listId: 'inbox' } },
      { table: 'note', op: 'PUT', id: 'x', data: { listId: 'other', status: 'active' } },
    ])
    flush()
    let snapshot = snapshotCacheState(cache.state, userId, shape())
    expect(snapshot.tables.note.x).toBeUndefined()

    // revalidation carries the pre-image server row: mergeRows marks the
    // seed as having a base, and the snapshot may now persist confirmed truth.
    cache.ingestRows('note', [note('x', 9, 'inbox')], { source: 'revalidation' })
    flush()
    snapshot = snapshotCacheState(cache.state, userId, shape())
    expect(snapshot.tables.note.x).toMatchObject({ id: 'x', listId: 'inbox' })
  }))

  test('query entries persist only with completed freshness timestamps', () => withCache((cache) => {
    const key = cacheQueryKey('test.q', ['a'])
    cache.restoreQueryEntries({
      [key]: { status: 'fresh', updatedAt: 100, error: null },
      loading: { status: 'loading', updatedAt: 0, error: null },
    })
    flush()
    const snapshot = snapshotCacheState(cache.state, userId, shape())
    expect(snapshot.queries[key]).toMatchObject({ status: 'fresh', updatedAt: 100 })
    expect(snapshot.queries.loading).toBeUndefined()
  }))
})

describe('indexeddb round trip', () => {
  test('write then read restores rows, values, singletons, and freshness', async () => {
    await withCache(async (cache) => {
      const s = shape()
      const store = createIdbCachePersistenceStore(s)
      cache.ingestRows('note', [note('a', 5)], { skipInvalidation: true })
      cache.setSingleton('profile', { name: 'Ada' })
      cache.setQueryValue(cacheQueryKey('test.scalar', []), 7)
      cache.restoreQueryEntries({ [cacheQueryKey('test.q', ['a'])]: { status: 'fresh', updatedAt: 123, error: null } })
      flush()
      const snapshot = snapshotCacheState(cache.state, userId, s)
      await store.write(snapshot)
      const read = await store.read(userId)
      expect(read).not.toBeNull()
      expect(read!.tables.note.a).toMatchObject({ id: 'a', updatedAt: 5 })
      expect(read!.singletons.profile).toEqual({ name: 'Ada' })
      expect(read!.values[cacheQueryKey('test.scalar', [])]).toBe(7)
      expect(read!.queries[cacheQueryKey('test.q', ['a'])]).toMatchObject({ status: 'fresh', updatedAt: 123 })
      await store.clear()
    })
  })

  test('a version mismatch discards the snapshot: key semantics moved, network owns rehydration', async () => {
    const s1 = shape({ snapshotVersion: 1 })
    const s2 = shape({ snapshotVersion: 2, idbName: (s1 as { idbName: string }).idbName })
    const store1 = createIdbCachePersistenceStore(s1)
    await store1.write({
      schemaVersion: 1, userId, savedAt: 1,
      tables: { note: { a: note('a') }, dayTodo: {}, settings: {} },
      singletons: { profile: null }, values: {}, queries: {}, meta: {},
    })
    const store2 = createIdbCachePersistenceStore(s2)
    expect(await store2.read(userId)).toBeNull()
    await store1.clear()
  })
})

describe('hydration', () => {
  test('hydrate ingests rows through ingestRows and restores freshness entries', async () => {
    await withCache(async (cache) => {
      const s = shape()
      const memorySnapshots = new Map<string, PersistedCacheSnapshot>()
      const store = {
        read: async (uid: string) => memorySnapshots.get(uid) ?? null,
        write: async (snapshot: PersistedCacheSnapshot) => { memorySnapshots.set(snapshot.userId, snapshot) },
        clear: async () => { memorySnapshots.clear() },
      }
      memorySnapshots.set(userId, {
        schemaVersion: 1, userId, savedAt: 50,
        tables: { note: { a: note('a') }, dayTodo: {}, settings: {} },
        singletons: { profile: { name: 'Ada' } },
        values: { [cacheQueryKey('test.scalar', [])]: 3 },
        queries: { [cacheQueryKey('test.q', ['a'])]: { status: 'fresh', updatedAt: 100, error: null } },
        meta: { recency: { x: 1 } },
      })
      const persistence = createCachePersistence(cache, s, { store, broadcast: false })
      cache.resetForUser(userId)
      const meta = await persistence.hydrate(userId)
      flush()
      expect(meta).toEqual({ recency: { x: 1 } })
      expect(cache.state.tables.note.a).toMatchObject({ id: 'a' })
      expect(cache.state.singletons.profile).toEqual({ name: 'Ada' })
      expect(cache.state.values[cacheQueryKey('test.scalar', [])]).toBe(3)
      expect(cache.state.queries[cacheQueryKey('test.q', ['a'])]).toMatchObject({ status: 'fresh' })
      persistence.dispose()
    })
  })

  test('hydration for the wrong owner applies nothing', async () => {
    await withCache(async (cache) => {
      const s = shape()
      const store = {
        read: async () => ({
          schemaVersion: 1, userId, savedAt: 50,
          tables: { note: { a: note('a') }, dayTodo: {}, settings: {} },
          singletons: {}, values: {}, queries: {}, meta: {},
        } as PersistedCacheSnapshot),
        write: async () => {},
        clear: async () => {},
      }
      const persistence = createCachePersistence(cache, s, { store, broadcast: false })
      cache.resetForUser('other-user')
      const result = await persistence.hydrate(userId)
      flush()
      expect(result).toBe(false)
      expect(cache.state.tables.note.a).toBeUndefined()
      persistence.dispose()
    })
  })
})

describe('cross-tab broadcast', () => {
  test('mutationCommit applies rows, deletes, rebased values, and invalidates once', () => withCache((cache) => {
    cache.ingestRows('note', [note('a'), note('b')], { skipInvalidation: true })
    const scalarKey = cacheQueryKey('test.scalar', [])
    cache.setQueryValue(scalarKey, 2)
    flush()
    applyCacheBroadcastMessage(cache, {
      type: 'mutationCommit',
      origin: 'other-tab',
      userId,
      mutation: {
        tables: ['note'],
        rows: { note: [note('c', 10)] },
        deletedKeys: { note: ['a'] },
        values: { [scalarKey]: 1 },
      },
    })
    flush()
    expect(cache.state.tables.note.a).toBeUndefined()
    expect(cache.state.tables.note.c).toBeDefined()
    expect(cache.state.values[scalarKey]).toBe(1)
  }))

  test('rows win over delete entries for the same key: the final state is authoritative', () => withCache((cache) => {
    applyCacheBroadcastMessage(cache, {
      type: 'mutationCommit',
      origin: 'other-tab',
      userId,
      mutation: {
        tables: ['note'],
        rows: { note: [note('x', 5, 'other')] },
        deletedKeys: { note: ['x'] },
      },
    })
    flush()
    expect(cache.state.tables.note.x).toMatchObject({ id: 'x', listId: 'other' })
  }))

  test('malformed messages are rejected by validation, never applied', () => withCache((cache) => {
    expect(normalizeCacheBroadcastMessage(null, tables, ['profile'])).toBeNull()
    expect(normalizeCacheBroadcastMessage({ type: 'merge', origin: 1, userId, table: 'note', rows: [] }, tables, ['profile'])).toBeNull()
    expect(normalizeCacheBroadcastMessage({ type: 'merge', origin: 'x', userId, table: 'not-a-table', rows: [] }, tables, ['profile'])).toBeNull()
    expect(normalizeCacheBroadcastMessage({ type: 'merge', origin: 'x', userId, table: 'note', rows: 'bogus' }, tables, ['profile'])).toBeNull()
    expect(normalizeCacheBroadcastMessage({ type: 'singleton', origin: 'x', userId, name: 'not-a-singleton', value: 1 }, tables, ['profile'])).toBeNull()
    expect(normalizeCacheBroadcastMessage({ type: 'mutationCommit', origin: 'x', userId, mutation: { tables: 'nope' } }, tables, ['profile'])).toBeNull()
    const valid = normalizeCacheBroadcastMessage({ type: 'merge', origin: 'x', userId, table: 'note', rows: [note('a')] }, tables, ['profile'])
    expect(valid).not.toBeNull()
  }))

  test('clear for the signed-in user wipes local truth', () => withCache((cache) => {
    cache.ingestRows('note', [note('a')], { skipInvalidation: true })
    flush()
    applyCacheBroadcastMessage(cache, { type: 'clear', origin: 'other-tab', userId })
    flush()
    expect(cache.state.tables.note.a).toBeUndefined()
    expect(cache.ownerId()).toBe('')
  }))
})

describe('privacy wipe', () => {
  test('controller.clear deletes the database contents for the user', async () => {
    await withCache(async (cache) => {
      const s = shape()
      const store = createIdbCachePersistenceStore(s)
      await store.write({
        schemaVersion: 1, userId, savedAt: 1,
        tables: { note: { a: note('a') }, dayTodo: {}, settings: {} },
        singletons: { profile: null }, values: {}, queries: {}, meta: {},
      })
      expect(await store.read(userId)).not.toBeNull()
      await store.clear()
      // after the database delete the store must answer empty, not error.
      expect(await store.read(userId)).toBeNull()
    })
  })
})
