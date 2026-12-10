import { beforeEach, describe, expect, it } from 'vitest'

import { DOC_HISTORY_LIMIT, pushHistory, selectCanStep, stepHistory, useDocHistoryStore } from '../docHistory'

beforeEach(() => {
  useDocHistoryStore.setState({ byPane: {} })
})

describe('pushHistory', () => {
  it('appends and clears forward', () => {
    const withForward = { back: [{ path: 'a.md' }], forward: [{ path: 'c.md' }] }
    const next = pushHistory(withForward, { path: 'b.md' })
    expect(next).toEqual({ back: [{ path: 'a.md' }, { path: 'b.md' }], forward: [] })
  })

  it('keeps at most DOC_HISTORY_LIMIT entries', () => {
    let history = pushHistory(undefined, { path: 'p0.md' })
    for (let i = 1; i < 51; i++) history = pushHistory(history, { path: `p${i}.md` })
    expect(history.back).toHaveLength(DOC_HISTORY_LIMIT)
    expect(history.back[0]).toEqual({ path: 'p1.md' })
    expect(history.back[DOC_HISTORY_LIMIT - 1]).toEqual({ path: 'p50.md' })
  })
})

describe('stepHistory', () => {
  it('back returns the last entry and moves current to forward', () => {
    const history = { back: [{ path: 'a.md' }, { path: 'b.md' }], forward: [] }
    const result = stepHistory(history, 'back', { path: 'c.md' })
    expect(result).toEqual({
      history: { back: [{ path: 'a.md' }], forward: [{ path: 'c.md' }] },
      target: { path: 'b.md' },
    })
  })

  it('forward returns the last forward entry and moves current to back', () => {
    const history = { back: [], forward: [{ path: 'a.md' }, { path: 'b.md' }] }
    const result = stepHistory(history, 'forward', { path: 'c.md' })
    expect(result).toEqual({
      history: { back: [{ path: 'c.md' }], forward: [{ path: 'a.md' }] },
      target: { path: 'b.md' },
    })
  })

  it('returns null on an empty stack', () => {
    expect(stepHistory(undefined, 'back', { path: 'c.md' })).toBeNull()
  })
})

describe('useDocHistoryStore', () => {
  it('keeps panes independent', () => {
    useDocHistoryStore.getState().push('p1', { path: 'a.md' })
    expect(selectCanStep('p1', 'back')(useDocHistoryStore.getState())).toBe(true)
    expect(selectCanStep('p2', 'back')(useDocHistoryStore.getState())).toBe(false)
  })
})
