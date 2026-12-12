import { describe, expect, it } from 'vitest'
import { Schema } from 'effect'

import { DomainEvent } from '../events'
import { applyEvent, INITIAL_READ_MODEL_STATE } from '../event-reducers'
import { applyIssueDelta, createIssueDelta } from '../issue-delta'

describe('complete issue row deltas', () => {
  const first = { id: 'one', description: 'full description', status: 'open', custom: { labels: ['a'] } }
  const second = { identifier: 'TWO-2', description: 'another description', assignee: null }

  it('audits no loss across edits, additions, removals, reordering, and unidentified tracker rows', () => {
    let state = { ...INITIAL_READ_MODEL_STATE, issuesRaw: [first, second] as unknown[] }
    const targets = [
      [{ ...first, status: 'closed', custom: { labels: ['b', 'a'] } }, second],
      [second, first, { arbitrary: ['a', 7, null] }],
      [second],
      [],
      [first, second],
    ]
    for (const [index, target] of targets.entries()) {
      const event = Schema.decodeUnknownSync(DomainEvent)({
        type: 'issues.delta', sequence: index + 1, timestamp: '2026-09-09T00:00:00Z',
        payload: createIssueDelta(state.issuesRaw, target),
      })
      const previous = state.issuesRaw
      state = applyEvent(state, event)
      expect(state.issuesRaw).toEqual(target)
      expect(state.issuesRaw).not.toBe(previous)
      expect(state.sequence).toBe(index + 1)
    }
  })

  it('sends only changed rows and preserves unchanged row references in the reducer', () => {
    const previous = [first, second]
    const changed = { ...second, description: 'updated full detail' }
    const payload = createIssueDelta(previous, [structuredClone(first), changed])!
    expect(payload).toEqual({ upserts: [changed], removed: [] })
    const result = applyEvent({ ...INITIAL_READ_MODEL_STATE, issuesRaw: previous }, {
      type: 'issues.delta', sequence: 1, timestamp: '', payload,
    })
    expect(result.issuesRaw[0]).toBe(first)
    expect(result.issuesRaw[1]).toEqual(changed)
    expect(createIssueDelta(previous, structuredClone(previous))).toBeNull()
  })

  it('keeps complete snapshots as the initial and reconnect recovery path', () => {
    const result = applyEvent(INITIAL_READ_MODEL_STATE, {
      type: 'issues.snapshot', sequence: 10, timestamp: '', payload: { issues: [first, second] },
    })
    expect(result.issuesRaw).toEqual([first, second])
  })

  it('avoids resending unchanged descriptions in a large issue list', () => {
    const previous = Array.from({ length: 1_000 }, (_, id) => ({ id, description: 'x'.repeat(4_000) }))
    const next = previous.map((row, index) => index === 400 ? { ...row, status: 'closed' } : row)
    const delta = createIssueDelta(previous, next)!
    expect(delta.upserts).toHaveLength(1)
    expect(JSON.stringify(delta).length).toBeLessThan(JSON.stringify(next).length / 100)
  })

  // PAN-6439: identifier-keyed deltas.
  it('sends one upsert and a compact key order when an updated issue moves to the top', () => {
    const previous = Array.from({ length: 1_000 }, (_, n) => ({ identifier: `PAN-${n}`, description: 'x'.repeat(1_000), updatedAt: n }))
    const moved = { ...previous[999]!, updatedAt: 5_000 }
    const next = [moved, ...previous.slice(0, 999)]
    const delta = createIssueDelta(previous, next)!
    expect(delta.upserts).toHaveLength(1)
    expect(delta.removed).toHaveLength(0)
    expect(delta.order).toHaveLength(1_000)
    expect(JSON.stringify(delta).length).toBeLessThan(JSON.stringify(next).length / 50)

    const applied = applyIssueDelta(previous, delta)
    expect(applied).toEqual(next)
    for (let i = 1; i < 1_000; i++) expect(applied[i]).toBe(previous[i - 1])
  })

  it('emits no order for an in-place update', () => {
    const previous = [{ identifier: 'PAN-1', title: 'a' }, { identifier: 'PAN-2', title: 'b' }]
    const next = [previous[0], { identifier: 'PAN-2', title: 'c' }]
    const delta = createIssueDelta(previous, next)!
    expect(delta).toEqual({ upserts: [next[1]], removed: [] })
    expect('order' in delta).toBe(false)
  })

  it('removes a key and omits it from the applied list', () => {
    const previous = [{ identifier: 'PAN-1' }, { identifier: 'PAN-2' }, { identifier: 'PAN-3' }]
    const next = [previous[0], previous[2]]
    const delta = createIssueDelta(previous, next)!
    expect(delta.removed).toEqual(['PAN-2'])
    expect(delta.upserts).toEqual([])
    expect(applyIssueDelta(previous, delta)).toEqual(next)
  })

  it('round-trips a row with no identifier and no id through unkeyed at its index', () => {
    const previous = [{ identifier: 'PAN-1' }, { identifier: 'PAN-2' }]
    const loose = { title: 'no key' }
    const next = [previous[0], loose, previous[1]]
    const delta = createIssueDelta(previous, next)!
    expect(delta.unkeyed).toEqual([{ index: 1, issue: loose }])
    const applied = applyIssueDelta(previous, delta)
    expect(applied).toEqual(next)
    expect(applied[1]).toBe(loose)
  })

  it('returns null for identical lists, including keyless and duplicate-key rows', () => {
    const list = [{ identifier: 'PAN-1', t: 1 }, { title: 'loose' }, { identifier: 'PAN-1', t: 2 }, { identifier: 'PAN-2' }]
    expect(createIssueDelta(list, structuredClone(list))).toBeNull()
    expect(createIssueDelta([], [])).toBeNull()
  })

  it('does not resend a changed row with an undefined field after a JSON-safe re-apply', () => {
    const previous = [{ identifier: 'PAN-1', title: 'a' }]
    const next = [{ identifier: 'PAN-1', title: 'b', assignee: undefined }]
    const delta = createIssueDelta(previous, next)!
    const applied = applyIssueDelta(previous, JSON.parse(JSON.stringify(delta)))
    expect(createIssueDelta(applied, next)).toBeNull()
  })
})
