# The server contract

The cache is half of the system. This document is the other half: what your backend must implement for the client invariants to hold. The contract is small, but every clause matters — each one corresponds to a correctness invariant in [design.md](design.md). [example/server.ts](../example/server.ts) is an executable reference implementation of everything here.

## The write endpoint

One endpoint shape handles all writes. The client sends a batch of ordered ops:

```ts
type WriteOp = {
  table: string
  op: 'PUT' | 'PATCH' | 'DELETE'
  id: string                      // row id; composite-keyed tables use the wire id format below
  data?: Record<string, unknown>  // PUT/PATCH payload; DELETE may carry membership hints
}
```

and expects back:

```ts
type WriteResult = {
  rows: Record<string, object[]>   // authoritative post-write rows, keyed by table
  deleted: {                       // authoritative deletions
    table: string
    id: string
    hints?: Record<string, unknown>  // membership-field values before deletion
  }[]
}
```

### Rules the endpoint must follow

**1. Validate every op against a per-table column allowlist.** The client cache materializes rows from op data optimistically, which means op data is trusted input at the replication layer. Your endpoint is the boundary that strips unexpected writes. Never pass client op data into your database unfiltered.

**2. Force ownership from the session, never from the client.** Every row written or read back is stamped with the session user id. For composite-keyed tables, the userId leg of the wire id is derived server-side from the session — the client leg is formatting only, not authority. Writes must not be able to cross user boundaries even maliciously.

**3. Apply ops in wire order with these exact semantics:**
- `PUT` — upsert. Only the carried columns are written; absent columns keep their existing values (or database defaults on insert). This is what makes the client's partial-row materialization correct: the client's seed carries the same columns the server will write.
- `PATCH` — merge into an existing row. **No-op if the row does not exist.** Never upsert. The client's overlay models PATCH the same way; diverging here desynchronizes visible state from server truth.
- `DELETE` — remove the row, then cascade per your domain rules.

**4. Read back authoritative post-write state.** For every key the ops touched and every cascade effect, read the row back after the batch completes and return it in `rows`. This is not optional: it is how server-generated values (defaults, timestamps, normalized forms) replace the client's optimistic materialization. The client commits exactly what you return — rows in the response are final post-batch truth for the keys they name.

**5. Report every deletion in `deleted` — including cascades, including no-ops.** Three requirements:
- **Cascade deletions must be reported.** The client does not model your cascade rules; if deleting a note deletes its todo references, the todos must appear in `deleted` or they live forever in the client replica.
- **Deleting a row that doesn't exist must still appear in `deleted`.** The client's commit path consumes pending delete evidence key-wide based on this list. Without the entry, the client cannot distinguish "the delete happened" from "the response was lost" — this matters when the user deletes the same thing twice quickly.
- **Include `hints`** — the membership-field values the row had before deletion. Hints are the only scope evidence for rows the client never cached, and count continuity depends on them (see design.md §3.2). Copy the fields your client declared as `membershipFields` for the table.

**6. Ordering rule for the response itself:** if a batch deletes and recreates the same key, the row must appear in `rows` (final state wins) and may also appear in `deleted`. The client applies deletions first, rows second, mirroring your final state. Report the final server state and the client reconciles correctly.

### Composite key wire format

Composite-keyed tables (key columns beyond `id`/`userId`) use a dot-joined wire id: `userId.dim1.dim2` in key-column order. Example: a `['userId', 'day', 'todoId']` table addresses rows as `user1.2026-12-18.t1`. **Key column values must never contain a dot.** Session user ids are alphanumeric in practice; the remaining columns are yours to constrain (day keys, enum values, generated ids). Reject keys with dots at the write boundary.

## The read endpoints

Reads are simpler because the client treats them as opaque payloads:

1. **Return rows as whole-row snapshots.** The client merges them leaf-wise into the replica by key. Include the key columns in every row.
2. **Scope everything to the session user server-side.** The client never sends a user id it expects you to trust.
3. **Broad payloads are a feature.** The bootstrap pattern — one endpoint returning the rows, counts, and window memberships for the whole first paint — exists because the client can satisfy narrower queries from a broader payload it has proof covers them. Design your read surface around what screens need together, not around table-per-endpoint REST orthodoxy.
4. **Windows return id arrays plus the rows they name.** The client stores the id array as the membership answer and normalizes the rows. A window is authoritative for the rows it enumerates, never for rows outside its range.
5. **Counts are plain scalars.**

## What the server does NOT need to do

- **No push, no websockets, no replication protocol.** Server-originated writes reach clients through invalidation+refetch. If you later want lower latency, add an invalidation-only push lane (a websocket that says "table X changed for this user") — the client's ingestion path already handles it. Do not push row payloads; that would create a second ingestion authority.
- **No client-state awareness.** The server is stateless about replicas. All correctness flows from the response shapes above.
- **No op log, no versioning, no vector clocks.** The server is the authority; the client is a replica with a pending overlay, not a peer.

## Failure behavior

- **Write endpoint failures must actually fail.** Return an error and the client rolls back exactly. Never return success with partial application unless the `rows`/`deleted` response accurately describes what was applied — the client commits whatever you return as truth.
- **Transactional application is strongly recommended.** A batch that half-applies and then errors leaves the client rolled back but the server changed — the next invalidation refetch heals it, but the user sees a rollback-then-reappear. Atomic batches avoid the flicker.

## Checklist

- [ ] Per-table column allowlists, enforced
- [ ] Session-derived ownership on every write and read
- [ ] PUT upserts carried columns only; PATCH never creates; DELETE cascades are reported
- [ ] Authoritative readback of all touched keys in `rows`
- [ ] All deletions in `deleted`, including no-ops and cascades, with membership `hints`
- [ ] No dots in composite key column values
- [ ] Reads scoped to session user server-side
- [ ] Write failures return errors (atomic batches preferred)
