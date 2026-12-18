/**
 * query definitions for the example domain. every definition declares its
 * ttl, the tables whose invalidation touches it, a fetcher, and an ingest
 * that turns the payload into normalized rows and scalar values. count
 * queries additionally declare adjustForCommittedWrites through countRebase
 * — the continuity contract that keeps scalars exact across the commit
 * boundary instead of regressing to pre-write truth until the refetch lands.
 */
import {
  cacheQueryKey,
  countRebase,
  ingestWindowRows,
  type CacheQueryDefinition,
  type DataCache,
} from '../src/index'
import { noteInScope, noteScopeFromArgs, type NoteRow, type SettingsRow } from './domain'
import type { ExampleServer } from './server'

export type BootstrapPayload = ReturnType<ExampleServer['fetchBootstrap']>
export type NoteWindowPayload = { ids: string[]; rows: NoteRow[] }

export type ExampleQueries = ReturnType<typeof createExampleQueries>

export function createExampleQueries(server: ExampleServer) {
  const WINDOW_SIZE = 5

  // the example server is deliberately single-user per app instance; the
  // query module binds the session user at sign-in. a real backend derives
  // ownership from the session on every call and the client never passes it.
  let currentUserId = ''

  /** the broad signed-in payload. one round trip covers the first paint of
   * every shell surface: the rows themselves, per-list counts, and the front
   * window membership of every list. narrower queries whose answers are
   * provably covered get satisfyQuery'd so they never refetch redundantly. */
  const bootstrapQuery: CacheQueryDefinition<[userId: string], BootstrapPayload> = {
    name: 'example.bootstrap',
    ttl: 30_000,
    tables: ['note', 'settings'],
    fetch: async (userId) => server.fetchBootstrap(userId),
    ingest: (cache, payload, [userId]) => {
      // the bounded row payload cannot prove absence by itself, but the paired
      // lightweight inventory can: it is the exact id set from the same read.
      // reconcile only rows in the proven scope (this user's notes) so a
      // cross-device delete cannot survive a warm boot behind a still-fresh
      // window. rows outside the windows but inside the inventory keep their
      // cached copies; unconfirmed create seeds are never reconciled away.
      cache.ingestRows('note', payload.notes, {
        presentKeys: payload.noteIds,
        removeMissing: (_key, row) => row.userId === userId,
      })
      if (payload.settings) cache.ingestRows('settings', [payload.settings])
      for (const [listId, count] of Object.entries(payload.counts)) {
        cache.setQueryValue(cacheQueryKey('example.noteCount', [listId]), count)
        cache.satisfyQuery(noteCountQuery, [listId])
      }
      for (const [listId, ids] of Object.entries(payload.windows)) {
        cache.setQueryValue(cacheQueryKey('example.noteWindow', [listId, 0]), ids)
        cache.satisfyQuery(noteWindowQuery, [listId, 0])
      }
    },
  }

  const noteCountQuery: CacheQueryDefinition<[listId: string], number> = {
    name: 'example.noteCount',
    ttl: 60_000,
    tables: ['note'],
    fetch: async (listId) => server.fetchNoteCount(currentUserId, listId),
    ingest: (cache, result, [listId]) => {
      cache.setQueryValue(cacheQueryKey('example.noteCount', [listId]), result)
    },
    adjustForCommittedWrites: (value, writes, args) =>
      countRebase({
        table: 'note',
        inScope: (facts, row) => noteInScope(noteScopeFromArgs(args), facts, row),
      })(value as number, writes, args),
  }

  const noteWindowQuery: CacheQueryDefinition<[listId: string, offset: number], NoteWindowPayload> = {
    name: 'example.noteWindow',
    ttl: 60_000,
    tables: ['note'],
    fetch: async (listId, offset) => server.fetchNoteWindow(currentUserId, listId, offset, WINDOW_SIZE),
    ingest: (cache, payload, [listId, offset]) => {
      // window reads are observational snapshots, not write events: rows
      // entering through them must not invalidate sibling windows in flight,
      // or adjacent prefetch lanes cascade corrective refetches. the ordered
      // membership ids are the query value; rows stay normalized.
      ingestWindowRows(cache, 'note', payload.rows, cacheQueryKey('example.noteWindow', [listId, offset]))
    },
  }

  const noteDetailQuery: CacheQueryDefinition<[noteId: string], NoteRow | null> = {
    name: 'example.noteDetail',
    ttl: 30_000,
    tables: ['note'],
    fetch: async (noteId) => server.fetchNoteDetail(currentUserId, noteId),
    ingest: (cache, row) => {
      if (row) cache.ingestRows('note', [row])
    },
  }

  const settingsQuery: CacheQueryDefinition<[], SettingsRow | null> = {
    name: 'example.settings',
    ttl: 300_000,
    tables: ['settings'],
    fetch: async () => server.fetchSettings(currentUserId),
    ingest: (cache, row) => {
      if (row) cache.ingestRows('settings', [row])
    },
    retainWhenCold: true,
  }

  function bindUser(userId: string) {
    currentUserId = userId
  }

  return {
    WINDOW_SIZE,
    bootstrapQuery,
    noteCountQuery,
    noteWindowQuery,
    noteDetailQuery,
    settingsQuery,
    bindUser,
  }
}

/** convenience: typed read helpers a component actually uses. */
export function noteCountValue(cache: DataCache, listId: string): number | undefined {
  return cache.state.values[cacheQueryKey('example.noteCount', [listId])] as number | undefined
}

export function noteWindowIds(cache: DataCache, listId: string, offset: number): string[] | undefined {
  return cache.state.values[cacheQueryKey('example.noteWindow', [listId, offset])] as string[] | undefined
}
