/**
 * `deriveNarrative` (PAN-8028): the top of an issue has the headline and the
 * sentence of the table. `issueStateWords.test.ts` has the texts of every state;
 * here is only what this surface adds: nothing while the state is unknown, a
 * work agent that the state does not know of yet, and an open question.
 */
import { describe, expect, it } from 'vitest'
import { ISSUE_STATES } from '@overdeck/contracts'
import { builderStanding, stalledStanding } from '../../CommandDeck/issueStanding'
import { issueStateWords } from '../../../lib/issueStateWords'
import { deriveNarrative, planCountsOf } from './StatusNarrative'
import type { DerivedIssueState, Issue } from '../../../types'

describe('planCountsOf (PAN-5928)', () => {
  it('counts completed and cancelled as done, out of the full item list', () => {
    expect(planCountsOf([{ status: 'completed' }, { status: 'cancelled' }, { status: 'running' }])).toEqual({ done: 2, total: 3 })
    expect(planCountsOf([{ status: 'pending' }])).toEqual({ done: 0, total: 1 })
  })

  it('returns undefined for an empty list', () => {
    expect(planCountsOf([])).toBeUndefined()
  })
})

const NOW = Date.parse('2026-12-27T12:00:00Z')
const CLOSED_ROW = { identifier: 'PAN-1', status: 'Done', stateType: 'completed', labels: [] } as unknown as Issue
type Args = Parameters<typeof deriveNarrative>[0]
const narrative = (state: Partial<DerivedIssueState> | undefined, over: Partial<Args> = {}) =>
  deriveNarrative({ derived: state && { issueId: 'PAN-1', state: 'backlog', ...state }, standing: null, workRunning: false, now: NOW, ...over })
const NOTHING = { headline: '', next: '', needsYou: false }

describe('deriveNarrative', () => {
  it.each([...ISSUE_STATES])('has the headline and the sentence of the table: %s', (state) => {
    const words = issueStateWords({ derived: { issueId: 'PAN-1', state }, standing: null, now: NOW })
    expect(narrative({ state })).toEqual({ headline: words.headline, next: words.sentence, needsYou: false })
  })

  it('says of an approved issue with 13 tests left that the last tests run', () => {
    const pr = { url: 'u', number: 7, reviewState: 'approved', checks: 'pending', mergeable: true, approvedAtHead: true, checksLeft: 13 } as const
    expect(narrative({ state: 'in-review', pr })).toMatchObject({ headline: 'Approved, the last tests run', next: 'It can merge when they pass.' })
  })

  it.each<[string, Partial<DerivedIssueState> | undefined]>([
    ['no state', undefined], ['a pull request nobody knows of yet', { prUnknown: true }], ['commits of a merged branch', { state: 'working', prUnknown: true }],
  ])('names no phase with %s (PAN-7425)', (_name, state) => {
    expect(narrative(state)).toEqual(NOTHING)
    expect(narrative(state, { workRunning: true }).headline).toBe('An agent writes the code')
  })

  it('says Closed when the tracker or the state says so, also with an unknown pull request (PAN-5310)', () => {
    expect(narrative({ state: 'closed', prUnknown: true }).headline).toBe('Closed')
    expect(narrative(undefined, { issue: CLOSED_ROW }).headline).toBe('Closed')
    expect(narrative({ state: 'closed' }, { workRunning: true }).headline).toBe('Closed')
    expect(narrative({ state: 'closed', pr: { url: 'u', number: 614, reviewState: 'none', checks: 'pending', mergeable: null } })).toMatchObject({
      headline: 'Its pull request is still open', next: 'This issue is closed. Close the pull request, or merge it if you still want the change.',
    })
  })

  it('an agent of its own wins over a conversation that waits (PAN-7562)', () => {
    const waiting = builderStanding({ kind: 'waiting', name: 'Fix login', href: '/conv/41', hint: 'Fix login works on PAN-2 now.', onlyLinked: false })
    expect(narrative({ state: 'working' }, { standing: waiting })).toMatchObject({ headline: 'Nobody works on it now', next: 'Fix login works on PAN-2 now.' })
    expect(narrative({ state: 'working' }, { standing: waiting, workRunning: true }).headline).toBe('An agent writes the code')
    expect(narrative({ state: 'working' }, { standing: stalledStanding(0, NOW) })).toMatchObject({ headline: 'Nobody works on it now' })
  })

  it('believes the state that another agent is live while no work agent runs', () => {
    expect(narrative({ state: 'working' }).headline).toBe('The work has stopped')
    expect(narrative({ state: 'working', agentLive: true }).headline).toBe('An agent writes the code')
  })

  it('says that the agent has a question while one waits, whatever the state (PAN-8089)', () => {
    expect(narrative({ state: 'in-review' }).next).toBe('Nothing needs you.')
    for (const state of ['in-review', 'planned', 'closed'] as const) {
      expect(narrative({ state }, { asked: true })).toEqual({ headline: 'The agent has a question', next: 'Work waits until you answer.', needsYou: true })
    }
    expect(narrative(undefined, { asked: true })).toEqual(NOTHING)
  })

  it('keeps the words of a state that already says what a person has to do, also beside a question (PAN-8089)', () => {
    const mergeRefusal = { text: 'The branch protection refused the merge.' }
    expect(narrative({ state: 'ready', attention: 'needs-you', mergeRefusal } as Partial<DerivedIssueState>, { asked: true })).toEqual({
      headline: 'The merge needs you', next: mergeRefusal.text, needsYou: true,
    })
  })

  it('is marked when the words name what a person has to do', () => {
    expect(narrative({ state: 'working', attention: 'needs-you' })).toEqual({ headline: 'The agent has a question', next: 'Work waits until you answer.', needsYou: true })
    expect(narrative({ state: 'merged', closeOut: { status: 'held', reason: 'r', details: 'Full.', needsYou: true } })).toEqual({
      headline: 'Merged', next: 'Full. Overdeck looks again by itself.', needsYou: true,
    })
  })

  it('names the push that it waits for (PAN-7128)', () => {
    const operatorPush = { status: 'push', at: '', fix: 'Push feature/pan-1.', repos: [] } as const
    expect(narrative({ state: 'working', attention: 'awaiting-push', prUnknown: true, operatorPush })).toMatchObject({ headline: 'Ready, waiting for your push', next: 'Push feature/pan-1.' })
  })
})
