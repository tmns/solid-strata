# solid-strata

A reference implementation of a replicated-state client cache for Solid 2:

- Normalized confirmed rows
- Optimistic pending-write layer
- Count/window continuity
- IndexedDB persistence
- Cross-tab fan-out

**This is reference code extracted from a production application, not a maintained library.** It is published so you can copy it into your codebase, read it, adapt it, and own it. It is not versioned, not supported, and will not receive updates. See [Maintenance](#maintenance).

---

## The problem it solves

Most simply: rendering server-authoritative state synchronously and writing optimistically, without the client contradicting itself.

The failure modes it addresses:

- With a fetch cache, a write either waits for the server or uses a hand-rolled optimistic update. Rollback is then hand-rolled too, does not compose when the user issues several writes in quick succession, and counts and lists typically disagree until refetches complete.
- The user creates an item and the app navigates to it. The detail query has never run, so the screen skeletons or flashes "not found", even though the client already knows the item exists.
- A count refetch lands before the corresponding list refetch, and for a few hundred milliseconds the count badge and the list contradict each other.
- Reloading the tab skeletons every screen again, even though nothing changed.
- A delete in a second tab is invisible in the first until the next poll.
- Sign out and in as a different user, and rows from the previous account can render for a frame or persist on disk.

A client-side replicated state can avoid such problems: the server is the authority, but the client keeps a local replica that renders synchronously and writes optimistically, with explicit reconciliation. This library is that architecture, reduced to its essentials, for apps that do not need collaborative offline-first sync.

(The name refers to the architecture: confirmed truth and pending writes are separate layers — strata — that never mix, and every read derives through them. See section 3.1 of the design doc.)

## What you get

**Synchronous optimistic writes.** Every mutation applies to an optimistic overlay (unless opted out of) in the same frame as the input event. The server response reconciles in one batch; failures roll back to exact pre-write state. Overlapping mutations on the same data compose correctly, including delete-then-recreate, duplicate concurrent deletes, and out-of-order commit completion.

**Consistency across surfaces.** Rows, filtered lists, counts, and paginated windows all derive from a single computation: confirmed rows overlaid with pending writes. They cannot disagree because they are the same derivation. When a write commits, count scalars are rebased inside the commit batch itself, so there is no frame in which the count and the list diverge. This is the property most hand-rolled implementations get wrong, and it accounts for much of the code.

**Write-before-load.** A created row is visible everywhere it should be — including the destination screen you navigate to in the same click — before any query for that surface has run. No skeleton flash for something the user just did.

**Warm reloads.** Confirmed state persists to IndexedDB per user. Reopening the app renders immediately from local state and revalidates in the background; stale-while-revalidate is the default.

**Multi-tab coherence.** Writes in one tab fan out over BroadcastChannel: rows, deletions, and rebased scalars arrive in sibling tabs immediately, and invalidations keep them current.

**Data cleared on sign-out.** Sign-out and account switch wipe everything:memory, IndexedDB, and sibling tabs.

**No infrastructure.** No sync server, no replication pipeline, no websocket service, no new database. The server side is a shape contract on endpoints you already have: writes validate and read back authoritative rows; reads return rows and scalars. Your database stays the only system of record.

## What it costs

- **Your server must implement the contract** in [docs/server-contract.md](docs/server-contract.md). It is a small contract — one write endpoint shape, one read shape — but it is real work, and it is where your business logic lives anyway.
- **Writes need the network.** Reads render from cache offline; a disconnected write fails and rolls back. There is deliberately no write queue.
- **Server-originated writes arrive through invalidation and refetch**, not push. Polling or a websocket invalidation lane plugs into the same ingestion path when you need lower latency (the design doc covers where).

## Why not use an existing library?

Because for Solid 2, nothing else does this at the time of writing:

- **TanStack Query** is a fetch cache. It does not provide normalized replicated state, a mutation lifecycle with rollback, count/window continuity, or cross-surface consistency. You would have to hand-roll all of it.
- **The sync engines** (Zero, PowerSync, TanStack DB) do implement replicated state, but none support Solid 2, and they are built for offline-first replication: stateful infrastructure, schema duplication, and a write-path rewrite, in exchange for requirements this design assumes you do not have.

This library is the copy-and-own version: the same architecture, no infrastructure.

## The shape of it

```
your server (postgres, whatever you have)
   │  authoritative rows + scalars, ownership-checked writes
   ▼
ingestRows()  ──►  normalized confirmed rows  ─┐
                   (one object identity per    │  tableSnapshot(table)
                    row, leaf-merged so DOM     ├─►  base ⊕ pending, derived once
                    and subscriptions survive)  │  per table per flush
                                                ▼
beginMutation() ──►  pending ops per table      rows / counts / windows / details
   │                  (create seeds materialize   all consistent by construction
   │                   instantly; PATCH/DELETE
   ▼                   overlay without copying)
server write endpoint
   │
   ├─ success ─► commit({rows, deleted}) ──► authoritative rows replace seeds,
   │                                           counts rebase in the same batch,
   │                                           invalidations heal exact truth
   └─ failure ─► rollback() ──► exact pre-write truth, no residue
```

## Quick start

There is no package to install — copy `src/` into your project (it has no dependencies beyond `solid-js` and `@solidjs/web`), then look at `example/` for the canonical wiring. The example is a complete working notes domain — tables, query definitions, mutation helpers, an executable server contract, and end-to-end tests — written to be read as the integration guide.

```ts
import { defineTables, createDataCache } from './solid-strata'

// 1. declare your tables: key shape + the membership fields your
//    counts/windows filter on. this is the whole schema the cache needs.
export const tables = defineTables({
  note:     { key: ['id'], membershipFields: ['listId', 'status'] },
  settings: { key: ['userId'] },          // per-user singleton table
  dayTodo:  { key: ['userId', 'day', 'todoId'] },  // composite key
})

// 2. build the cache once, at module scope, outside any component.
export const cache = createDataCache('', { tables, singletons: ['profile'] })
```

```ts
// 3. a write is one synchronous block. visible truth flips in the click frame.
const ops = [
  { table: 'note', op: 'PUT' as const, id: crypto.randomUUID(), data: { listId, status: 'active', title } },
]
const mutation = cache.beginMutation(ops)       // overlay live NOW, before the network
try {
  const result = await api.applyDataOps(ops)   // your server, your authz
  mutation.commit(result)                       // authoritative rows replace the seed
} catch {
  mutation.rollback()                           // exact pre-write truth
}
```

Then read [docs/integration.md](docs/integration.md) before writing code — it has requirements that are not obvious from the API surface — and skim [docs/design.md](docs/design.md) for the correctness model.

## Documentation

| doc | what it's for |
|---|---|
| [docs/integration.md](docs/integration.md) | Wiring it into your app: tables, queries, mutations, persistence, sign-in/out. Start here. |
| [docs/server-contract.md](docs/server-contract.md) | What your backend must implement. Read it before writing your endpoints. |
| [docs/design.md](docs/design.md) | The correctness model: why it's built this way, what invariants hold, what it deliberately rejects. |
| [docs/api.md](docs/api.md) | API reference for every export. |
| [example/](example/) | A complete working notes domain with tests: the executable version of the integration guide. |

## Tests

```
npm install
npm test
npm run typecheck
```

`src/store.test.ts` covers the mutation lifecycle (insert/patch/delete continuity, overlapping commits, delete evidence, rollback). `src/query.test.ts` covers the query registry (dedupe, invalidation causality, externally-issued flights, cold-key eviction, the awaited-write lane). `src/persistence.test.ts` covers snapshots, hydration, privacy wipes, and broadcast validation. `example/integration.test.ts` is the end-to-end walkthrough. The tests encode invariants that are easy to break without noticing — if you adapt the code, keep them.

## Maintenance

This is reference code, not a product:

- No semver, no releases, no migration guides. If you copy it, maintaining it is your job.
- Issues and pull requests are not monitored. Fork freely (Apache-2.0).
- It was extracted from a production application where the architecture has been under load, but the extraction itself creates a new artifact: read the code you are copying, and keep the test suite green as you adapt it.

## License

Apache-2.0. Copy it, adapt it, ship it. No attribution required.
