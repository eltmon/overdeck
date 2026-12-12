/** Identifier-keyed issue row patches (PAN-6439); complete rows, exact order. */
export interface IssueDelta {
  readonly upserts: ReadonlyArray<unknown>
  readonly removed: ReadonlyArray<string>
  /** Target key order; present only when it differs from the in-place order. */
  readonly order?: ReadonlyArray<string>
  /** Rows with no usable key (or a duplicate key), at their target index. */
  readonly unkeyed?: ReadonlyArray<{ readonly index: number; readonly issue: unknown }>
}

export function getIssueKey(issue: unknown): string | null {
  if (!issue || typeof issue !== 'object') return null
  const item = issue as { identifier?: unknown; id?: unknown }
  if (typeof item.identifier === 'string' && item.identifier.length > 0) return item.identifier
  if (typeof item.id === 'string' && item.id.length > 0) return item.id
  if (typeof item.id === 'number' && Number.isFinite(item.id)) return String(item.id)
  return null
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  if (Array.isArray(b)) return false
  // JSON semantics: an undefined-valued key equals a missing key, so a row the
  // server re-applies from its own JSON-safe delta copy still compares equal.
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = definedKeys(aObj)
  if (aKeys.length !== definedKeys(bObj).length) return false
  for (const key of aKeys) {
    if (!deepEqual(aObj[key], bObj[key])) return false
  }
  return true
}

function definedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).filter((key) => obj[key] !== undefined)
}

export function createIssueDelta(previous: readonly unknown[], next: readonly unknown[]): IssueDelta | null {
  const prevByKey = new Map<string, unknown>()
  const prevKeys: string[] = []
  const prevUnkeyed: Array<{ index: number; issue: unknown }> = []
  for (let index = 0; index < previous.length; index++) {
    const issue = previous[index]
    const key = getIssueKey(issue)
    if (key !== null && !prevByKey.has(key)) {
      prevByKey.set(key, issue)
      prevKeys.push(key)
    } else {
      prevUnkeyed.push({ index, issue })
    }
  }

  const nextKeys: string[] = []
  const nextSeen = new Set<string>()
  const upserts: unknown[] = []
  const unkeyed: Array<{ index: number; issue: unknown }> = []
  for (let index = 0; index < next.length; index++) {
    const issue = next[index]
    const key = getIssueKey(issue)
    if (key === null || nextSeen.has(key)) {
      unkeyed.push({ index, issue })
      continue
    }
    nextSeen.add(key)
    nextKeys.push(key)
    const prior = prevByKey.get(key)
    if (prior === undefined || !deepEqual(prior, issue)) upserts.push(issue)
  }

  const removed = prevKeys.filter((key) => !nextSeen.has(key))
  const removedSet = new Set(removed)
  const inPlaceOrder = prevKeys.filter((key) => !removedSet.has(key))
  for (const issue of upserts) {
    const key = getIssueKey(issue)
    if (key !== null && !prevByKey.has(key)) inPlaceOrder.push(key)
  }

  let keyedOrderChanged = inPlaceOrder.length !== nextKeys.length
  for (let i = 0; !keyedOrderChanged && i < nextKeys.length; i++) {
    if (inPlaceOrder[i] !== nextKeys[i]) keyedOrderChanged = true
  }

  // Unkeyed rows (no key, or a duplicate key) are compared by position, so an
  // unchanged list that contains them still returns null.
  let unkeyedChanged = prevUnkeyed.length !== unkeyed.length
  for (let i = 0; !unkeyedChanged && i < unkeyed.length; i++) {
    if (prevUnkeyed[i]!.index !== unkeyed[i]!.index || !deepEqual(prevUnkeyed[i]!.issue, unkeyed[i]!.issue)) unkeyedChanged = true
  }

  if (upserts.length === 0 && removed.length === 0 && !keyedOrderChanged && !unkeyedChanged) return null

  const delta: { upserts: unknown[]; removed: string[]; order?: string[]; unkeyed?: Array<{ index: number; issue: unknown }> } = { upserts, removed }
  if (keyedOrderChanged) delta.order = nextKeys
  // applyIssueDelta takes unkeyed rows only from the delta, so send them whenever next has any.
  if (unkeyed.length > 0) delta.unkeyed = unkeyed
  return delta
}

export function applyIssueDelta(previous: readonly unknown[], delta: IssueDelta): unknown[] {
  const byKey = new Map<string, unknown>()
  const prevOrder: string[] = []
  for (const issue of previous) {
    const key = getIssueKey(issue)
    if (key !== null && !byKey.has(key)) {
      byKey.set(key, issue)
      prevOrder.push(key)
    }
  }
  const removedSet = new Set(delta.removed)
  for (const key of removedSet) byKey.delete(key)
  const insertedKeys: string[] = []
  for (const issue of delta.upserts) {
    const key = getIssueKey(issue)
    if (key === null) continue
    if (!byKey.has(key)) insertedKeys.push(key)
    byKey.set(key, issue)
  }
  const targetOrder = delta.order ?? [...prevOrder.filter((key) => !removedSet.has(key)), ...insertedKeys]
  const unkeyedByIndex = new Map<number, unknown>()
  for (const entry of delta.unkeyed ?? []) unkeyedByIndex.set(entry.index, entry.issue)
  const out: unknown[] = []
  let orderIdx = 0
  const total = targetOrder.length + unkeyedByIndex.size
  for (let i = 0; i < total; i++) {
    if (unkeyedByIndex.has(i)) {
      out.push(unkeyedByIndex.get(i))
      continue
    }
    const row = byKey.get(targetOrder[orderIdx++]!)
    if (row !== undefined) out.push(row)
  }
  return out
}
