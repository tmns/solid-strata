/**
 * the example domain: a notes application exercising every hard part of the
 * cache contract. this file is the canonical integration reference — read it
 * alongside docs/integration.md.
 *
 * the domain is deliberately small but not soft:
 * - note is an ordinary id-keyed table whose rows carry two membership
 *   dimensions: listId (which list scope the note belongs to, the scoped-
 *   collection analog of a language or folder) and status (active/archived,
 *   the inclusion-exclusion analog of a finished flag).
 * - dayTodo is a composite-keyed table ([userId, day, todoId]): rows exist
 *   per user per day and are addressed through the composite wire id.
 * - settings is a per-user singleton table ([userId] key): one row per user.
 * - counts per (list, status) scope rebase at commit; windows render from the
 *   same derivation; deletes cascade to dayTodo rows that reference the note.
 */
import {
  defineTables,
  fieldInScope,
  transitionDelta,
  countRebase,
  type CacheRow,
  type TablesConfig,
} from '../src/index'

// ---------------------------------------------------------------------------
// table contracts
// ---------------------------------------------------------------------------

export const tablesConfig = {
  note: {
    key: ['id'],
    membershipFields: ['listId', 'status'],
  },
  dayTodo: {
    key: ['userId', 'day', 'todoId'],
    membershipFields: [],
  },
  settings: {
    key: ['userId'],
    membershipFields: [],
  },
} satisfies TablesConfig

export const tables = defineTables(tablesConfig)

export const SINGLETONS = ['profile'] as const

// ---------------------------------------------------------------------------
// row shapes
// ---------------------------------------------------------------------------

export type NoteRow = CacheRow & {
  id: string
  userId: string
  listId: string
  status: 'active' | 'archived'
  title: string
  body: string
  updatedAt: number
}

export type DayTodoRow = CacheRow & {
  id: string
  userId: string
  day: string
  todoId: string
  noteId?: string
  label: string
  done: boolean
}

export type SettingsRow = CacheRow & {
  id: string
  userId: string
  theme: 'light' | 'dark'
  sortOrder: 'newest' | 'oldest'
}

// ---------------------------------------------------------------------------
// scope evaluation. this is application logic: it decides what "in scope"
// means for a count or window, given the composed membership-fact channels.
// undefined facts mean local evidence cannot say — the conventional fallback
// treats unknown as in scope, because a row the user could act on in this
// scope is in scope until the refetch re-confirms exact truth.
// ---------------------------------------------------------------------------

export type NoteScope = {
  listId?: string
  status?: 'active' | 'archived'
}

/** is this fact-set inside the note scope? the list dimension uses exact
 * matching; the status dimension defaults to active-only because the product
 * surfaces counts of actionable notes. */
export function noteInScope(
  scope: NoteScope,
  facts: Record<string, unknown>,
  row: CacheRow | undefined,
): boolean {
  if (!fieldInScope(facts.listId, scope.listId)) return false
  const status = facts.status
  if (scope.status !== undefined) {
    if (status !== undefined && status !== scope.status) return false
  } else if (status !== undefined && status !== 'active') {
    return false
  }
  // row-level refinements beyond the scalar channels read the projection.
  // absent rows carry no additional exclusion: the scalar channels are the
  // continuity contract.
  void row
  return true
}

export function noteScopeFromArgs(args: readonly unknown[]): NoteScope {
  return {
    listId: typeof args[0] === 'string' ? args[0] : undefined,
    status: args[1] === 'active' || args[1] === 'archived' ? args[1] : undefined,
  }
}

export { transitionDelta, countRebase }
