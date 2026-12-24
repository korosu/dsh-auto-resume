export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  readonly content: string
  readonly status: TodoStatus
}

interface TodoCursor {
  scanned: number
  current: TodoItem[] | undefined
}

/** Sessions are append-only, so the last folded checklist can be advanced incrementally. */
const cursors = new WeakMap<object, TodoCursor>()

/** Keep only well-formed todo items; an empty or invalid list means "nothing to restore". */
export function sanitizeTodos(value: unknown): TodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const todos: TodoItem[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const content = typeof record.content === 'string' ? record.content : ''
    const status = record.status
    if (content.trim().length === 0) continue
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') continue
    todos.push({ content, status })
  }
  return todos.length > 0 ? todos : undefined
}

function fold(events: readonly unknown[], from: number, to: number, current: TodoItem[] | undefined): TodoItem[] | undefined {
  let next = current
  for (let index = from; index < to; index++) {
    const event = events[index] as { type?: unknown; data?: { todos?: unknown } } | null | undefined
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'turn/start') next = undefined
    else if (event.type === 'todo/write') next = sanitizeTodos(event.data?.todos)
  }
  return next
}

/**
 * The todo list currently visible in the todos panel: the latest todo/write
 * snapshot since the most recent turn/start. The normal case advances a
 * per-session cursor instead of re-reading the whole log. When a specific
 * event is being handled, the fold stops at that event; a historical lookup
 * before the cursor falls back to a prefix scan without rewinding the cache.
 */
export function readTodoSnapshot(session: any, through?: any): TodoItem[] | undefined {
  try {
    if (!session || typeof session.snapshotEvents !== 'function') return undefined
    const all = session.snapshotEvents()
    if (!Array.isArray(all)) return undefined
    let end = all.length
    if (through) {
      const index = typeof through.seq === 'number'
        ? all.findIndex((item: any) => item && item.seq === through.seq)
        : all.indexOf(through)
      if (index >= 0) end = index + 1
    }
    const key = session as object
    let cursor = cursors.get(key)
    if (cursor && cursor.scanned > all.length) {
      // A shrunk/replaced log starts from scratch.
      cursor = undefined
    }
    if (cursor && cursor.scanned > end) {
      // A queued historical event predates the cursor: answer it without
      // rewinding the incremental cache for the live end of the log.
      return fold(all, 0, end, undefined)
    }
    cursor ??= { scanned: 0, current: undefined }
    cursor.current = fold(all, cursor.scanned, end, cursor.current)
    cursor.scanned = end
    cursors.set(key, cursor)
    return cursor.current
  } catch {
    return undefined
  }
}

/** Classify the latest turn for startup recovery. */
export function interruptedTurnKind(session: any): 'failure' | 'max-tokens' | undefined {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
    if (!Array.isArray(events)) return undefined
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (!event || typeof event.type !== 'string') continue
      if (event.type === 'turn/start') return 'failure'
      if (event.type !== 'turn/end') continue
      const reason = event.data?.reason
      const kind = reason?.kind
      if (kind === 'max-tokens') return 'max-tokens'
      if (kind === 'interrupted' || kind === 'error') return 'failure'
      if (kind === 'aborted' && reason?.reason?.kind === 'disposed') return 'failure'
      return undefined
    }
    return undefined
  } catch {
    return undefined
  }
}
