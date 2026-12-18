/** shared test harness: the cache factory and scope seeding used across the
 * contract suites. kept out of any .test.ts file so importing it never
 * re-registers tests. */
import { createRoot, flush } from 'solid-js'
import { createDataCache, cacheQueryKey, countRebase, type CacheQueryDefinition, type CacheRow, type DataCache } from './index'
import { tables, noteInScope } from '../example/domain'

export const userId = 'user1'

export function withCache<T>(run: (cache: DataCache) => T): T {
  let cache!: DataCache
  let dispose!: () => void
  createRoot((d) => {
    dispose = d
    cache = createDataCache(userId, { tables, singletons: ['profile'] })
  })
  cache.resetForUser(userId)
  try {
    return run(cache)
  } finally {
    dispose()
  }
}

export function note(id: string, updatedAt = 1, listId = 'inbox', status: 'active' | 'archived' = 'active'): CacheRow {
  return { id, userId, listId, status, title: `note ${id}`, body: '', updatedAt }
}

/** the count query contract under test. registration matters: the commit-time
 * scalar rebase only reaches keys with a registered definition carrying
 * adjustForCommittedWrites, exactly like the production wiring. */
export const testCountQuery: CacheQueryDefinition<[listId: string], number> = {
  name: 'test.noteCount',
  ttl: 60_000,
  tables: ['note'],
  fetch: () => 0,
  ingest: (cache, result, [listId]) => {
    cache.setQueryValue(cacheQueryKey('test.noteCount', [listId]), result)
  },
  adjustForCommittedWrites: (value, writes, args) =>
    countRebase({
      table: 'note',
      inScope: (facts, row) => noteInScope({ listId: args[0] as string }, facts, row),
    })(value as number, writes, args),
}

export function seedScope(cache: DataCache, rows: CacheRow[], listId = 'inbox', count = rows.length) {
  cache.ingestRows('note', rows, { skipInvalidation: true })
  cache.satisfyQuery(testCountQuery, [listId])
  const countKey = cacheQueryKey('test.noteCount', [listId])
  cache.setQueryValue(countKey, count)
  const windowKey = cacheQueryKey('test.noteWindow', [listId, 0])
  cache.setQueryValue(windowKey, rows.map((row) => String(row.id)))
  flush()
  return { countKey, windowKey }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export async function settleAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}
