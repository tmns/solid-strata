# API reference

Every export, organized by layer. Signatures are abbreviated for readability; the source is fully typed and the types are part of the contract. Anything not listed here is internal.

## Tables and keys

### `defineTables(config: TablesConfig): TableHelpers`

Bind your table declarations into the helper set the cache and every derivation share. Create once at module scope, pass to `createDataCache`.

```ts
type TableConfig = {
  key: readonly string[]              // ['id'] | ['userId'] | ['userId', ...dims]
  membershipFields?: readonly string[] // scope-deciding scalar fields
}
```

Key rules: `['id']` ordinary rows; `['userId']` one row per user (singleton table); composite keys must lead with the literal `'userId'`. Key column values may never contain dots. `membershipFields` should be exactly the fields your count/window scope evaluators read.

The returned helpers are mostly internal, but these are part of the public contract:

- `tables.keyForRow(table, row)` / `keyForOp(table, op, userId)` — canonical normalized keys.
- `tables.materializeOpRow(table, op, userId)` — the row a PUT materializes optimistically.
- `tables.computeTableSnapshot(...)` — pure snapshot computation, exposed for testing.

### `compositeKey(parts: readonly string[]): string` / `parseCompositeKey(keyCols, opId, userId)`

The wire key format: dot-joined columns, userId first. Use `compositeKey` when building composite-table op ids in mutations.

### Scope helpers

`transitionDelta(transition, inScope)` — one key's scoped membership delta (-1/0/1) from a transition. `fieldInScope(factValue, scopeValue, {includeNull?})` — the conventional unknown-is-in-scope fallback for one dimension: `undefined` facts count as in-scope, `null` is a real value your app may give meaning.

## The cache

### `createDataCache(initialUserId: string, config: DataCacheConfig, options?: CacheLifecycleOptions): DataCache`

```ts
type DataCacheConfig = { tables: TableHelpers; singletons?: readonly string[] }
type CacheLifecycleOptions = {
  coldKeyGraceMs?: number   // default 5min: unmounted keys evict after this
  maxColdKeys?: number      // default 200: cold-key population cap
  evictionScanMs?: number   // default 60s
}
```

Build once at module scope, outside any component. Starts ownerless; call `resetForUser` when the session resolves.

### Reading

- **`cache.tableSnapshot(table): TableSnapshot`** — the single per-table `base ⊕ pending` derivation. `rows` is the visible record (live base object when nothing pending — iterate in tracked scope, costs nothing); `transitions` carries membership facts for op-touched keys. Reactive; read inside tracked scopes. Most consumers should use the derive.ts helpers instead.
- **`cache.state`** — the raw store. `state.tables` is confirmed-only truth (never read it for rendering — use the derivations); `state.values[key]` query scalars; `state.queries[key]` freshness entries; `state.singletons[name]`.
- **`cache.ownerId(): string`**

### Writing (server reads)

- **`cache.ingestRows(table, rows, meta?): boolean`** — the only way confirmed rows enter. Returns whether confirmed state actually changed (identical payloads are free: no invalidation, no broadcast). Meta: `sourceKey` (the query key whose response this is — prevents fetch loops), `deletedKeys`, `overwriteUnconfirmed` (write-commit ingestion), `removeMissing`/`presentKeys` (exact window reconciliation — see the note below), `skipInvalidation` (cross-tab/restore lanes).

> **`presentKeys` are cache keys, not database ids.** For a table keyed `['id']` they are the same string, but for composite tables (`['userId', 'day', 'todoId']`) the inventory entries must be composite keys in the canonical wire format (`userId.day.todoId`) — the same shape mutation op ids already use. Getting this wrong is silent and destructive: raw ids never match composite keys, so every in-scope row outside the row payload reconciles away. The server-side inventory query should build keys with the same column order the table config declares.
- **`cache.mergeRows(table, rows, meta?)`** — alias of ingestRows.
- **`cache.setSingleton(name, value)`** / **`cache.setQueryValue(key, value)`** — scalar writes. Leaf-merge into existing containers; no-op when content-identical.

### Writing (user mutations)

- **`cache.beginMutation(ops: CacheWriteOp[], options?): CacheMutationHandle`** — synchronously enters the pending lane; overlay is live in the same frame. `options.optimistic: false` selects the awaited-write lane (no overlay, identical causal bookkeeping). Returns `{id, commit, rollback}`.
- **`commit(result?: CacheMutationResult)`** — ingests authoritative state in one batch: `rows` replace seeds/materializations, `deleted` removes rows and consumes evidence, registered count scalars rebase through `adjustForCommittedWrites`, invalidations fire. Call with the server's exact response.
- **`rollback()`** — exact pre-write state. Never throws; safe to call once.

### Query registry

- **`cache.defineQuery(definition)`** — register a query definition (usually implicit via ensureQuery).
- **`cache.keyForQuery(definition, args): string`** — the canonical key.
- **`cache.ensureQuery(definition, ...args): Promise<boolean>`** — fetch if stale/missing/ttl-expired; dedupes concurrent and fresh-within-ttl calls.
- **`cache.refreshQuery(definition, ...args)`** — force a network read past fresh ttl. The lane for server-originated writes the user is waiting on.
- **`cache.satisfyQuery(definition, args, updatedAt?)`** — mark exact freshness for a query whose answer a broader payload provably covered.
- **`cache.mountKey(key): () => void`** — hot while mounted: invalidation refetches it. Returns the release.
- **`cache.pinKey(key): () => void`** — eviction protection without fetch ownership.
- **`cache.invalidateTables(tables, exceptKey?)`** — bump causality watermarks, mark dependent entries stale, refetch mounted keys.
- **`cache.revalidateStaleMounted()`** — focus/visibility lane: refetch every mounted key that's stale or ttl-expired.
- **`cache.captureReadCausality(tables)`** + **`externallyIssuedQueryFlight(promise, causality)`** — for reads whose network issue happens outside the registry (bootstrap preflights). The causality token is opaque; capture before issuing the request.

### Lifecycle

- **`cache.resetForUser(userId)`** — synchronous complete wipe + generation bump. Call on every identity change including sign-out (`''`).
- **`cache.restoreQueryEntries(entries)`** — rehydrate freshness entries (persistence uses this; entries carry no causality tokens by design).
- **`cache.subscribeEvents(listener): unsubscribe`** — the control-plane event stream (merge/mutationCommit/singleton/value/query/reset/keyAccess). Persistence and broadcast fan-out hang off this; so can your recency ledgers.

### `CacheQueryDefinition`

```ts
{
  name: string
  ttl: number
  tables: readonly string[]        // invalidation linkage
  fetch: (...args) => result | Promise<result> | ExternallyIssuedQueryFlight
  ingest?: (cache, result, args) => void
  causalityTables?: readonly string[]  // defaults to tables
  adjustForCommittedWrites?: (value, writes, args, state) => value | undefined
  retainWhenCold?: boolean             // tiny stable shell values only
}
```

### `CommittedWrite`

What `adjustForCommittedWrites` receives per row write: `table`, `key`, `op`, `beforeExists`/`afterExists` (evidence-aware existence), `before`/`after` (composed membership-fact channels — `undefined` means unknown), `beforeRow`/`afterRow` (leaf projections when the row exists locally), `baseExisted`, `uncachedDeleteEvidence`, `serverReported` (cascade rows absent from the client op set).

## Derivation helpers (derive.ts)

How components read. All memoized, all sharing the one per-table snapshot.

The row-level helpers (`rows`, `rowsRecord`, `row`, `detailLeaf`, `rowIdentity`, `filteredRows`, `value`, `queryStatus`) return accessors — call them inside tracked scopes. `overlaidCount` and `windowedRows` are plain derivations: call them inside a memo or another derivation, they read reactive state themselves.

- **`rows(cache, table)`** — visible rows as an array.
- **`rowsRecord(cache, table)`** — visible rows keyed by canonical key. The keyed-list/detail input.
- **`row(cache, table, id)`** — one visible row by id. `id` is an accessor.
- **`detailLeaf(cache, table, id, leaf)`** — one scalar leaf; the memo keys on the leaf value, so unrelated row updates don't refire.
- **`rowIdentity(cache, table, id)`** — the live row object as an opaque identity token (keyed-list DOM preservation). Never read leaves through it in a tracked scope.
- **`filteredRows(cache, table, filter, compare?)`** — filtered/sorted visible rows.
- **`overlaidCount(cache, table, baseCount: () => number, inScope): number`** — the confirmed scalar plus the scoped membership delta of the same snapshot transitions the rows/windows read. Creates count once, upserts never double-count, delete/recreate overlaps net correctly — rows/count/windows cannot disagree because they read one computation. Never negative (derivation noise is always overestimate).
- **`countRebase({table, inScope})`** — the `adjustForCommittedWrites` factory for count queries. The commit-time continuity contract: when the commit batch drops the overlay, the confirmed scalar folds the same deltas in the same batch, so the visible count never regresses to pre-write truth for even one frame.
- **`windowedRows(cache, table, options): CacheRow[]`** — the windowed list derivation. Options:

  ```ts
  {
    key: string                          // query key holding this page's answered id array
    offset: number
    limit: number                        // the page size the windows were fetched with
    pageKeyFor: (offset: number) => string  // sibling-page keys; the chain walk uses 0, limit, 2*limit...
    inScope: (row) => boolean
    compare: (a, b) => number            // the window's ordering, e.g. from compareRowsByOrder
  }
  ```

  Three paths, in priority order. (1) **Exhaustive chain** — when contiguous answered pages from offset 0 end short of the limit, the server answer is provably complete: members keep their answered backbone order (never re-sorted) and joining rows (creates, patched-in rows) merge in by comparator. This is the only shape that can represent a create sorting *behind* the answered rows without waiting for refetch. (2) **Non-exhaustive continuous** — when the page is covered but the chain doesn't provably end, rows beyond the boundary of the last answered window are filtered out and the remainder is comparator-sorted as a best-effort approximation. (3) **Simple membership** — the page's answered ids overlaid, with never-answered windows returning empty. Position stability is only the exhaustive chain's contract. At `offset === 0` rows sorted ahead of the backbone (fresh creates) join in the same frame, and the result clamps to the limit.
- **`ingestWindowRows(cache, table, rows, key)`** — window ingestion with the correct meta baked in: rows enter as observational snapshots (`skipInvalidation`, so adjacent prefetch windows don't invalidate each other into duplicate corrective lanes) and the ordered id list becomes the query value.
- **`compareRowsByOrder(order: {leaf, direction?}[])`** — build the window comparator from leaf ordering declarations.
- **`value(cache, key)`** / **`queryStatus(cache, key)`** — scalar and freshness reads.

## Persistence

### `createCachePersistence(cache, shape, options?): CachePersistenceController`

```ts
type PersistenceShape = {
  tables: TableHelpers
  singletons?: readonly string[]
  snapshotVersion: number     // bump when query-key semantics change
  idbName?: string
  channelName?: string
  collectMeta?: () => Record<string, unknown>
  prepareSnapshot?: (snapshot, attempt) => snapshot  // quota shaping; attempts 0/1/2
}
```

One call wires IndexedDB persistence, BroadcastChannel fan-out, malformed-message rejection, echo suppression, and flush-on-pagehide. Returns `{hydrate, flush, clear, dispose}`:

- **`hydrate(userId)`** — restore the user's snapshot; resolves to the opaque `meta` pass-through, or `false` if there is nothing valid to restore. Rows re-enter through `ingestRows`; freshness entries restore without causality tokens (they can satisfy ttl but never retire live-invalidated reads).
- **`clearDataCacheSession(cache, shape)`** — the privacy wipe: synchronous memory reset, sibling-tab notification, IndexedDB deletion, in-flight write drainage. Call on sign-out and account switch.

### Broadcast message application

`normalizeCacheBroadcastMessage(input, tables, singletons)` and `applyCacheBroadcastMessage(cache, message)` are exposed for tests and custom fan-out lanes. The apply contract: merges skip invalidation (no refetch cascades), mutation commits invalidate once after all rows land, rebased scalar values apply immediately.

### Pluggable storage

`createCachePersistence` takes `store` in options to swap the IndexedDB backend. `createIdbCachePersistenceStore(shape)` is the default implementation; `snapshotCacheState(cache, shape)` is the serialization seam both the writer and tests use. Implement `CachePersistenceStore` (`read`/`write`/`clear`) to persist anywhere else.

## Test harness

`src/testkit.ts` is not part of the library — it's the harness the contract tests use, and it's copied along so the tests run. `withCache((cache) => …)` builds a fresh cache with the example-shaped tables, runs your body, and flushes; use it as the starting point for tests of your own integration. Use the harness rather than assembling your own: several invariants (frame-visibility, commit-time rebase) are invisible to tests that don't flush at the right moments.

## Context helper

**`createCacheContext()`** — `{CacheProvider, useCache, CacheContext}` plumbing: `<CacheProvider cache={cache}>…` then `useCache()` below it (throws with a clear message when unprovided). The cache itself is still built at module scope; this only distributes the read handle. Passing the cache through your own app context works equally well.

## Types you write against

```ts
type CacheRow = Record<string, unknown> & { id?: string; userId?: string }
type CacheWriteOp = { table: string; op: 'PUT'|'PATCH'|'DELETE'; id: string; data?: Record<string, unknown> }
type CacheMutationResult = {
  rows?: Record<string, readonly CacheRow[]>
  deleted?: readonly { table: string; id: string; hints?: Record<string, unknown> }[]
}
```
