/**
 * an executable demonstration of the server contract. this is NOT a real
 * backend — it is the smallest in-memory implementation of the wire shapes
 * the cache depends on, written so the example tests run hermetically and so
 * the contract in docs/server-contract.md has a reference implementation to
 * point at. a real backend implements the same shapes against postgres (or
 * any store) inside its ownership-checked writer lane.
 */
import type { CacheRow, CacheWriteOp } from '../src/index'
import { compositeKey } from '../src/index'
import type { DayTodoRow, NoteRow, SettingsRow } from './domain'

export type ServerRows = {
  note: Map<string, NoteRow>
  dayTodo: Map<string, DayTodoRow>
  settings: Map<string, SettingsRow>
}

export type ApplyResult = {
  rows: Record<string, CacheRow[]>
  deleted: { table: string; id: string; hints?: Record<string, unknown> }[]
}

/** writable columns per table per op. anything outside the allowlist is
 * rejected: the client cache trusts op data enough to materialize rows from
 * it, so the server must be the boundary that strips unexpected writes. */
const WRITABLE: Record<string, readonly string[]> = {
  note: ['listId', 'status', 'title', 'body', 'updatedAt'],
  dayTodo: ['day', 'todoId', 'noteId', 'label', 'done'],
  settings: ['theme', 'sortOrder'],
}

export function createExampleServer() {
  const db: ServerRows = {
    note: new Map(),
    dayTodo: new Map(),
    settings: new Map(),
  }

  function noteKey(id: string, userId: string) {
    return `${userId}:${id}`
  }
  function dayTodoKey(userId: string, day: string, todoId: string) {
    return compositeKey([userId, day, todoId])
  }

  function cleanData(table: string, data: Record<string, unknown>): Record<string, unknown> {
    const allowed = new Set(WRITABLE[table] ?? [])
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
      if (allowed.has(key) && value !== undefined) out[key] = value
    }
    return out
  }

  /**
   * the write endpoint contract:
   * 1. validate ops; reject columns outside the per-table allowlist.
   * 2. force ownership: rows are stamped with the session user id, never the
   *    client-supplied one. writes never cross user boundaries.
   * 3. apply in wire order. PUT upserts only the carried columns (absent
   *    columns keep their values); PATCH merges into an existing row and is a
   *    no-op for a missing row; DELETE removes and cascades.
   * 4. read back authoritative post-write rows for every key the ops touched
   *    plus every cascade, and return them with the authoritative deleted
   *    list. the client cache commits EXACTLY this response: rows are final
   *    post-batch truth for the keys they name, deleted entries are proof of
   *    removal, and keys in neither list fall back to op-semantics replay.
   * 5. deleted entries carry hints: the membership-field values the server
   *    knew before deletion. they are the only scope evidence for rows the
   *    client never cached, so cascade endpoints must include them.
   * 6. deletion of a row that does not exist is still reported in deleted:
   *    the commit path consumes pending delete evidence key-wide, and without
   *    the entry the client cannot tell a no-op delete from a lost one.
   */
  async function applyDataOps(userId: string, ops: readonly CacheWriteOp[]): Promise<ApplyResult> {
    const rows: Record<string, CacheRow[]> = {}
    const deleted: ApplyResult['deleted'] = []
    const touchedNotes = new Set<string>()
    const touchedDayTodos = new Set<string>()
    const touchedSettings = new Set<string>()

    for (const op of ops) {
      const data = cleanData(op.table, op.data ?? {})
      if (op.table === 'note') {
        const key = noteKey(op.id, userId)
        if (op.op === 'PUT') {
          const existing = db.note.get(key)
          const next: NoteRow = {
            id: op.id,
            listId: 'inbox',
            status: 'active',
            title: '',
            body: '',
            updatedAt: Date.now(),
            ...existing,
            ...(data as Partial<NoteRow>),
            userId,
          }
          db.note.set(key, next)
          touchedNotes.add(op.id)
        } else if (op.op === 'PATCH') {
          const existing = db.note.get(key)
          if (existing) {
            db.note.set(key, { ...existing, ...(data as Partial<NoteRow>), userId })
            touchedNotes.add(op.id)
          }
        } else if (op.op === 'DELETE') {
          const existing = db.note.get(key)
          // cascade: day todos referencing the note die with it.
          for (const [todoKey, todo] of [...db.dayTodo.entries()]) {
            if (todo.userId === userId && todo.noteId === op.id) {
              db.dayTodo.delete(todoKey)
              deleted.push({ table: 'dayTodo', id: todoKey })
            }
          }
          db.note.delete(key)
          deleted.push({
            table: 'note',
            id: op.id,
            hints: existing ? { listId: existing.listId, status: existing.status } : undefined,
          })
        }
      } else if (op.table === 'dayTodo') {
        // composite wire id: userId.day.todoId. the server derives the userId
        // leg from the session, so a client cannot write another user's day.
        const parts = op.id.split('.')
        const day = parts.length >= 3 ? parts[parts.length - 2]! : (data.day as string | undefined)
        const todoId = parts.length >= 3 ? parts[parts.length - 1]! : (data.todoId as string | undefined)
        // the wire format is dot-joined, so dot-bearing key values would be
        // unparseable — reject them at the write boundary rather than letting
        // a malformed row in. a real backend returns a 400; the example throws.
        if ((typeof day === 'string' && day.includes('.')) || (typeof todoId === 'string' && todoId.includes('.'))) {
          throw new Error('composite key values must never contain dots')
        }
        if (!day || !todoId) continue
        const key = dayTodoKey(userId, day, todoId)
        if (op.op === 'PUT') {
          const existing = db.dayTodo.get(key)
          const next: DayTodoRow = {
            id: key,
            day,
            todoId,
            label: '',
            done: false,
            ...existing,
            ...(data as Partial<DayTodoRow>),
            userId,
          }
          db.dayTodo.set(key, next)
          touchedDayTodos.add(key)
        } else if (op.op === 'PATCH') {
          const existing = db.dayTodo.get(key)
          if (existing) {
            db.dayTodo.set(key, { ...existing, ...(data as Partial<DayTodoRow>), userId })
            touchedDayTodos.add(key)
          }
        } else if (op.op === 'DELETE') {
          db.dayTodo.delete(key)
          deleted.push({ table: 'dayTodo', id: key })
        }
      } else if (op.table === 'settings') {
        if (op.op === 'PUT' || op.op === 'PATCH') {
          const existing = db.settings.get(userId)
          const next: SettingsRow = {
            id: userId,
            theme: 'light',
            sortOrder: 'newest',
            ...existing,
            ...(data as Partial<SettingsRow>),
            userId,
          }
          db.settings.set(userId, next)
          touchedSettings.add(userId)
        } else if (op.op === 'DELETE') {
          db.settings.delete(userId)
          deleted.push({ table: 'settings', id: userId })
        }
      }
    }

    // readback: authoritative post-write state for every touched key. this is
    // what replaces the client's optimistic materialization with real truth
    // (server-generated defaults, timestamps, normalized values).
    for (const id of touchedNotes) {
      const row = db.note.get(noteKey(id, userId))
      if (row) (rows.note ??= []).push({ ...row })
    }
    for (const key of touchedDayTodos) {
      const row = db.dayTodo.get(key)
      if (row) (rows.dayTodo ??= []).push({ ...row })
    }
    for (const key of touchedSettings) {
      const row = db.settings.get(key)
      if (row) (rows.settings ??= []).push({ ...row })
    }
    return { rows, deleted }
  }

  // --- read endpoints -------------------------------------------------------

  function listNotes(userId: string): NoteRow[] {
    return [...db.note.values()].filter((row) => row.userId === userId)
  }

  function fetchNoteWindow(userId: string, listId: string, offset: number, count: number): { ids: string[]; rows: NoteRow[] } {
    const scoped = listNotes(userId)
      .filter((row) => row.listId === listId && row.status === 'active')
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
    const page = scoped.slice(offset, offset + count)
    return { ids: page.map((row) => row.id), rows: page.map((row) => ({ ...row })) }
  }

  function fetchNoteCount(userId: string, listId: string): number {
    return listNotes(userId).filter((row) => row.listId === listId && row.status === 'active').length
  }

  function fetchNoteDetail(userId: string, noteId: string): NoteRow | null {
    const row = db.note.get(noteKey(noteId, userId))
    return row ? { ...row } : null
  }

  function fetchSettings(userId: string): SettingsRow | null {
    const row = db.settings.get(userId)
    return row ? { ...row } : null
  }

  /** the signed-in bootstrap read. rows are deliberately bounded to the front
   * window of every list — a real bootstrap cannot page the whole table. the
   * lightweight id inventory IS complete: it is what lets the client prove
   * absence (cross-device deletes) inside the user's scope even though the
   * bounded row payload cannot. */
  function fetchBootstrap(userId: string): {
    notes: NoteRow[]
    noteIds: string[]
    settings: SettingsRow | null
    counts: Record<string, number>
    windows: Record<string, string[]>
  } {
    const all = listNotes(userId)
    const counts: Record<string, number> = {}
    const windows: Record<string, string[]> = {}
    const windowIds = new Set<string>()
    for (const listId of new Set(all.map((row) => row.listId))) {
      counts[listId] = fetchNoteCount(userId, listId)
      const ids = fetchNoteWindow(userId, listId, 0, 5).ids
      windows[listId] = ids
      for (const id of ids) windowIds.add(id)
    }
    const notes = all.filter((row) => windowIds.has(row.id))
    return {
      notes,
      noteIds: all.map((row) => row.id),
      settings: fetchSettings(userId),
      counts,
      windows,
    }
  }

  return {
    db,
    applyDataOps,
    listNotes,
    fetchNoteWindow,
    fetchNoteCount,
    fetchNoteDetail,
    fetchSettings,
    fetchBootstrap,
  }
}

export type ExampleServer = ReturnType<typeof createExampleServer>
