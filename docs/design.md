# Design: the correctness model

This document explains why solid-strata is built the way it is. Read it before modifying the code: much of the implementation is invariant enforcement rather than plumbing, and the failure modes for violating those invariants are subtle. The test suite is the executable version of this document.

## 1. What kind of system this is

solid-strata is a replicated-state system with a server authority, not a fetch cache. The distinction:

- A fetch cache stores responses keyed by request. Freshness is per-key, mutations are manual cache updates, and consistency across keys is the caller's problem.
- A replicated-state system stores rows keyed by identity. Queries control how rows enter and how freshness is tracked; mutations are first-class operations on rows with their own lifecycle; every consumer derives from the same row state, so consistency across surfaces is structural rather than conventional.

The architecture in one sentence: the server is the only authority, the client keeps a normalized replica of confirmed rows plus an explicit overlay of pending writes, and every read derives `base ⊕ pending` through one computation.

```
confirmed rows (base truth)     pending ops (uncommitted writes)
        │                                │
        └──────────┬─────────────────────┘
                   ▼
          tableSnapshot(table)      ← one derivation per table per flush,
                   │                  memoized, shared by everything
        ┌──────────┼─────────────┐
        ▼          ▼             ▼
      rows      counts        windows
```

## 2. The invariants

These are the user-visible guarantees. Everything in the implementation exists to keep one of them true.

1. **First paint is accurate.** A screen renders loading only when data is genuinely unknown; a completed empty state means confirmed empty. Persisted warm state is stale data labeled by freshness, never presented as fresh.
2. **Writes are visible in the click frame.** There is no spinner between the user's action and the visible result. Creates navigate to their destination immediately; the destination does not skeleton or flash "not found" for a row the user just created.
3. **Surfaces never contradict each other.** The list, the count badge, and the detail screen are projections of one derivation. There is no frame in which the count says 4 and the list shows 3 — including during pending writes, across the commit boundary, and across tabs.
4. **Rollback is exact.** A failed write restores precisely the pre-write state, including the bookkeeping for rows the user never had cached locally. Rollback never destroys unrelated pending writes, even overlapping ones.
5. **Server truth always wins eventually.** Every optimistic state is temporary. Invalidation and refetch re-confirm exact truth after every write; there is no path by which optimistic state becomes permanently self-consistent but wrong.
6. **Identity is stable.** A row is one object identity across refetches. Keyed DOM does not rebuild, subscriptions do not refire, and leaf-level reactivity means editing a title does not re-render the row's timestamp.
7. **Server-originated changes arrive.** Writes made outside the client (server jobs, other devices, other tabs) propagate through invalidation or direct fan-out within bounded time.
8. **Private data never crosses users.** Sign-out and account switch wipe memory, disk, and sibling tabs completely.

## 3. Why the hard parts are hard

### 3.1 The pending overlay is not optional

Naive optimistic updating patches the cache directly with the post-write state. It fails in practice because overlapping writes do not compose: archive three items quickly and each optimistic patch needs its own rollback; when the first fails and the others succeed, restoring the pre-patch value restores the wrong state.

The correct model treats confirmed truth and pending writes as separate layers that never mix. `state.tables` is confirmed-only — a PATCH in flight never writes into it. The overlay derivation replays pending ops over base truth in order, per table, producing the visible record. Rollback is then exact by construction: drop the op. The base never moved.

Creates are the exception: a created row must physically materialize, because it has to render in lists it was never fetched into. PUTs therefore seed a row into the base record, but marked unconfirmed, and the marker participates in every continuity decision until the write commits.

### 3.2 Count continuity

Counts compress membership into a scalar, so every consistency bug eventually shows up as a wrong number. The full mechanism:

**While a write is pending**, the visible count is `base count + Σ transition deltas`, where each delta is computed from the same `tableSnapshot` the rows derive from. A PATCH moving a row out of scope nets to zero. A delete/recreate chain on one key is one transition, not two.

**At commit**, the overlay drops, but the invalidation refetch has not landed yet. Without further handling, the count would regress to pre-write truth for a round trip: the user archives a row and the count goes 5 → 4 → 5 → 4. The regression typically lasts ~200ms, which is why it survives casual testing in hand-rolled implementations.

The solution is the commit-time scalar rebase: inside the commit batch itself — the same synchronous batch that drops the overlay — the cache folds the committed write's membership transitions into every registered count scalar. The count never regresses because it moves forward through the commit in one step. The invalidation refetch then confirms exact truth; usually it confirms what the rebase already shows, and the user sees no flicker.

For this to work, the commit must compute the same transitions the overlay did, including for rows the client never cached. That requires delete evidence.

**Delete evidence.** When a DELETE enters the pending lane for a row no local read ever materialized (the user deleted it from a count-badge surface, or it was created on another device), the cache captures causal evidence: the write itself is proof that server truth contained a row. The evidence carries the membership hints the op knows (which list, which status). While pending, the count treats the row as in-scope and decrements. On rollback, the evidence is discarded and the count restores — note that "the write never happened" and "the row never existed" are different states, and rollback must restore the first without implying the second. Evidence inherits across overlapping mutations on the same key, because the proof belongs to the key's lineage, not to whichever flight observed it first. It is consumed when any DELETE for the key commits: two concurrent deletes of one row are not two rows.

This machinery is what makes `5 → 4` correct when the user deletes a row that was never individually fetched, and it is why the server contract requires cascade deletions to carry membership hints.

### 3.3 Solid store semantics the implementation depends on

Two facts about Solid 2 stores shape the implementation:

**Store writes fold at flush time.** Reads inside a producer are read-your-writes correct, but imperative `state` reads in the same tick can serve pre-batch truth. This caused a real bug: the cross-tab fan-out captured rows imperatively after the commit write, read pre-delete truth, and broadcast deleted rows as alive; sibling tabs resurrected them. The fix, applied everywhere in the commit path: capture post-batch truth inside the commit batch (the draft is the only correct same-tick read), and carry entries with events rather than re-reading state at emit time.

**Leaf merging preserves identity.** Confirmed rows merge leaf-wise through `reconcile` rather than being replaced. This keeps keyed DOM stable and leaf-level subscriptions precise, but it means rows crossing the cache boundary (events, persistence, broadcasts) must be cloned, because a store proxy escaping into another reactive tree or another tab's memory causes bugs that are difficult to reproduce.

### 3.4 Queries are freshness claims, not data containers

The query registry tracks four things per key: status, freshness timestamp, invalidation version, and causality watermark. Rows never live in queries; queries are the control plane for when row ingestion is needed.

The causality machinery exists because reads overlap. If a read's network request was issued before an invalidation, its response is pre-invalidation truth no matter when it arrives, and it must not be applied. The watermark is captured at network-issue time, which is usually when the store invokes the fetcher. Bootstrap-style preflights, however, issue network reads before the registry knows about them, so `externallyIssuedQueryFlight` exists to keep promise-attachment time distinct from network-issue time. This machinery traces to a production bug in which a slow pre-invalidation read overwrote fresher truth.

Freshness timestamps live outside the reactive store (`freshUpdatedAts` and friends) because Solid store writes can remain batched for a few milliseconds after a fetch continuation runs, and freshness checks are correctness logic that cannot wait for the render flush.

### 3.5 Cold-key eviction is a correctness mechanism

When a query key unmounts, its registration, freshness claims, and cached scalar value must be evicted atomically. If the scalar survived while its registration died, the commit-time rebase could no longer reach it — but it would resurface later as a stale claim of continuous truth. The eviction scan guarantees dead keys claim nothing.

Bounded pins exist for the few values that deliberately stay warm (shell singletons). Those keys keep their registrations, so invalidation and rebases continue to reach them; that is what makes their persisted values valid stale-while-revalidate data rather than incorrect claims.

## 4. What is deliberately rejected

**Offline writes.** There is no write queue, no CRDT, no conflict resolution. Disconnected writes fail and roll back. This is the largest scope decision in the design: offline-capable writes require a fundamentally different system (a sync engine), and adding a queue to this design would compromise the invariants it exists for without delivering offline-first behavior.

**Push-based row sync.** Server-originated changes propagate through invalidation+refetch and cross-tab fan-out, not pushed row payloads. Polling/TTL is the correctness fallback; a websocket invalidation lane (invalidate-then-refetch, never row payloads) can plug into the same ingestion path for lower latency without changing the correctness model. Pushing rows would create a second ingestion authority and double every consistency question.

**Framework independence.** The reactivity model is the implementation. The overlay derivation, the commit batch semantics, and the identity-preserving leaf merge are Solid 2 specifics, and an abstraction layer over them would lose the benefits of both sides. This is also why the library exists: nothing in the ecosystem serves Solid 2, and a Solid-2-native implementation is small enough to own.

**Generality of scope.** Everything is user-scoped: one cache, one owner, wiped on switch. There is no shared cross-user data model, no collaborative editing, no presence. Those are sync-engine features and require the infrastructure this design avoids.

## 5. The server is half the system

The client-side correctness invariants only hold because the server contract holds up its end: writes validate against column allowlists, force ownership from the session, apply in wire order, read back authoritative post-write state, and report deletions with membership hints. The contract is small — it is in [server-contract.md](server-contract.md), with a reference implementation in [example/server.ts](../example/server.ts) — but skipping any part of it silently breaks client invariants in ways that look like client bugs. When something is wrong, check the contract boundary first.

## 6. Performance posture

The design optimizes for user-perceived latency, in order:

1. **Click-frame writes** — the overlay is synchronous; commit critical sections are sub-millisecond for ordinary writes.
2. **First-paint and revisit rendering** — IndexedDB warm start, stale-while-revalidate.
3. **Derive-once-per-flush** — per-table memoized snapshots; pending ops are bucketed per table so a mutation on one table never re-derives unrelated tables (a ~97% fan-out reduction in the source application).
4. **Network efficiency** — dedupe, broad bootstrap payloads covering narrow queries, freshness satisfying.

What it does not optimize: memory usage (the replica is partially denormalized by design, bounded by cold-key eviction) and offline operation. Both are deliberate.
