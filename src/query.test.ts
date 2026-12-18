/**
 * query-registry contracts: ttl dedupe, invalidation-driven refetch, causal
 * freshness across overlapping reads, externally issued flights, cold-key
 * eviction, and the awaited-write lane.
 */
import { createRoot, flush } from 'solid-js'
import { describe, expect, test, vi } from 'vitest'
import {
  createDataCache,
  cacheQueryKey,
  externallyIssuedQueryFlight,
  type CacheQueryDefinition,
  type DataCache,
} from './index'
import { tables } from '../example/domain'
import { withCache } from './testkit'

const userId = 'user1'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function settleAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}

function makeRowsQuery(fetch: (listId: string) => Promise<Array<{ id: string }>> | Array<{ id: string }>): CacheQueryDefinition<[listId: string], Array<{ id: string }>> {
  return {
    name: 'test.rows',
    ttl: 60_000,
    tables: ['note'],
    fetch,
    ingest: (cache, result) => {
      cache.ingestRows('note', result.map((row) => ({ ...row, userId })))
    },
  }
}

describe('query registry', () => {
  test('a fresh answer inside ttl dedupes: the fetcher runs once for repeated ensures', () => withCache(async (cache) => {
    let calls = 0
    const query = makeRowsQuery(() => { calls += 1; return [{ id: 'a' }] })
    await cache.ensureQuery(query, 'inbox')
    await cache.ensureQuery(query, 'inbox')
    await cache.ensureQuery(query, 'inbox')
    expect(calls).toBe(1)
  }))

  test('concurrent ensures share one flight', () => withCache(async (cache) => {
    let calls = 0
    const gate = deferred<Array<{ id: string }>>()
    const query = makeRowsQuery(() => { calls += 1; return gate.promise })
    const first = cache.ensureQuery(query, 'inbox')
    const second = cache.ensureQuery(query, 'inbox')
    gate.resolve([{ id: 'a' }])
    await Promise.all([first, second])
    expect(calls).toBe(1)
  }))

  test('table invalidation refetches registered mounted keys', () => withCache(async (cache) => {
    let calls = 0
    const query = makeRowsQuery(() => { calls += 1; return [{ id: `r${calls}` }] })
    const key = cache.keyForQuery(query, ['inbox'])
    await cache.ensureQuery(query, 'inbox')
    const unmount = cache.mountKey(key)
    expect(calls).toBe(1)
    cache.invalidateTables(['note'])
    await settleAsync()
    expect(calls).toBe(2)
    unmount()
  }))

  test('an answer causally started before an invalidation does not land over post-invalidation truth', () => withCache(async (cache) => {
    // the flight begins, an invalidation lands mid-flight, and the late
    // answer must not write pre-invalidation truth over the table. the
    // mounted corrective refetch then lands the fresh answer instead.
    const gate = deferred<Array<{ id: string }>>()
    let calls = 0
    const query = makeRowsQuery(() => {
      calls += 1
      return calls === 1 ? gate.promise : [{ id: 'corrective' }]
    })
    const key = cache.keyForQuery(query, ['inbox'])
    const unmount = cache.mountKey(key)
    const flight = cache.ensureQuery(query, 'inbox')
    cache.invalidateTables(['note'])
    gate.resolve([{ id: 'stale' }])
    await flight
    await settleAsync()
    flush()
    expect(cache.state.tables.note.stale).toBeUndefined()
    expect(cache.state.tables.note.corrective).toBeDefined()
    expect(calls).toBeGreaterThanOrEqual(2)
    unmount()
  }))

  test('an externally issued flight uses its network-issue causality, not promise-attachment time', () => withCache(async (cache) => {
    // a bootstrap-style preflight: the network read started BEFORE an
    // invalidation, so its answer is pre-invalidation truth even though the
    // registry only learns about it afterwards.
    const gate = deferred<Array<{ id: string }>>()
    const causality = cache.captureReadCausality(['note'])
    const networkPromise = gate.promise
    cache.invalidateTables(['note'])
    gate.resolve([{ id: 'pre-invalidation' }])
    const query: CacheQueryDefinition<[listId: string], Array<{ id: string }>> = {
      name: 'test.external',
      ttl: 60_000,
      tables: ['note'],
      fetch: () => externallyIssuedQueryFlight(networkPromise, causality),
      ingest: (c, result) => c.ingestRows('note', result.map((row) => ({ ...row, userId }))),
    }
    const key = cache.keyForQuery(query, ['inbox'])
    cache.mountKey(key)
    await cache.ensureQuery(query, 'inbox')
    await settleAsync()
    expect(cache.state.tables.note['pre-invalidation']).toBeUndefined()
  }))

  test('satisfyQuery marks exact freshness: a covered narrower query does not refetch', () => withCache(async (cache) => {
    let calls = 0
    const query = makeRowsQuery(() => { calls += 1; return [{ id: 'a' }] })
    cache.satisfyQuery(query, ['inbox'])
    await cache.ensureQuery(query, 'inbox')
    expect(calls).toBe(0)
  }))

  test('refreshQuery forces a network read past fresh ttl', () => withCache(async (cache) => {
    let calls = 0
    const query = makeRowsQuery(() => { calls += 1; return [{ id: 'a' }] })
    await cache.ensureQuery(query, 'inbox')
    expect(calls).toBe(1)
    await cache.refreshQuery(query, 'inbox')
    expect(calls).toBe(2)
  }))

  test('resetForUser invalidates in-flight reads and clears every freshness claim', () => withCache(async (cache) => {
    const gate = deferred<Array<{ id: string }>>()
    const query = makeRowsQuery(() => gate.promise)
    const flight = cache.ensureQuery(query, 'inbox')
    cache.resetForUser('user2')
    gate.resolve([{ id: 'wrong-owner' }])
    await flight
    flush()
    expect(cache.state.tables.note['wrong-owner']).toBeUndefined()
    expect(cache.ownerId()).toBe('user2')
    expect(Object.keys(cache.state.queries)).toHaveLength(0)
  }))
})

describe('cold-key eviction', () => {
  test('grace-expired cold keys evict registration, freshness, and value atomically', () => {
    let cache!: DataCache
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      cache = createDataCache(userId, { tables }, { coldKeyGraceMs: 10, evictionScanMs: 5, maxColdKeys: 200 })
    })
    cache.resetForUser(userId)
    try {
      const query = makeRowsQuery(() => [{ id: 'a' }])
      const key = cache.keyForQuery(query, ['inbox'])
      // register without mounting: the key goes cold immediately.
      void cache.ensureQuery(query, 'inbox')
      cache.setQueryValue(key, 42)
      return (async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        flush()
        expect(cache.state.values[key]).toBeUndefined()
        expect(cache.state.queries[key]).toBeUndefined()
      })()
    } finally {
      dispose()
    }
  })

  test('mounted keys never evict', () => {
    let cache!: DataCache
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      cache = createDataCache(userId, { tables }, { coldKeyGraceMs: 10, evictionScanMs: 5 })
    })
    cache.resetForUser(userId)
    try {
      const query = makeRowsQuery(() => [{ id: 'a' }])
      const key = cache.keyForQuery(query, ['inbox'])
      void cache.ensureQuery(query, 'inbox')
      cache.mountKey(key)
      cache.setQueryValue(key, 42)
      return (async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        flush()
        expect(cache.state.values[key]).toBe(42)
      })()
    } finally {
      dispose()
    }
  })
})

describe('awaited-write lane (optimistic: false)', () => {
  test('no overlay while pending; commit ingests authoritative truth in the same batch', () => withCache(async (cache) => {
    cache.ingestRows('note', [{ id: 'kept', userId, listId: 'inbox', status: 'active', updatedAt: 1 }], { skipInvalidation: true })
    flush()
    const mutation = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'kept' }], { optimistic: false })
    flush()
    // visible truth holds at confirmed base: the row is still there.
    expect(cache.tableSnapshot('note').rows.kept).toBeDefined()
    expect(cache.tableSnapshot('note').transitions).toEqual({})

    mutation.commit({ rows: {}, deleted: [{ table: 'note', id: 'kept' }] })
    flush()
    expect(cache.state.tables.note.kept).toBeUndefined()
  }))

  test('no seeds materialize for awaited creates', () => withCache((cache) => {
    const mutation = cache.beginMutation([{ table: 'note', op: 'PUT', id: 'awaited', data: { listId: 'inbox', status: 'active' } }], { optimistic: false })
    flush()
    expect(cache.state.tables.note.awaited).toBeUndefined()
    mutation.commit({ rows: { note: [{ id: 'awaited', userId, listId: 'inbox', status: 'active', updatedAt: 3 }] }, deleted: [] })
    flush()
    expect(cache.state.tables.note.awaited).toMatchObject({ id: 'awaited', updatedAt: 3 })
  }))

  test('awaited delete evidence still captures and consumes like a visible write', () => withCache((cache) => {
    // overlapping lanes: an optimistic duplicate delete of the same uncached
    // key must inherit evidence through the awaited flight and consume it
    // when either commits. causal bookkeeping is visibility-independent.
    const awaited = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox' } }], { optimistic: false })
    const optimistic = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    flush()
    const evidenceKey = 'note:uncached'
    const optimisticMutation = cache.state.pendingByTable.note.find((m) => m.id === optimistic.id)
    expect(optimisticMutation?.deleteEvidence[evidenceKey]?.uncached).toBe(true)
    awaited.commit({ rows: {}, deleted: [{ table: 'note', id: 'uncached' }] })
    flush()
    const stillPending = cache.state.pendingByTable.note.find((m) => m.id === optimistic.id)
    expect(stillPending?.deleteEvidence[evidenceKey]?.consumed).toBe(true)
  }))
})

describe('composite and singleton tables', () => {
  test('composite-keyed PUT materializes with the session user leg and composite id', () => withCache((cache) => {
    cache.beginMutation([{
      table: 'dayTodo',
      op: 'PUT',
      id: 'user1.2026-12-18.t1',
      data: { day: '2026-12-18', todoId: 't1', label: 'read', done: false },
    }])
    flush()
    const row = cache.state.tables.dayTodo['user1.2026-12-18.t1']
    expect(row).toMatchObject({ id: 'user1.2026-12-18.t1', userId: 'user1', day: '2026-12-18', todoId: 't1', label: 'read' })
  }))

  test('singleton-per-user settings key on the session user id', () => withCache((cache) => {
    cache.beginMutation([{ table: 'settings', op: 'PATCH', id: userId, data: { theme: 'dark' } }])
    flush()
    // PATCH on a missing row is a no-op in the overlay — matching the server
    // writer exactly.
    expect(cache.state.tables.settings[userId]).toBeUndefined()
    cache.beginMutation([{ table: 'settings', op: 'PUT', id: userId, data: { theme: 'dark', sortOrder: 'newest' } }])
    flush()
    expect(cache.state.tables.settings[userId]).toMatchObject({ id: userId, userId, theme: 'dark' })
  }))
})
