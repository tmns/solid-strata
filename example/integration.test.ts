/**
 * end-to-end contracts for the example domain: the cache, the query
 * definitions, the mutation helpers, and the example server wired exactly as
 * docs/integration.md describes. these tests double as the executable
 * walkthrough of what using the library looks like.
 */
import { flush } from 'solid-js'
import { describe, expect, test } from 'vitest'
import { createDataCache, cacheQueryKey, overlaidCount, windowedRows, compareRowsByOrder, filteredRows, type DataCache } from '../src/index'
import { tables, noteInScope } from './domain'
import { createExampleServer } from './server'
import { createExampleQueries, noteCountValue, noteWindowIds } from './queries'
import { createExampleMutations } from './mutations'
import { withCache } from '../src/testkit'

const userId = 'user1'

function setup() {
  const server = createExampleServer()
  const queries = createExampleQueries(server)
  queries.bindUser(userId)
  const mutations = createExampleMutations(server)
  return { server, queries, mutations }
}

function derivedInbox(cache: DataCache) {
  const countKey = cacheQueryKey('example.noteCount', ['inbox'])
  const windowKey = cacheQueryKey('example.noteWindow', ['inbox', 0])
  return {
    count: overlaidCount(cache, 'note', () => (cache.state.values[countKey] as number | undefined) ?? 0,
      (facts, row) => noteInScope({ listId: 'inbox' }, facts, row)),
    ids: windowedRows(cache, 'note', {
      key: windowKey,
      offset: 0,
      limit: 5,
      pageKeyFor: (o) => cacheQueryKey('example.noteWindow', ['inbox', o]),
      inScope: (row) => row.listId === 'inbox' && row.status === 'active',
      compare: compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }]),
    }).map((row) => row.id),
  }
}

describe('bootstrap reconciliation', () => {
  test('a cross-device delete cannot survive a warm boot behind a fresh window', () => withCache(async (cache) => {
    const { server, queries } = setup()
    cache.resetForUser(userId)
    await server.applyDataOps(userId, [
      { table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one', updatedAt: 100 } },
      { table: 'note', op: 'PUT', id: 'n2', data: { listId: 'inbox', title: 'two', updatedAt: 200 } },
    ])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    expect(cache.state.tables.note.n2).toBeTruthy()

    // another device deletes n2 server-side. no lane carries tombstones, so
    // only the next bootstrap's inventory can heal this replica.
    await server.applyDataOps(userId, [{ table: 'note', op: 'DELETE', id: 'n2' }])
    await cache.refreshQuery(queries.bootstrapQuery, userId)
    flush()
    expect(cache.state.tables.note.n2).toBeUndefined()
    expect(cache.state.tables.note.n1).toBeTruthy()
  }))

  test('rows outside the bounded windows survive reconciliation through the inventory', () => withCache(async (cache) => {
    const { server, queries } = setup()
    cache.resetForUser(userId)
    // seven inbox notes: the bootstrap window covers five, so n1 and n2 fall
    // outside the row payload — but inside the complete id inventory.
    const ops = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
      table: 'note', op: 'PUT' as const, id: `n${n}`, data: { listId: 'inbox', title: `t${n}`, updatedAt: n * 100 },
    }))
    await server.applyDataOps(userId, ops)
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    // warm the full rows into the cache through the detail lane, as if the
    // user had paged or opened them on a previous session.
    await cache.ensureQuery(queries.noteDetailQuery, 'n1')
    await cache.ensureQuery(queries.noteDetailQuery, 'n2')
    flush()
    expect(cache.state.tables.note.n1).toBeTruthy()

    // the next bootstrap carries only the front window's rows, yet n1/n2 must
    // survive: the inventory proves they still exist server-side.
    await cache.refreshQuery(queries.bootstrapQuery, userId)
    flush()
    expect(cache.state.tables.note.n1).toBeTruthy()
    expect(cache.state.tables.note.n2).toBeTruthy()
  }))
})

describe('example end-to-end', () => {
  test('bootstrap covers counts and windows: no redundant narrow fetches', () => withCache(async (cache) => {
    const { server, queries } = setup()
    cache.resetForUser(userId)
    // server-side fixture: two inbox notes.
    await server.applyDataOps(userId, [
      { table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one', updatedAt: 100 } },
      { table: 'note', op: 'PUT', id: 'n2', data: { listId: 'inbox', title: 'two', updatedAt: 200 } },
    ])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    expect(noteCountValue(cache, 'inbox')).toBe(2)
    expect(noteWindowIds(cache, 'inbox', 0)).toEqual(['n2', 'n1'])
    // the narrower queries were satisfyQuery'd by the broad payload.
    expect(cache.state.queries[cacheQueryKey('example.noteCount', ['inbox'])]?.status).toBe('fresh')
  }))

  test('the full write path: create visible in the click frame, authoritative at commit', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    // one existing inbox note gives the bootstrap window coverage; creates
    // then join the answered window ahead of the backbone in the same frame.
    await server.applyDataOps(userId, [{ table: 'note', op: 'PUT', id: 'existing', data: { listId: 'inbox', title: 'old', updatedAt: 1 } }])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    // a mounted count badge registers the count query; the rebase contract
    // below only applies to keys with a base value, exactly like production.
    await cache.ensureQuery(queries.noteCountQuery, 'inbox')
    flush()
    expect(noteCountValue(cache, 'inbox')).toBe(1)

    const promise = mutations.createNote(cache, { listId: 'inbox', title: 'hello' })
    // synchronously after the call begins, the note is visible — the click
    // frame, no await.
    flush()
    // the create joins the answered window ahead of the backbone — the click
    // frame, no await — sorted by the ordering comparator.
    const visibleIds = derivedInbox(cache).ids
    expect(visibleIds).toHaveLength(2)
    expect(visibleIds[0]).not.toBe('existing')
    const id = await promise
    flush()
    expect(cache.state.tables.note[id]).toMatchObject({ title: 'hello', listId: 'inbox', userId })
    expect(noteCountValue(cache, 'inbox')).toBe(2)
  }))

  test('archive moves count and window together across the commit boundary', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    server.applyDataOps(userId, [{ table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one' } }])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    expect(derivedInbox(cache)).toEqual({ count: 1, ids: ['n1'] })

    const promise = mutations.archiveNote(cache, 'n1')
    flush()
    // pending: gone from the active scope in the same frame.
    expect(derivedInbox(cache)).toEqual({ count: 0, ids: [] })
    await promise
    flush()
    // after commit: still zero, no regression to pre-write truth.
    expect(noteCountValue(cache, 'inbox')).toBe(0)
    expect(derivedInbox(cache)).toEqual({ count: 0, ids: [] })
  }))

  test('move across lists shifts both scopes atomically', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    server.applyDataOps(userId, [{ table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one' } }])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()

    await mutations.moveNote(cache, 'n1', 'work')
    flush()
    expect(noteCountValue(cache, 'inbox')).toBe(0)
    expect(derivedInbox(cache).ids).toEqual([])
    // the other list's surface derives from the same normalized truth: the
    // row is in scope for 'work' immediately through the filtered derivation.
    const workRows = filteredRows(cache, 'note',
      (row) => row.listId === 'work' && row.status === 'active')().map((row) => row.id)
    expect(workRows).toEqual(['n1'])
  }))

  test('delete with cascade removes day todos and reports them authoritatively', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    await server.applyDataOps(userId, [
      { table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one' } },
      { table: 'dayTodo', op: 'PUT', id: `${userId}.2026-12-18.t1`, data: { day: '2026-12-18', todoId: 't1', label: 'review', noteId: 'n1' } },
    ])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    cache.ingestRows('dayTodo', [...server.db.dayTodo.values()].map((row) => ({ ...row })), { skipInvalidation: true })
    flush()
    expect(Object.keys(cache.state.tables.dayTodo)).toHaveLength(1)

    await mutations.deleteNote(cache, 'n1', { listId: 'inbox', status: 'active' })
    flush()
    expect(cache.state.tables.note.n1).toBeUndefined()
    expect(Object.keys(cache.state.tables.dayTodo)).toHaveLength(0)
    expect(noteCountValue(cache, 'inbox')).toBe(0)
  }))

  test('a failed write rolls visible truth back honestly', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    await server.applyDataOps(userId, [{ table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'original' } }])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()

    // sabotage the server: the write will reject.
    const original = server.applyDataOps.bind(server)
    server.applyDataOps = () => Promise.reject(new Error('network down')) as never
    const promise = mutations.updateNote(cache, 'n1', { title: 'optimistic' })
    flush()
    // the optimistic title is visible while the flight is out. consumers read
    // the snapshot derivation: state.tables is confirmed truth only, and a
    // pending PATCH never writes into it — that separation IS the rollback
    // guarantee being exercised here.
    expect(cache.tableSnapshot('note').rows.n1).toMatchObject({ title: 'optimistic' })
    expect(cache.state.tables.note.n1).toMatchObject({ title: 'original' })
    await expect(promise).rejects.toThrow('network down')
    flush()
    // rollback: exact pre-write truth, no residue.
    expect(cache.tableSnapshot('note').rows.n1).toMatchObject({ title: 'original' })
    server.applyDataOps = original
  }))

  test('the awaited-write lane holds confirmed truth until the server resolves', () => withCache(async (cache) => {
    const { server, queries, mutations } = setup()
    cache.resetForUser(userId)
    server.applyDataOps(userId, [{ table: 'note', op: 'PUT', id: 'n1', data: { listId: 'inbox', title: 'one' } }])
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    flush()
    expect(derivedInbox(cache).count).toBe(1)

    let resolveServer: (() => void) | undefined
    const originalApply = server.applyDataOps.bind(server)
    server.applyDataOps = (uid, ops) => new Promise<Awaited<ReturnType<typeof originalApply>>>((resolve) => { resolveServer = () => { void originalApply(uid, ops).then(resolve) } }) as never
    const promise = mutations.deleteNoteAwaited(cache, 'n1')
    flush()
    // no overlay: the note is still visible while the flight is out.
    expect(cache.state.tables.note.n1).toBeDefined()
    resolveServer!()
    await promise
    flush()
    expect(cache.state.tables.note.n1).toBeUndefined()
    server.applyDataOps = originalApply
  }))

  test('composite-keyed todos round-trip through the whole write path', () => withCache(async (cache) => {
    const { queries, mutations } = setup()
    cache.resetForUser(userId)
    await cache.ensureQuery(queries.bootstrapQuery, userId)
    await mutations.addTodo(cache, { day: '2026-12-18', todoId: 't1', label: 'read chapter' })
    flush()
    const key = `${userId}.2026-12-18.t1`
    expect(cache.state.tables.dayTodo[key]).toMatchObject({ label: 'read chapter', done: false })

    await mutations.toggleTodo(cache, { day: '2026-12-18', todoId: 't1', done: true })
    flush()
    expect(cache.state.tables.dayTodo[key]).toMatchObject({ done: true })
  }))
})
