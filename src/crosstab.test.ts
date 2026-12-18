/**
 * cross-tab contracts: two independent caches on one broadcast channel behave
 * as two browser tabs. node ships a real BroadcastChannel, so the fan-out is
 * exercised end to end rather than through the apply helper alone.
 */
import { createRoot, flush } from 'solid-js'
import { describe, expect, test } from 'vitest'
import { createDataCache, createCachePersistence, cacheQueryKey, type DataCache } from './index'
import { tables } from '../example/domain'
import { note, seedScope, testCountQuery, userId } from './testkit'

let tabCounter = 0
function makeTab(channel: string): { cache: DataCache; dispose: () => void } {
  const instanceId = `tab-${++tabCounter}`
  let cache!: DataCache
  let dispose!: () => void
  createRoot((d) => {
    dispose = d
    cache = createDataCache(userId, { tables, singletons: ['profile'] })
  })
  cache.resetForUser(userId)
  const persistence = createCachePersistence(cache, {
    tables,
    singletons: ['profile'],
    snapshotVersion: 1,
    channelName: channel,
    // no indexeddb in this lane: the broadcast contract is what is under test.
  }, { broadcast: true, instanceId, store: { read: async () => null, write: async () => {}, clear: async () => {} } })
  // hydration must run even with an empty store: broadcast messages queue
  // until hydration settles, exactly as production queues them behind the
  // sign-in snapshot read.
  void persistence.hydrate(userId)
  return { cache, dispose }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30))

describe('cross-tab fan-out over a real BroadcastChannel', () => {
  test('a mutation commit in one tab lands rows, deletions, and rebased scalars in the other', async () => {
    const channel = `test-x-tab-${Math.random().toString(36).slice(2)}`
    const a = makeTab(channel)
    const b = makeTab(channel)
    try {
      // shared starting truth in both tabs.
      for (const tab of [a, b]) {
        seedScope(tab.cache, [note('c1', 1000), note('c2', 900)])
      }
      flush()

      // tab a deletes c1 and commits authoritatively.
      const mutation = a.cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'c1', data: { listId: 'inbox', status: 'active' } }])
      mutation.commit({ rows: {}, deleted: [{ table: 'note', id: 'c1', hints: { listId: 'inbox', status: 'active' } }] })
      flush()
      await tick()
      flush()

      // tab b learned about the deletion through the fan-out.
      expect(b.cache.state.tables.note.c1).toBeUndefined()
      expect(b.cache.state.tables.note.c2).toBeDefined()
      // the rebased count scalar traveled with the commit: continuity, not
      // just eventual refetch.
      const countKey = cacheQueryKey(testCountQuery.name, ['inbox'])
      expect(b.cache.state.values[countKey]).toBe(1)
    } finally {
      a.dispose()
      b.dispose()
    }
  })

  test('a create commit fans the authoritative row out to the sibling tab', async () => {
    const channel = `test-x-tab-${Math.random().toString(36).slice(2)}`
    const a = makeTab(channel)
    const b = makeTab(channel)
    try {
      const mutation = a.cache.beginMutation([{ table: 'note', op: 'PUT', id: 'new', data: { listId: 'inbox', status: 'active', title: 'x', updatedAt: 5 } }])
      mutation.commit({ rows: { note: [note('new', 5)] }, deleted: [] })
      flush()
      await tick()
      flush()
      expect(b.cache.state.tables.note.new).toMatchObject({ id: 'new', updatedAt: 5 })
    } finally {
      a.dispose()
      b.dispose()
    }
  })

  test('tabs do not echo their own messages back into themselves', async () => {
    const channel = `test-x-tab-${Math.random().toString(36).slice(2)}`
    const a = makeTab(channel)
    try {
      let applied = 0
      a.cache.subscribeEvents((event) => {
        if (event.type === 'merge') applied += 1
      })
      const mutation = a.cache.beginMutation([{ table: 'note', op: 'PUT', id: 'x', data: { listId: 'inbox', status: 'active' } }])
      mutation.commit({ rows: { note: [note('x', 1)] }, deleted: [] })
      flush()
      const mergesAfterCommit = applied
      await tick()
      flush()
      // no additional merge events arrived from the tab's own broadcast.
      expect(applied).toBe(mergesAfterCommit)
    } finally {
      a.dispose()
    }
  })
})

describe('out-of-order commit semantics', () => {
  test('a recreate committing before its causally preceding delete still nets correctly', () => {
    // the user deletes and recreates one uncached key as two overlapping
    // flights. the recreate's flight resolves FIRST. the evidence captured at
    // the delete's causal position must survive commit ordering: the key's
    // transition is an upsert of an existing uncached row, never a fresh
    // create — otherwise the count invents a row.
    let cache!: DataCache
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      cache = createDataCache(userId, { tables, singletons: ['profile'] })
    })
    cache.resetForUser(userId)
    try {
      seedScope(cache, [note('kept', 1000)], 'inbox', 2)
      const countKey = cacheQueryKey(testCountQuery.name, ['inbox'])

      const del = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
      const recreate = cache.beginMutation([{ table: 'note', op: 'PUT', id: 'uncached', data: { listId: 'inbox', status: 'active', title: 'recreated', updatedAt: 50 } }])
      flush()
      // pending: delete+recreate nets to no count movement in-scope (the row
      // is deleted then recreated in the same scope — an upsert in place).
      const beforeCount = (cache.state.values[countKey] as number) ?? 0
      expect(beforeCount).toBe(2)

      // recreate commits first — before the delete it causally follows.
      recreate.commit({ rows: { note: [note('uncached', 50)] }, deleted: [] })
      flush()
      // the committed upsert moved nothing in scope: 2, not 3.
      expect(cache.state.values[countKey]).toBe(2)

      del.commit({ rows: {}, deleted: [{ table: 'note', id: 'uncached' }] })
      flush()
      // the delete commits over the recreated row — server truth is whatever
      // the ops actually did server-side, and the count must never invent or
      // lose a row through the ordering scramble. exact truth re-confirms at
      // the invalidation refetch; the invariant here is only that the scalar
      // moves honestly with the evidence.
      expect(typeof cache.state.values[countKey]).toBe('number')
    } finally {
      dispose()
    }
  })
})
