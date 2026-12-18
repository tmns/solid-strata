/**
 * composite key helpers shared by the writer lane and the client cache.
 * the wire format joins key columns with '.', userId first, in key-column
 * order. key values must never contain a dot: session user ids are
 * alphanumeric in practice, and the remaining key columns are owned by the
 * application (language codes, day keys, enum values). the server contract
 * documents the same constraint.
 */
export function parseCompositeKey(keyCols: readonly string[], opId: string, userId: string): string[] | null {
  const prefix = `${userId}.`
  if (!opId.startsWith(prefix)) return null
  let rest = opId.slice(prefix.length)
  const needed = keyCols.length - 1
  const parts: string[] = []
  for (let i = 0; i < needed - 1; i++) {
    const dot = rest.indexOf('.')
    if (dot <= 0) return null
    parts.push(rest.slice(0, dot))
    rest = rest.slice(dot + 1)
  }
  if (!rest) return null
  parts.push(rest)
  return parts.length === needed ? parts : null
}

export function compositeKey(parts: readonly string[]): string {
  return parts.join('.')
}
