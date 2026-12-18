/**
 * the write path. every user write is one synchronous block:
 *
 *   1. build the wire ops,
 *   2. beginMutation — visible truth flips in the same frame,
 *   3. await the server write,
 *   4. commit(authoritative response) or rollback().
 *
 * no loading state exists between click and visible truth. the server stays
 * authoritative: its response replaces optimistic materializations in the
 * commit batch, and failures roll the visible state back honestly.
 */
import type { CacheWriteOp, DataCache } from '../src/index'
import { compositeKey, type CacheMutationResult } from '../src/index'
import type { ExampleServer } from './server'

export type ExampleMutations = ReturnType<typeof createExampleMutations>

export function createExampleMutations(server: ExampleServer) {
  /** run one mutation flight. the helper exists so the call sites read as the
   * product operation they are; nothing about the pattern is hidden — the
   * begin/await/commit-or-rollback sequence is right here. */
  async function run(
    cache: DataCache,
    ops: readonly CacheWriteOp[],
    options?: { optimistic?: boolean },
  ): Promise<CacheMutationResult> {
    const mutation = cache.beginMutation(ops, options)
    try {
      const result = await server.applyDataOps(cache.ownerId(), ops)
      mutation.commit(result)
      return result
    } catch (error) {
      mutation.rollback()
      throw error
    }
  }

  /** creates render in the click frame, before the destination list query has
   * ever run. the id is client-generated (crypto.randomUUID or a ULID in a
   * real app — anything unique and dot-free); the server's readback replaces
   * the materialized seed with authoritative truth at commit. */
  function createNote(cache: DataCache, input: { listId: string; title: string; body?: string }) {
    const id = crypto.randomUUID()
    return run(cache, [{
      table: 'note',
      op: 'PUT',
      id,
      data: {
        listId: input.listId,
        status: 'active',
        title: input.title,
        body: input.body ?? '',
      },
    }]).then(() => id)
  }

  function updateNote(cache: DataCache, noteId: string, patch: { title?: string; body?: string }) {
    return run(cache, [{ table: 'note', op: 'PATCH', id: noteId, data: patch }])
  }

  /** a membership move: archiving a note removes it from active counts and
   * active windows in the same frame, through the same transition derivation
   * — the count decrements exactly as the row leaves the window. */
  function archiveNote(cache: DataCache, noteId: string) {
    return run(cache, [{ table: 'note', op: 'PATCH', id: noteId, data: { status: 'archived' } }])
  }

  function restoreNote(cache: DataCache, noteId: string) {
    return run(cache, [{ table: 'note', op: 'PATCH', id: noteId, data: { status: 'active' } }])
  }

  /** a cross-scope move: the note leaves one list's count/window and joins
   * another's, atomically, in one frame. */
  function moveNote(cache: DataCache, noteId: string, listId: string) {
    return run(cache, [{ table: 'note', op: 'PATCH', id: noteId, data: { listId } }])
  }

  /** delete with cascade: the server deletes the day todos referencing the
   * note and reports them in the authoritative deleted list. the client op
   * carries the membership facts it knows as hints — they are the continuity
   * evidence for the count while the flight is pending, and for rows the
   * replica never cached they are the ONLY evidence there is. */
  function deleteNote(cache: DataCache, noteId: string, hints?: { listId?: string; status?: string }) {
    return run(cache, [{
      table: 'note',
      op: 'DELETE',
      id: noteId,
      data: hints,
    }])
  }

  /** composite-keyed write: day todos are addressed through userId.day.todoId.
   * the userId leg binds to the session at materialization time; the server
   * derives it independently from the session, so the wire format is the same
   * but the authority never trusts the client leg. */
  function addTodo(cache: DataCache, input: { day: string; todoId: string; label: string; noteId?: string }) {
    return run(cache, [{
      table: 'dayTodo',
      op: 'PUT',
      id: compositeKey([cache.ownerId(), input.day, input.todoId]),
      data: { day: input.day, todoId: input.todoId, label: input.label, noteId: input.noteId, done: false },
    }])
  }

  function toggleTodo(cache: DataCache, input: { day: string; todoId: string; done: boolean }) {
    return run(cache, [{
      table: 'dayTodo',
      op: 'PATCH',
      id: compositeKey([cache.ownerId(), input.day, input.todoId]),
      data: { done: input.done },
    }])
  }

  /** the awaited-write lane: visible truth holds at confirmed state until the
   * server flight resolves, then the commit ingests authoritative rows in the
   * same synchronous batch an optimistic commit would use. use it for writes
   * whose optimistic post-image would be dishonest — irreversible actions,
   * writes whose server outcome is genuinely uncertain, or flows that already
   * show their own progress ui. causal bookkeeping (evidence capture and
   * consumption) behaves identically either way. */
  function deleteNoteAwaited(cache: DataCache, noteId: string) {
    return run(cache, [{ table: 'note', op: 'DELETE', id: noteId }], { optimistic: false })
  }

  function saveSettings(cache: DataCache, patch: { theme?: 'light' | 'dark'; sortOrder?: 'newest' | 'oldest' }) {
    return run(cache, [{
      table: 'settings',
      op: 'PATCH',
      id: cache.ownerId(),
      data: patch,
    }])
  }

  return {
    createNote,
    updateNote,
    archiveNote,
    restoreNote,
    moveNote,
    deleteNote,
    addTodo,
    toggleTodo,
    deleteNoteAwaited,
    saveSettings,
  }
}
