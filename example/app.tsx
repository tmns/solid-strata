/**
 * the component layer: how the cache wires into a Solid 2 application. this
 * file is a readable reference rather than a runnable app — it omits routing,
 * styling, and server transport — but every pattern in it is the production
 * shape. read alongside docs/integration.md sections 5-7.
 *
 * the ordering of this file mirrors the wiring order of a real app:
 *   1. module-scope cache construction (NEVER inside a component)
 *   2. persistence creation
 *   3. the signed-in frame owning the session effect
 *   4. surfaces deriving through the overlay
 */
import { createMemo, onCleanup, Show, type JSX } from 'solid-js'
import {
  createDataCache,
  createCachePersistence,
  overlaidCount,
  windowedRows,
  compareRowsByOrder,
  detailLeaf,
  cacheQueryKey,
  type CacheRow,
} from '../src/index'
import { tables } from './domain'
import { createExampleQueries } from './queries'
import { createExampleMutations } from './mutations'
import { createExampleServer } from './server'

// in a real app the server module is your api client; the example reuses its
// in-memory reference implementation. the factory pattern is incidental —
// what matters is that everything below is built once at module scope.
const server = createExampleServer()
export const queries = createExampleQueries(server)
export const mutations = createExampleMutations(server)

// step 1: the cache is session infrastructure, built outside any component.
// constructing reactive infrastructure inside Solid's hydration walk changes
// the hydration id sequence and breaks hydration for the whole app.
export const cache = createDataCache('', { tables, singletons: ['profile'] })

// step 2: persistence wires IndexedDB warm start and cross-tab fan-out in one
// call. sign-out is: await clearDataCacheSession(cache, shape) — memory,
// IndexedDB, and sibling tabs wipe together.
export const persistence = createCachePersistence(cache, {
  tables,
  singletons: ['profile'],
  snapshotVersion: 1,
})

// step 3: the signed-in frame owns the session effect. in production the
// userId is a session accessor inside a createEffect; written linearly here
// because the example passes it as a prop.
export function SignedInFrame(props: { userId: string; children: JSX.Element }) {
  // the ordering contract:
  //   1. resetForUser on every identity change (synchronous complete wipe —
  //      privacy is not a namespace swap)
  //   2. hydrate the persisted snapshot (warm-paint truth)
  //   3. bootstrap refetch racing behind it (exact truth one round trip later)
  if (cache.ownerId() !== props.userId) cache.resetForUser(props.userId)
  queries.bindUser(props.userId)
  void persistence.hydrate(props.userId).then(() => {
    void cache.ensureQuery(queries.bootstrapQuery, props.userId)
  })
  return <>{props.children}</>
}

// step 4: surfaces. everything below derives through the overlay.
export function NoteListSurface(props: { listId: string }) {
  // mount-scoped lifecycle: ensure on mount, hot while mounted (invalidation
  // refetches mounted keys), released on cleanup. cold keys evict later.
  const countKey = cache.keyForQuery(queries.noteCountQuery, [props.listId])
  const windowKey = cacheQueryKey('example.noteWindow', [props.listId, 0])
  void cache.ensureQuery(queries.noteCountQuery, props.listId)
  void cache.ensureQuery(queries.noteWindowQuery, props.listId, 0)
  onCleanup(cache.mountKey(countKey))
  onCleanup(cache.mountKey(windowKey))

  // count and window derive from one computation — they cannot disagree.
  const count = createMemo(() =>
    overlaidCount(cache, 'note',
      () => (cache.state.values[countKey] as number | undefined) ?? 0,
      (facts) => (facts.listId === undefined || facts.listId === props.listId)
        && (facts.status === undefined || facts.status === 'active')))

  const notes = createMemo(() => windowedRows(cache, 'note', {
    key: windowKey,
    offset: 0,
    limit: queries.WINDOW_SIZE,
    pageKeyFor: (offset) => cacheQueryKey('example.noteWindow', [props.listId, offset]),
    inScope: (row) => row.listId === props.listId && row.status === 'active',
    compare: compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }]),
  }))

  // the empty/loading distinction is the query status entry, not the absence
  // of rows: unanswered means truth unknown; a completed empty answer means
  // confirmed empty.
  const answered = createMemo(() => {
    const entry = cache.state.queries[windowKey]
    return entry?.status === 'fresh' || entry?.status === 'stale'
  })

  return (
    <section>
      <h2>{props.listId} ({count()})</h2>
      <Show when={answered()} fallback={<p>loading…</p>}>
        <Show when={notes().length > 0} fallback={<p>nothing here yet</p>}>
          <ul>
            {notes().map((note: CacheRow) => <NoteRow noteId={String(note.id)} />)}
          </ul>
        </Show>
      </Show>
      <button onClick={() => void mutations.createNote(cache, { listId: props.listId, title: 'new note' })}>
        add note
      </button>
    </section>
  )
}

// a row reads leaf-wise: editing the title never re-renders the timestamp,
// and unrelated row writes never re-render this row at all. in a keyed list
// the rows are the live store objects, so DOM identity survives refetches.
export function NoteRow(props: { noteId: string }) {
  const title = detailLeaf(cache, 'note', () => props.noteId, 'title')
  const updatedAt = detailLeaf(cache, 'note', () => props.noteId, 'updatedAt')
  return (
    <li>
      <span>{title() as string}</span>
      <time>{new Date((updatedAt() as number) || 0).toLocaleString()}</time>
      <button onClick={() => void mutations.archiveNote(cache, props.noteId)}>archive</button>
      <button onClick={() => void mutations.deleteNote(cache, props.noteId, { listId: 'inbox', status: 'active' })}>
        delete
      </button>
    </li>
  )
}

export function App() {
  return (
    <SignedInFrame userId="user1">
      <NoteListSurface listId="inbox" />
    </SignedInFrame>
  )
}
