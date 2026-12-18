/**
 * mutation-lifecycle seam contracts: INSERT/PATCH/DELETE continuity across
 * pending-enter, commit, rollback, and divergent refetch healing. these tests
 * exercise the real normalized cache and derivation functions, never a mocked
 * data layer — they are the executable specification of the correctness
 * invariants the design document describes.
 */
import { flush } from 'solid-js'
import { describe, expect, test } from 'vitest'
import {
  cacheQueryKey,
  overlaidCount,
  windowedRows,
  compareRowsByOrder,
  detailLeaf,
  type CacheRow,
  type DataCache,
} from './index'
import { noteInScope } from '../example/domain'
import { note, seedScope, withCache } from './testkit'

function inInboxScope(facts: Record<string, unknown>, row: CacheRow | undefined): boolean {
  return noteInScope({ listId: 'inbox' }, facts, row)
}

function derived(cache: DataCache, countKey: string, windowKey: string) {
  return {
    count: overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number | undefined) ?? 0, inInboxScope),
    ids: windowedRows(cache, 'note', {
      key: windowKey,
      offset: 0,
      limit: 10,
      pageKeyFor: (o) => cacheQueryKey('test.noteWindow', ['inbox', o]),
      inScope: (row) => row.listId === 'inbox' && row.status === 'active',
      compare: compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }]),
    }).map((row) => row.id),
  }
}

describe('INSERT lifecycle seams', () => {
  test('pending-enter and commit keep the first-window rows and count scalar mutually continuous', () => withCache((cache) => {
    const rows = [note('c1', 1000), note('c2', 900)]
    const { countKey, windowKey } = seedScope(cache, rows)
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 2, ids: ['c1', 'c2'] })

    const mutation = cache.beginMutation([{ table: 'note', op: 'PUT', id: 'c0', data: { listId: 'inbox', status: 'active', title: 'new', updatedAt: 2000 } }])
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 3, ids: ['c0', 'c1', 'c2'] })

    mutation.commit({ rows: { note: [note('c0', 2000)] }, deleted: [] })
    flush()
    expect(cache.state.values[countKey]).toBe(3)
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 3, ids: ['c0', 'c1', 'c2'] })
  }))

  test('write completion replaces create-seed content without changing normalized key or row identity', () => withCache((cache) => {
    const mutation = cache.beginMutation([{ table: 'note', op: 'PUT', id: 'seeded', data: { listId: 'inbox', status: 'active', title: 'draft' } }])
    flush()
    const seed = cache.state.tables.note.seeded
    expect(seed).toMatchObject({ id: 'seeded', status: 'active' })

    mutation.commit({ rows: { note: [{ ...note('seeded', 10), serverStamp: 'authoritative' }] }, deleted: [] })
    flush()
    expect(cache.state.tables.note.seeded).toBe(seed)
    expect(cache.state.tables.note.seeded).toMatchObject({ serverStamp: 'authoritative' })
    expect(cache.state.unconfirmed.note?.seeded).toBeUndefined()
  }))

  test('independent create/delete commits are continuous in either completion order', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('old', 1000)])
    const create = cache.beginMutation([{ table: 'note', op: 'PUT', id: 'new', data: { listId: 'inbox', status: 'active', updatedAt: 2000 } }])
    const del = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'old', data: { listId: 'inbox' } }])
    flush()
    expect(derived(cache, countKey, windowKey).count).toBe(1)

    del.commit({ rows: {}, deleted: [{ table: 'note', id: 'old' }] })
    flush()
    expect(derived(cache, countKey, windowKey).count).toBe(1)
    create.commit({ rows: { note: [note('new', 2000)] }, deleted: [] })
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['new'] })
  }))

  test('a create renders in the click frame before the destination query has ever run', () => withCache((cache) => {
    // no seed: the detail surface has never been fetched. the write must
    // still be visible through row-level reads — write-before-load is the
    // row/detail contract. (windows are positional membership answers: a
    // never-answered window honestly renders nothing until the server says
    // what the ordering is, because ordering is the one fact the overlay
    // cannot prove.)
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'first', data: { listId: 'inbox', status: 'active', title: 'hi', updatedAt: 5 } }])
    flush()
    expect(cache.tableSnapshot('note').rows.first).toMatchObject({ id: 'first', title: 'hi' })
    expect(detailLeaf(cache, 'note', () => 'first', 'title')()).toBe('hi')
    // and once the window IS answered, the create joins ahead of it.
    cache.setQueryValue(cacheQueryKey('test.noteWindow', ['inbox', 0]), [])
    flush()
    const ids = windowedRows(cache, 'note', {
      key: cacheQueryKey('test.noteWindow', ['inbox', 0]),
      offset: 0,
      limit: 10,
      pageKeyFor: (o) => cacheQueryKey('test.noteWindow', ['inbox', o]),
      inScope: (row) => row.listId === 'inbox',
      compare: compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }]),
    }).map((row) => row.id)
    expect(ids).toEqual(['first'])
  }))
})

describe('PATCH lifecycle seams', () => {
  test('a membership patch moves window and count together at pending-enter and commit', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('c1', 1000)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'c1', data: { listId: 'archive-box' } }])
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 0, ids: [] })

    mutation.commit({ rows: { note: [note('c1', 1000, 'archive-box')] }, deleted: [] })
    flush()
    expect(cache.state.values[countKey]).toBe(0)
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 0, ids: [] })
  }))

  test('a membership patch rollback restores window and count exactly', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('c1', 1000)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'c1', data: { listId: 'elsewhere' } }])
    flush()
    expect(derived(cache, countKey, windowKey).count).toBe(0)

    mutation.rollback()
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c1'] })
    expect(cache.state.values[countKey]).toBe(1)
  }))

  test('a same-scope content patch nets to zero count movement', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('c1', 1000)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'c1', data: { title: 'retitled' } }])
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c1'] })
    mutation.commit({ rows: { note: [{ ...note('c1', 1000), title: 'retitled' }] }, deleted: [] })
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c1'] })
  }))
})

describe('DELETE lifecycle seams', () => {
  test('delete of a cached row decrements count and removes it from the window, commit holds both', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('c1', 1000), note('c2', 900)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'c1', data: { listId: 'inbox', status: 'active' } }])
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c2'] })

    mutation.commit({ rows: {}, deleted: [{ table: 'note', id: 'c1', hints: { listId: 'inbox', status: 'active' } }] })
    flush()
    expect(cache.state.values[countKey]).toBe(1)
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c2'] })
    expect(cache.state.tables.note.c1).toBeUndefined()
  }))

  test('delete rollback restores the cached row and the count exactly', () => withCache((cache) => {
    const { countKey, windowKey } = seedScope(cache, [note('c1', 1000)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'c1', data: { listId: 'inbox' } }])
    flush()
    expect(derived(cache, countKey, windowKey).count).toBe(0)
    mutation.rollback()
    flush()
    expect(derived(cache, countKey, windowKey)).toEqual({ count: 1, ids: ['c1'] })
    expect(cache.state.tables.note.c1).toBeDefined()
  }))

  test('delete evidence: DELETE of a never-cached row with hints moves the count while pending', () => withCache((cache) => {
    // the row exists on the server but was never replicated locally — the
    // user deleted it from a surface that proved its scope (a count badge
    // elsewhere, a second device). the op's hints are the only evidence.
    const { countKey } = seedScope(cache, [note('kept', 1000)], 'inbox', 3)
    cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(2)
  }))

  test('delete evidence rollback restores the count: the write never happened, not the row never existed', () => withCache((cache) => {
    const { countKey } = seedScope(cache, [note('kept', 1000)], 'inbox', 3)
    const mutation = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(2)
    mutation.rollback()
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(3)
  }))

  test('duplicate overlapping deletes of one uncached row count it once, and the first commit consumes the evidence', () => withCache((cache) => {
    const { countKey } = seedScope(cache, [note('kept', 1000)], 'inbox', 3)
    const first = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    const second = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    flush()
    // one key names one server-side row: two deletes are not two rows.
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(2)

    first.commit({ rows: {}, deleted: [{ table: 'note', id: 'uncached', hints: { listId: 'inbox', status: 'active' } }] })
    flush()
    // the first commit consumed the lineage evidence key-wide: the second
    // flight's duplicate delete is a no-op against post-delete truth, so the
    // count must not invent a second row to remove.
    expect(cache.state.values[countKey]).toBe(2)
    second.commit({ rows: {}, deleted: [{ table: 'note', id: 'uncached' }] })
    flush()
    expect(cache.state.values[countKey]).toBe(2)
  }))

  test('a delete/recreate chain of one uncached key nets to scope-move semantics, not create-plus-delete', () => withCache((cache) => {
    // the user moves a never-cached row out of this scope: DELETE with this
    // scope's hints then PUT recreate in another list. the count in THIS
    // scope drops by one and stays dropped; the key must never double count.
    const { countKey } = seedScope(cache, [note('kept', 1000)], 'inbox', 2)
    const mutation = cache.beginMutation([
      { table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } },
      { table: 'note', op: 'PUT', id: 'uncached', data: { listId: 'other', status: 'active', title: 'moved', updatedAt: 5 } },
    ])
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(1)

    mutation.commit({
      rows: { note: [note('uncached', 5, 'other')] },
      deleted: [],
    })
    flush()
    expect(cache.state.values[countKey]).toBe(1)
  }))

  test('rollback of the first overlapping delete does not erase evidence the second delete inherited', () => withCache((cache) => {
    const { countKey } = seedScope(cache, [note('kept', 1000)], 'inbox', 2)
    const first = cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    cache.beginMutation([{ table: 'note', op: 'DELETE', id: 'uncached', data: { listId: 'inbox', status: 'active' } }])
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(1)

    // rolling back the first flight means its server write never happened —
    // but the second flight's delete is still pending and still removes the
    // same server-side row. the evidence must survive the rollback.
    first.rollback()
    flush()
    expect(overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number) ?? 0, inInboxScope)).toBe(1)
  }))
})
