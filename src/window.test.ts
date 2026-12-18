/**
 * window-chain continuity contracts: contiguous page chains, exhaustive short
 * windows, the boundary rule, and the merge-never-resort invariant. these are
 * the derivations that make paginated surfaces continuous with the overlay.
 */
import { flush } from 'solid-js'
import { describe, expect, test } from 'vitest'
import { cacheQueryKey, windowedRows, compareRowsByOrder, type CacheRow, type DataCache } from './index'
import { withCache } from './testkit'

function note(id: string, updatedAt: number, listId = 'inbox'): CacheRow {
  return { id, userId: 'user1', listId, status: 'active', title: id, body: '', updatedAt }
}

const compare = compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }])
const inInbox = (row: CacheRow) => row.listId === 'inbox' && row.status === 'active'

function windowIds(cache: DataCache, offset: number, limit = 3) {
  return windowedRows(cache, 'note', {
    key: cacheQueryKey('test.w', ['inbox', offset]),
    offset,
    limit,
    pageKeyFor: (o) => cacheQueryKey('test.w', ['inbox', o]),
    inScope: inInbox,
    compare,
  }).map((row) => row.id)
}

function seedWindow(cache: DataCache, offset: number, ids: string[], rows: CacheRow[], limit = 3) {
  cache.setQueryValue(cacheQueryKey('test.w', ['inbox', offset]), ids)
  if (rows.length) cache.ingestRows('note', rows, { skipInvalidation: true })
  flush()
}

describe('window chains', () => {
  test('an answered window renders its membership in server order through the overlay', () => withCache((cache) => {
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 300), note('b', 200), note('c', 100)])
    expect(windowIds(cache, 0)).toEqual(['a', 'b', 'c'])
  }))

  test('offset-zero creates sort ahead of the answered backbone', () => withCache((cache) => {
    seedWindow(cache, 0, ['a', 'b'], [note('a', 300), note('b', 200)])
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'fresh', data: { listId: 'inbox', status: 'active', updatedAt: 400 } }])
    flush()
    expect(windowIds(cache, 0)[0]).toBe('fresh')
  }))

  test('exhaustive chains keep member positions when local edits change ordering leaves', () => withCache((cache) => {
    // the backbone is positional server truth. when the chain is provably
    // complete (a short window), editing a member row's ordering leaf does
    // not reorder it: the merge never re-sorts the backbone, and the
    // invalidation refetch owns exact positioning one round trip later.
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 300), note('b', 200), note('c', 100)], 5)
    cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'c', data: { updatedAt: 999 } }])
    flush()
    expect(windowIds(cache, 0, 5)).toEqual(['a', 'b', 'c'])
  }))

  test('non-exhaustive chains re-sort by comparator as best-available truth', () => withCache((cache) => {
    // when the chain is full, positions beyond it are unproven — and the edit
    // IS server truth one commit later, so the continuous path re-sorts by
    // comparator as the best available approximation until the refetch
    // confirms. this is deliberate, and documents the difference from the
    // exhaustive merge.
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 300), note('b', 200), note('c', 100)])
    cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'c', data: { updatedAt: 999 } }])
    flush()
    expect(windowIds(cache, 0)).toEqual(['c', 'a', 'b'])
  }))

  test('a create older than the newest answered row does not join a full window', () => withCache((cache) => {
    // offset-zero creates join ahead of the first answered row only. anything
    // sorting behind it has no server position evidence and waits for the
    // refetch — the window never invents positions.
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 300), note('b', 200), note('c', 100)])
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'fresh', data: { listId: 'inbox', status: 'active', updatedAt: 250 } }])
    flush()
    expect(windowIds(cache, 0)).toEqual(['a', 'b', 'c'])
  }))

  test('membership patches move rows in and out of the window through the same overlay', () => withCache((cache) => {
    seedWindow(cache, 0, ['a', 'b'], [note('a', 300), note('b', 200)])
    const mutation = cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'a', data: { status: 'archived' } }])
    flush()
    expect(windowIds(cache, 0)).toEqual(['b'])
    mutation.rollback()
    flush()
    expect(windowIds(cache, 0)).toEqual(['a', 'b'])
  }))

  test('contiguous page chains: page 2 renders against the membership of pages 0 and 1', () => withCache((cache) => {
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 600), note('b', 500), note('c', 400)])
    seedWindow(cache, 3, ['d', 'e', 'f'], [note('d', 300), note('e', 200), note('f', 100)])
    expect(windowIds(cache, 3)).toEqual(['d', 'e', 'f'])
  }))

  test('an exhaustive short window admits creates sorting BEHIND the answered rows', () => withCache((cache) => {
    // the first page came back short (2 rows under a limit of 3): the server
    // answer is complete. a create sorting after the answered rows — here an
    // older updatedAt — is still a member of the complete result set, and the
    // exhaustive chain is the only shape that can place it without a refetch.
    seedWindow(cache, 0, ['a', 'b'], [note('a', 300), note('b', 200)])
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'tail', data: { listId: 'inbox', status: 'active', updatedAt: 50 } }])
    flush()
    expect(windowIds(cache, 0)).toEqual(['a', 'b', 'tail'])
  }))

  test('a full (non-exhaustive) window does NOT admit rows sorting behind it', () => withCache((cache) => {
    // full first page: position proofs are required beyond it. a create
    // sorting behind the backbone cannot join — the server may have rows
    // between here and there that the chain cannot see.
    seedWindow(cache, 0, ['a', 'b', 'c'], [note('a', 300), note('b', 200), note('c', 100)])
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'tail', data: { listId: 'inbox', status: 'active', updatedAt: 50 } }])
    flush()
    expect(windowIds(cache, 0)).not.toContain('tail')
  }))

  test('exhaustive chains merge joining rows by comparator without re-sorting the backbone', () => withCache((cache) => {
    // answered order is a,c,b (server order is positional truth, NOT sort
    // order — an az ordering with locale collation is the classic case).
    // joining rows splice in by comparator; the backbone never re-sorts.
    // the window answers 3 rows under a limit of 5, so it is exhaustive.
    seedWindow(cache, 0, ['a', 'c', 'b'], [note('a', 300), note('c', 250), note('b', 200)], 5)
    cache.beginMutation([{ table: 'note', op: 'PUT', id: 'j', data: { listId: 'inbox', status: 'active', updatedAt: 275 } }])
    flush()
    const ids = windowIds(cache, 0, 5)
    // backbone order preserved exactly: a before c before b.
    expect(ids.indexOf('a')).toBeLessThan(ids.indexOf('c'))
    expect(ids.indexOf('c')).toBeLessThan(ids.indexOf('b'))
    // j (275) sorts between a (300) and c (250) by comparator.
    expect(ids.indexOf('j')).toBeGreaterThan(ids.indexOf('a'))
    expect(ids.indexOf('j')).toBeLessThan(ids.indexOf('c'))
  }))

  test('rows patched into scope join exhaustive chains; rows patched out leave', () => withCache((cache) => {
    seedWindow(cache, 0, ['a'], [note('a', 300), { ...note('out', 100), status: 'archived' }])
    // 'out' is confirmed but out of scope; patching it active joins the chain.
    const mutation = cache.beginMutation([{ table: 'note', op: 'PATCH', id: 'out', data: { status: 'active' } }])
    flush()
    expect(windowIds(cache, 0)).toContain('out')
    mutation.rollback()
    flush()
    expect(windowIds(cache, 0)).not.toContain('out')
  }))

  test('non-contiguous windows render only their own answered membership', () => withCache((cache) => {
    // page 3 answered without pages 0-2: no chain coverage, so the window is
    // exactly its own answer — never a slice of accumulated table rows.
    seedWindow(cache, 3, ['d', 'e'], [note('d', 300), note('e', 200)])
    cache.ingestRows('note', [note('zzz-unrelated', 999)], { skipInvalidation: true })
    flush()
    expect(windowIds(cache, 3)).toEqual(['d', 'e'])
  }))
})
