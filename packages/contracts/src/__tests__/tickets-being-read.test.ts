import { describe, expect, it } from 'vitest'
import { Schema } from 'effect'

import { DomainEvent } from '../events'
import { applyEvent, syncSnapshot, INITIAL_READ_MODEL_STATE } from '../event-reducers'
import type { DashboardSnapshot } from '../types'

const big = { repository: 'o/a', prefix: 'A', projectKeys: ['a'], read: 1_684, total: 3_000 }
const unread = { repository: 'o/b', prefix: 'B', projectKeys: [], read: 0, total: null }
const event = (reading: unknown[], sequence = 1) => Schema.decodeUnknownSync(DomainEvent)({ type: 'issues.read_progress', sequence, timestamp: '', payload: { reading } })
const snapshot = (over: Partial<DashboardSnapshot>) => ({ sequence: 5, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [], timestamp: '', ...over }) as DashboardSnapshot

describe('the lists of tickets that are not read to their end (PAN-7690)', () => {
  it('an event says all of them, so nothing is left when the last one is read', () => {
    const state = applyEvent(INITIAL_READ_MODEL_STATE, event([big, unread]))
    expect(state.ticketsBeingRead).toEqual([big, unread])
    expect(applyEvent(state, event([], 2)).ticketsBeingRead).toEqual([])
  })

  it('a page that connects has them in its snapshot, and an older server says nothing', () => {
    const state = syncSnapshot(INITIAL_READ_MODEL_STATE, snapshot({ ticketsBeingRead: [big] }))
    expect(state.ticketsBeingRead).toEqual([big])
    expect(syncSnapshot(state, snapshot({})).ticketsBeingRead).toEqual([])
  })
})
