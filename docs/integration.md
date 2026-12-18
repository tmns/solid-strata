# Integration guide

How to wire solid-strata into your app. The [example/](../example/) directory is the executable version of this guide — a complete notes domain with tests — and you should expect to copy its structure. Read this whole document before writing code; several requirements are not obvious from the API surface, and deviating from them is how the invariants break.

## 0. Prerequisites

- Solid 2 (`solid-js` and `@solidjs/web` ≥ 2.0). Nothing else — the library has no runtime dependencies.
- A backend that implements [server-contract.md](server-contract.md), or the willingness to write one. It's a few hundred lines for a typical app.
- Copy `src/` into your project.

## 1. Declare your tables

One module-level declaration, created once:

```ts
import { defineTables } from './solid-strata'

export const tables = defineTables({
  note:     { key: ['id'], membershipFields: ['listId', 'status'] },
  settings: { key: ['userId'] },                 // one row per user
  dayTodo:  { key: ['userId', 'day', 'todoId'] }, // composite key
})
```

**Key shapes.** `['id']` is an ordinary row-keyed table. `['userId']` is a per-user singleton table (settings, profile-ish rows) — one row per user, keyed by the session user id itself. `['userId', ...dims]` is a composite-keyed table; the literal column `userId` binds to the session at runtime and **must be first** (the wire format joins columns with dots in key order).

**Membership fields** are the scalar fields your counts and windows filter on — the fields that decide whether a row is inside a scoped collection. This declaration is what lets the continuity machinery track membership for rows it has never cached. Choose exactly the fields your scope evaluators read: no more (every field is tracked through evidence capture and replay), no fewer (a scope dimension you don't declare cannot maintain count continuity for uncached rows).

## 2. Build the cache at module scope

```ts
import { createDataCache } from './solid-strata'

export const cache = createDataCache('', { tables, singletons: ['profile'] })
```

**Critical:** the cache is session infrastructure, built outside any component. Do not create it inside a component or a hydrating tree — constructing reactive infrastructure inside Solid's hydration walk changes the hydration id sequence and breaks hydration for the app. Build it at module scope; it starts ownerless and adopts the user at sign-in.

Singletons are named scalar-ish values that aren't normalized rows (the viewer's own profile, feature flags). They're persisted and broadcast like everything else.

## 3. Define queries

A query definition is the contract for one read: what it fetches, how fresh it stays, which tables invalidate it, and how its payload enters the replica.

```ts
import { cacheQueryKey, countRebase, type CacheQueryDefinition } from './solid-strata'

export const noteCountQuery: CacheQueryDefinition<[listId: string], number> = {
  name: 'myapp.noteCount',
  ttl: 60_000,
  tables: ['note'],                          // invalidations of these tables touch this query
  fetch: (listId) => api.fetchNoteCount(listId),
  ingest: (cache, result, [listId]) => {
    cache.setQueryValue(cacheQueryKey('myapp.noteCount', [listId]), result)
  },
  adjustForCommittedWrites: (value, writes, args) =>
    countRebase({
      table: 'note',
      inScope: (facts) =>
        (facts.listId === undefined || facts.listId === args[0]) &&
        (facts.status === undefined || facts.status === 'active'),
    })(value as number, writes, args),
}
```

The pieces that matter:

**`ingest` is where payloads enter the replica.** Rows go through `cache.ingestRows`; scalars go through `cache.setQueryValue`. Nothing enters the cache except through these two paths — that is what keeps every consumer consistent.

**`adjustForCommittedWrites` is the count continuity contract.** It prevents the 5 → 4 → 5 → 4 flicker when a write commits (see design.md §3.2). Use the `countRebase` helper; the `inScope` evaluator is your application logic. It receives composed membership facts where `undefined` means "local evidence cannot say" — treat unknown as in-scope, because a row the user could act on in this scope counts until the refetch re-confirms exact truth.

**Every count-shaped query needs the rebase.** Queries without it heal through invalidation refetch — correct, but with a regression frame. Windows (id arrays) generally heal that way too and that's fine; counts are where regression is visible.

**Prefetch coverage.** When a broad payload (a bootstrap) provably covers a narrower query's answer, call `cache.satisfyQuery(query, args)` after writing the value — it marks exact freshness so the narrow query never refetches redundantly. Only do this when coverage is provable; satisfying a query you didn't actually answer leaves it marked fresh when it isn't.

**Reconciliation: how cross-device deletes heal.** No lane in this architecture carries tombstones — a mutation response deletes rows only in the tab that committed it (and its siblings via broadcast). A replica that paged a row in weeks ago and never hears otherwise would show it forever. The bootstrap is the healing horizon: pair the bounded row payload with a complete lightweight id inventory for the proven scope and ingest with `removeMissing`/`presentKeys`:

```ts
cache.ingestRows('note', payload.notes, {
  presentKeys: payload.noteIds,          // every id in the proven scope
  removeMissing: (_key, row) => row.userId === userId,  // exactly the proven scope
})
```

Any cached row inside the scope but absent from both the rows and the inventory is deleted locally, and the resulting invalidation refetches the counts and windows it belonged to. Two requirements: the scope predicate must match the inventory's scope exactly (narrower deletes too little, wider deletes rows the read knows nothing about), and the inventory must be complete for that scope even when the row payload is bounded — otherwise rows outside the fetched windows are incorrectly deleted. Unconfirmed create seeds are never reconciled away. The example domain demonstrates this end to end, and `example/integration.test.ts` pins both directions.

## 4. Write mutations

The write path is always this exact shape (see [example/mutations.ts](../example/mutations.ts)):

```ts
async function createNote(input: { listId: string; title: string }) {
  const id = crypto.randomUUID()
  const ops = [{ table: 'note', op: 'PUT' as const, id, data: { listId: input.listId, status: 'active', title: input.title } }]
  const mutation = cache.beginMutation(ops)
  try {
    const result = await api.applyDataOps(ops)
    mutation.commit(result)
    return id
  } catch (error) {
    mutation.rollback()
    throw error
  }
}
```

**`beginMutation` is synchronous and the overlay is live immediately**, in the same frame as the click. No `createResource`, no action holds, no loading state between input and result.

**Creates need client-generated ids** (uuid/ULID — anything unique without dots). The seed materializes immediately; the server's readback replaces it with authoritative truth at commit, preserving object identity.

**DELETE ops should carry membership hints** in `data` — whatever the client knows about the row's scope (`listId`, `status`). For cached rows the cache already knows; for uncached rows these hints are the only continuity evidence. Passing them is cheap and always correct.

**The awaited-write lane:** `beginMutation(ops, { optimistic: false })` skips the overlay entirely — visible state holds at confirmed truth until the server resolves, then commit ingests authoritatively in one batch. Use it for writes whose optimistic result would mislead the user (destructive irreversible actions, genuinely uncertain outcomes). Causal bookkeeping is identical either way.

**Never write into the cache outside these two paths** (`beginMutation` for user writes, `ingestRows`/`setQueryValue` inside query ingests for server reads). The invariant that every consumer shares one derivation depends on it.

## 5. Read in components

```tsx
import { overlaidCount, windowedRows, compareRowsByOrder, detailLeaf, cacheQueryKey } from './solid-strata'

function NoteList(props: { listId: string }) {
  // mount-scoped query lifecycle: ensure on mount, hot while mounted
  // (invalidation refetches mounted keys), released on cleanup.
  const countKey = cache.keyForQuery(noteCountQuery, [props.listId])
  const windowKey = cacheQueryKey('example.noteWindow', [props.listId, 0])
  void cache.ensureQuery(noteCountQuery, props.listId)
  void cache.ensureQuery(noteWindowQuery, props.listId, 0)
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
    limit: WINDOW_SIZE,
    pageKeyFor: (offset) => cacheQueryKey('example.noteWindow', [props.listId, offset]),
    inScope: (row) => row.listId === props.listId && row.status === 'active',
    compare: compareRowsByOrder([{ leaf: 'updatedAt', direction: 'desc' }]),
  }))

  return <For each={notes()}>{(note) => <NoteRow note={note} />}</For>
}
```

The `windowedRows` options need care: `key` is the query key holding this page's answered id array, `limit` is the page size the windows were fetched with, and `pageKeyFor` encodes your key structure so the derivation can walk sibling pages — the exhaustive-chain continuity semantics in api.md depend on it. `inScope` and `compare` must match the server query's WHERE and ORDER BY; they are the client projection of the same scope.

Reading rules:

- **Read through the derivation helpers** (`rowsRecord`, `windowedRows`, `overlaidCount`, `detailLeaf`) — never `cache.state.tables` directly. `state.tables` is confirmed-only truth; the overlay is what users see. (The one legitimate use of raw state is identity comparison, and `rowIdentity` wraps it.)
- **Rows are live store objects.** Read them inside tracked scopes, never mutate them, and don't let them escape into non-reactive caches without cloning.
- **The empty/loading distinction is the query status entry**, not the absence of rows. `undefined` scalar means never answered; a completed fetch means confirmed. Check `cache.state.queries[key]` when the distinction matters for your empty states.
- **`mountKey` makes a key hot**: invalidation refetches it while mounted. Unmounting releases; cold keys evict after a grace period (correctness semantics in design.md §3.5). `pinKey` retains a value against eviction without making it a fetch owner — use it only when a paired mounted query is the healing lane.

## 6. Bootstrap and sign-in

The session effect, in whatever component owns your signed-in frame:

```ts
createEffect(() => {
  const userId = session.userId
  if (cache.ownerId() !== userId) cache.resetForUser(userId)
  if (!userId) return
  void persistence.hydrate(userId).then(() => {
    void cache.ensureQuery(bootstrapQuery, userId)
  })
})
```

Ordering notes:

- Fire the bootstrap fetch as early as possible — it can race the IndexedDB hydration because rows enter through `ingestRows` either way and the merge is order-independent. (If you need strict control, the bootstrap payload is authoritative and newer than the snapshot; hydration first is the conservative order.)
- `resetForUser` on every identity change, including sign-out (pass `''`). It synchronously wipes all state and invalidates in-flight reads.

## 7. Persistence and multi-tab

```ts
import { createCachePersistence } from './solid-strata'

const persistence = createCachePersistence(cache, {
  tables,
  singletons: ['profile'],
  snapshotVersion: 1,   // bump when query-key semantics change; old snapshots discard
})
```

That single call gives you: IndexedDB persistence per user (debounced writes, flushed on page hide), BroadcastChannel fan-out to sibling tabs, malformed-message rejection, echo suppression, and hydration. Sign-out is:

```ts
import { clearDataCacheSession } from './solid-strata'
await clearDataCacheSession(cache, shape)   // wipes memory, idb, and sibling tabs
```

**Quota shaping.** If your replica can grow large (detail rows are the classic unbounded table), use `prepareSnapshot` to bound what persists. The canonical pattern — keep a recency ledger in `collectMeta`, shed the oldest evictable rows increasingly aggressively on each attempt:

```ts
const accessOrder = new Map<string, number>()
cache.subscribeEvents((event) => {
  if (event.type === 'keyAccess') accessOrder.set(event.key, event.at)
})

createCachePersistence(cache, {
  tables, singletons: ['profile'], snapshotVersion: 1,
  collectMeta: () => ({ detailAccess: Object.fromEntries(accessOrder) }),
  prepareSnapshot: (snapshot, attempt) => {
    if (attempt === 0) return snapshot
    // attempts 1 and 2 run after QuotaExceededError: shed progressively more.
    const keep = attempt === 1 ? 50 : 10
    const tables = { ...snapshot.tables, detail: {} }
    // ...retain only the `keep` most-recently-accessed detail rows
    return { ...snapshot, tables }
  },
})
```

**What never persists:** pending ops and unconfirmed create seeds. Reloading mid-flight shows confirmed truth, and the write's failure or success is discovered through revalidation. This is deliberate — durable uncommitted-write semantics are a sync engine's job, and the design rejects them (design.md §4).

## 8. Server-originated writes

When your server writes rows outside any client session (background jobs, admin actions, a second device), clients learn through invalidation. The baseline is TTL + focus revalidation:

```ts
window.addEventListener('focus', () => cache.revalidateStaleMounted())
```

For lower latency, add an invalidation push lane: a websocket (or SSE) that carries `{tables: [...]}` per user, and call `cache.invalidateTables(message.tables)` on receipt. **Send invalidations, not rows** — the refetch through your authorized read endpoints is the correctness-preserving part, and pushed rows would bypass it. Keep TTL/polling as the permanent fallback; push is a latency optimization, never the only healing path.

For a write the user is actively waiting on (a generation job finishing on the detail screen they're watching), use `refreshQuery` — it forces a network read past fresh TTL, which is the right lane for server-originated changes the user is watching for.

**Cursor-style sync.** If your app has a notification/message lane ordered by a server cursor, the recipe is: keep the cursor in `state.values` (it persists and broadcasts like any scalar), fetch "changes since cursor" on a focus/interval timer, ingest rows through the normal path, then advance the cursor with `setQueryValue`. Because the cursor rides the same persistence and fan-out lanes as everything else, a second tab resumes from where the first one got to, and a reload never replays already-ingested rows. Treat the cursor as a read position, not as truth: the ingested rows are authoritative, and the cursor only tracks how far you have read.

## 9. SSR notes

The cache works isomorphically with one rule: **each server request gets its own inert cache** — never share the module-level cache across requests. The standard pattern is a request-local shell on the server (rows never enter it because fetchers don't fire server-side, or they fire per-request if you prefetch) and the real module-level singleton in the browser. Keep the provider/owner shape identical on both sides or hydration ids diverge.

## 10. What to do when something looks wrong

1. **Count flickers or contradicts the list** → your count query is missing `adjustForCommittedWrites`, or its `inScope` doesn't match the window's filter, or the server isn't sending membership `hints` with deletions.
2. **Deleted rows reappear** → the server didn't report cascade deletions in `deleted`, or a read endpoint returned stale rows after the write (read-your-writes: the invalidation refetch must hit the authoritative store, not a lagging replica).
3. **A create flashes then vanishes** → the server response didn't include the created row in `rows`, so the commit had no authoritative replacement for the seed.
4. **Warm reload shows ancient data as fresh** → you bumped query semantics without bumping `snapshotVersion`.
5. **Rows appear in the wrong account** → `resetForUser` isn't wired to your auth lifecycle, or `clearDataCacheSession` isn't called on sign-out.

If none of these apply, find the closest contract test and diff your wiring against it.
