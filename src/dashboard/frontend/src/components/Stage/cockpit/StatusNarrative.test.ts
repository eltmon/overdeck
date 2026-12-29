/**
 * `deriveNarrative` (PAN-5310 FR-3): a closed issue's narrative reads plainly
 * — shipped, still has an open PR, or just closed — and never falls through
 * to the working/planning branches below it.
 *
 * PAN-5279 · the Details narrative for an open epic between slices. An epic
 * lands in slices, so one merged slice is progress, never "Shipped".
 */
import { PLANNING_STANDING } from '../../CommandDeck/issueStanding'
import { describe, expect, it } from 'vitest'
import { builderStanding, stalledStanding } from '../../CommandDeck/issueStanding'
import { deriveNarrative, planCountsOf } from './StatusNarrative'
import type { DerivedIssueState } from '../../../types'

describe('planCountsOf (PAN-5928)', () => {
  it('counts completed and cancelled as done, out of the full item list', () => {
    expect(planCountsOf([{ status: 'completed' }, { status: 'cancelled' }, { status: 'running' }])).toEqual({ done: 2, total: 3 })
    expect(planCountsOf([{ status: 'pending' }])).toEqual({ done: 0, total: 1 })
  })

  it('returns undefined for an empty list', () => {
    expect(planCountsOf([])).toBeUndefined()
  })
})

function closedIssue(overrides: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: 'PAN-1', state: 'closed', ...overrides }
}

describe('deriveNarrative while the state is not known (PAN-7425)', () => {
  const base = { hasPlan: false, ci: undefined, plan: undefined, workRunning: false }
  const failing = { summary: { total: 29, passed: 24, failed: 0, running: 0, skipped: 4, pending: 0, cancelled: 1 } } as never

  it.each([
    ['no state', undefined], ['a pull request nobody knows of yet', { issueId: 'PAN-1', state: 'backlog', prUnknown: true }],
    ['commits of a merged branch', { issueId: 'PAN-1', state: 'working', prUnknown: true }],
  ])('names no phase with %s', (_, issue) => {
    expect(deriveNarrative({ ...base, issue: issue as DerivedIssueState | undefined })).toEqual({ headline: '', next: '', needsYou: false })
    expect(deriveNarrative({ ...base, issue: issue as DerivedIssueState | undefined, ci: failing, plan: { done: 1, total: 3 } }).headline).toBe('')
  })

  it('says Closed for a closed issue, and still says that an agent works', () => {
    expect(deriveNarrative({ ...base, issue: { issueId: 'PAN-1', state: 'closed', prUnknown: true } }).headline).toBe('Closed')
    expect(deriveNarrative({ ...base, issue: undefined, trackerClosed: true }).headline).toBe('Closed')
    expect(deriveNarrative({ ...base, issue: undefined, workRunning: true }).headline).toBe('The crew is writing code')
  })

  it('still names planning for an issue that is known to have nothing', () => {
    expect(deriveNarrative({ ...base, issue: { issueId: 'PAN-1', state: 'backlog' } }).headline).toBe('Planning what to build')
  })
})

describe('deriveNarrative names who builds the issue (PAN-7562)', () => {
  const working: DerivedIssueState = { issueId: 'PAN-1', state: 'working' }
  const base = { hasPlan: true, issue: working, ci: undefined, plan: { done: 3, total: 7 }, workRunning: false }
  const builder = { name: 'Fix login', href: '/conv/41', hint: 'Fix login works on PAN-2 now.', onlyLinked: false }
  const building = builderStanding({ ...builder, kind: 'building' })
  const waiting = builderStanding({ ...builder, kind: 'waiting' })
  const stalled = stalledStanding(Date.parse('2026-12-25T12:00:00'), Date.parse('2026-12-27T12:00:00'))

  it.each([
    ['building', building, 'Building: Fix login', 'Up next: the reviewer checks the finished work. Nothing needs you yet.'],
    ['waiting', waiting, 'Waiting: Fix login', 'Fix login works on PAN-2 now.'],
    ['stalled', stalled, 'Stalled: no agent since Dec 25', 'Start an agent or a conversation to go on.'],
  ])('uses the words of the lanes when it is %s', (_name, standing, headline, next) => {
    expect(deriveNarrative({ ...base, standing })).toEqual({ headline, next, needsYou: false })
    expect(deriveNarrative({ ...base, standing, asked: true })).toMatchObject({ headline, needsYou: true, next: expect.stringMatching(/A question is waiting for you\.$/) })
  })

  const CREW = 'The crew fixes the checks before anything ships.'
  const START = 'Start an agent or a conversation to go on.'
  it.each([
    ['an agent of its own and no standing', true, null, CREW, true],
    ['an agent of its own beside a waiting conversation', true, waiting, CREW, true],
    ['an agent of its own on a stalled issue', true, stalled, CREW, true],
    ['a building conversation', false, building, CREW, true],
    ['nobody known', false, null, CREW, true],
    ['a waiting conversation', false, waiting, 'Fix login works on PAN-2 now.', false],
    ['nobody on a stalled issue', false, stalled, START, false],
  ] as const)('says who goes on after failing checks with %s (PAN-7582)', (_name, workRunning, standing, next, nothingNeedsYou) => {
    const failing = { summary: { total: 3, passed: 2, failed: 1, running: 0, skipped: 0, pending: 0, cancelled: 0 } } as never
    const headline = 'Automated checks are failing (2/3 passing)'
    const args = { ...base, ci: failing, workRunning, standing }
    expect(deriveNarrative(args)).toEqual({ headline, next: nothingNeedsYou ? `${next} Nothing needs you yet.` : next, needsYou: false })
    expect(deriveNarrative({ ...args, asked: true })).toEqual({ headline, next: `${next} A question is waiting for you.`, needsYou: true })
  })

  it('keeps its texts for an agent of its own, failing checks, a review, an approval and a merge', () => {
    const failing = { summary: { total: 3, passed: 2, failed: 1, running: 0, skipped: 0, pending: 0, cancelled: 0 } } as never
    expect(deriveNarrative({ ...base, workRunning: true, standing: building }).headline).toBe('The crew is writing code — 3 of 7 tasks done')
    expect(deriveNarrative({ ...base, standing: PLANNING_STANDING })).toMatchObject({ headline: 'Planning', next: 'A plan gets written before any code. Nothing needs you yet.' })
    expect(deriveNarrative({ ...base, ci: failing, standing: building }).headline).toBe('Automated checks are failing (2/3 passing)')
    for (const state of ['in-review', 'changes-requested', 'ready', 'merged', 'closed'] as const) {
      const issue = { ...working, state }
      expect(deriveNarrative({ ...base, issue, standing: stalled })).toEqual(deriveNarrative({ ...base, issue }))
    }
  })
})

describe('deriveNarrative for a planned issue (PAN-8011)', () => {
  const planned: DerivedIssueState = { issueId: 'PAN-1', state: 'planned' }
  const base = { hasPlan: true, issue: planned, ci: undefined, plan: { done: 0, total: 7 }, workRunning: false }

  it.each([['open tasks', base], ['no plan file here', { ...base, hasPlan: false, plan: undefined }]])('says that nobody started it with %s', (_name, args) => {
    expect(deriveNarrative(args)).toEqual({ headline: 'Planned, not started', next: 'The plan is ready; work begins when it’s picked up. Nothing needs you yet.', needsYou: false })
  })

  it('leaves the words to a running agent, a planner and a started issue', () => {
    expect(deriveNarrative({ ...base, workRunning: true }).headline).toBe('The crew is writing code — 0 of 7 tasks done')
    expect(deriveNarrative({ ...base, standing: PLANNING_STANDING }).headline).toBe('Planning')
    expect(deriveNarrative({ ...base, issue: { ...planned, state: 'working' } }).headline).toBe('The crew is writing code — 0 of 7 tasks done')
  })
})

describe('deriveNarrative for a closed issue (PAN-5310)', () => {
  it('reads shipped for a closed issue with a merged PR (ac1)', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: closedIssue({ pr: { url: 'u', number: 5, reviewState: 'approved', checks: 'green', mergeable: true, merged: true } }),
      ci: undefined,
      plan: undefined,
      workRunning: false,
    })
    expect(model.headline).toBe('Shipped — this change is on main')
    expect(model.needsYou).toBe(false)
  })

  it('names the still-open PR for a closed issue (ac2)', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: closedIssue({ pr: { url: 'u', number: 614, reviewState: 'review-requested', checks: 'pending', mergeable: null } }),
      ci: undefined,
      plan: undefined,
      workRunning: false,
    })
    expect(model.headline).toBe('Closed, but pull request #614 is still open — close or merge it')
    expect(model.needsYou).toBe(true)
  })

  it('reads Closed for a closed issue with no PR, never the working headline (ac3)', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: closedIssue(),
      ci: undefined,
      plan: { done: 0, total: 13 },
      workRunning: true,
    })
    expect(model.headline).toBe('Closed')
  })

  it('reads Closed from trackerClosed alone, never the planning headline (ac4)', () => {
    const model = deriveNarrative({
      hasPlan: false,
      issue: undefined,
      ci: undefined,
      plan: undefined,
      workRunning: false,
      trackerClosed: true,
    })
    expect(model.headline).toBe('Closed')
  })

  it('keeps the working headline for a working issue (ac5)', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: { issueId: 'PAN-1', state: 'working' },
      ci: undefined,
      plan: undefined,
      workRunning: true,
    })
    expect(model.headline.startsWith('The crew is writing code')).toBe(true)
  })
})

const epic: DerivedIssueState = {
  issueId: 'PAN-4753',
  state: 'planned',
  mergedSlice: { number: 5254, url: 'https://github.com/eltmon/overdeck/pull/5254' },
}

describe('deriveNarrative', () => {
  it('deriveNarrative does not say Shipped for an open epic with remaining plan items', () => {
    const model = deriveNarrative({ hasPlan: true, issue: epic, ci: undefined, plan: { done: 2, total: 13 }, workRunning: false })
    expect(model.headline).not.toMatch(/Shipped/)
    expect(model.headline).toBe('Slice merged (#5254) — 2 of 13 tasks done')
    expect(model.next).not.toMatch(/closing the issue out/)
  })

  it('names the slice when the plan has no counts', () => {
    const model = deriveNarrative({ hasPlan: true, issue: epic, ci: undefined, plan: undefined, workRunning: false })
    expect(model.headline).toBe('Slice merged (#5254) — more slices to land')
  })

  it('shows the crew at work once the next slice is running', () => {
    const model = deriveNarrative({ hasPlan: true, issue: { ...epic, state: 'working' }, ci: undefined, plan: { done: 2, total: 13 }, workRunning: true })
    expect(model.headline).toBe('The crew is writing code — 2 of 13 tasks done')
  })

  // PAN-7452: the header uses the words of the issue lists.
  const merged = (closeOut?: DerivedIssueState['closeOut'], asked = false) => deriveNarrative({
    hasPlan: true, issue: { issueId: 'PAN-1', state: 'merged', ...(closeOut ? { closeOut } : {}) }, ci: undefined, plan: undefined, workRunning: false, asked,
  })
  it.each<[DerivedIssueState['closeOut'], string, string, boolean]>([
    [undefined, 'Merged', 'Merged. It is not known yet when the issue closes.', false],
    [{ status: 'not-live' }, 'Merged, waits for a restart', 'The running Overdeck does not have this change yet. After it does, the issue closes by itself.', false],
    [{ status: 'scheduled', closesAt: new Date(Date.now() + 90 * 60_000 + 30_000).toISOString() }, 'Merged, closes by itself in 1h 31m', 'Nothing to do. Overdeck looks every 5 minutes, so it can be a few minutes later.', false],
    [{ status: 'held', reason: 'short', details: 'Full.', needsYou: true }, 'Merged, not closed: short', 'Full. Overdeck looks again by itself.', true],
    [{ status: 'held', reason: 'short', details: 'Full.' }, 'Merged, not closed: short', 'Full. Overdeck looks again by itself.', false],
    [{ status: 'manual', details: 'Off.' }, 'Merged, close it yourself', 'Off. Use Close out in the Actions menu.', false],
  ])('says of a merged issue with closeOut %j: %s', (closeOut, headline, next, needsYou) => {
    expect(merged(closeOut)).toEqual({ headline, next, needsYou })
    // A question of the Flywheel or an agent still counts.
    expect(merged(closeOut, true)).toEqual({ headline, next: `${next} A question is waiting for you.`, needsYou: true })
  })

  it('says only Merged when the closing time is long over (PAN-7452)', () => {
    const closesAt = '2026-12-26T17:44:00.000Z'
    const issue = { issueId: 'PAN-1', state: 'merged' as const, closeOut: { status: 'scheduled' as const, closesAt } }
    expect(deriveNarrative({ hasPlan: true, issue, ci: undefined, plan: undefined, workRunning: false, now: Date.parse(closesAt) + 16 * 60_000 }).headline).toBe('Merged')
  })

  it('keeps the words of a kept ticket, and says in the headline that a person closes it (PAN-7452)', () => {
    const model = deriveNarrative({
      hasPlan: true, ci: undefined, plan: undefined, workRunning: false,
      issue: { issueId: 'PAN-1', state: 'merged', ticket: { tracker: 'jira', status: 'QA', closedOut: false }, closeOut: { status: 'manual', details: 'Off.' } },
    })
    expect(model).toEqual({
      headline: 'Merged, close it yourself',
      next: 'The ticket is QA in Jira. Close out cleans up the workspace and leaves the ticket alone.',
      needsYou: false,
    })
  })

  // PAN-7108 (WI-14, issue-page-both-facts.ac2/ac4): the merged branch names
  // the ticket's own status instead of assuming Overdeck will close it.
  it('ac2: names the ticket and says nothing needs you once Overdeck closed it out', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: { issueId: 'PAN-1', state: 'merged', ticket: { tracker: 'jira', status: 'QA', closedOut: true } },
      ci: undefined,
      plan: undefined,
      workRunning: false,
    })
    expect(model.headline).toBe('Merged')
    expect(model.next).toBe('The ticket is QA in Jira. Nothing needs you.')
    expect(model.needsYou).toBe(false)
  })

  it('names the ticket and points at close-out before Overdeck has closed it out', () => {
    const model = deriveNarrative({
      hasPlan: true,
      issue: { issueId: 'PAN-1', state: 'merged', ticket: { tracker: 'jira', status: 'QA', closedOut: false } },
      ci: undefined,
      plan: undefined,
      workRunning: false,
    })
    expect(model.next).toBe('The ticket is QA in Jira. Close out cleans up the workspace and leaves the ticket alone.')
  })

})

describe('deriveNarrative for a PR the pipeline never picked up (PAN-6824)', () => {
  const narrative = (prOutsidePipeline?: DerivedIssueState['prOutsidePipeline']) => deriveNarrative({
    hasPlan: true,
    issue: {
      issueId: 'PAN-1',
      state: 'in-review',
      pr: { url: 'u', number: 7, reviewState: 'review-requested', checks: 'green', mergeable: true },
      ...(prOutsidePipeline ? { prOutsidePipeline } : {}),
    },
    ci: undefined,
    plan: undefined,
    workRunning: false,
  })

  it('says a conversation is still working on it', () => {
    const model = narrative({ prNumber: 7, fix: 'x', worktreePath: '/hoff', workingConversation: '20261219-6193' })
    expect(model.headline).toBe('Built in a conversation')
    expect(model.needsYou).toBe(false)
  })

  it('says review never started when no conversation uses the branch', () => {
    const model = narrative({ prNumber: 7, fix: 'x' })
    expect(model.headline).toBe('Review never started')
    expect(model.needsYou).toBe(true)
  })

  it('says In review for a PR inside the pipeline', () => {
    expect(narrative()).toMatchObject({ headline: 'In review', next: 'If it passes, it lines up to ship. Nothing needs you yet.' })
  })
})

describe('deriveNarrative from the review on has the words of the issue lists (PAN-7616)', () => {
  const PR = { url: 'u', number: 7, reviewState: 'approved', checks: 'pending', mergeable: true } as const
  const failing = { summary: { total: 3, passed: 2, failed: 1, running: 0, skipped: 0, pending: 0, cancelled: 0 } } as never
  it.each<[string, Partial<DerivedIssueState>, string, string]>([
    ['ready', { state: 'ready' }, 'Approved, waits for the merge', 'Waiting on you: press Merge when you want it on main.'],
    ['changes requested', { state: 'changes-requested' }, 'Changes requested', 'The crew is addressing them, then review runs again. Nothing needs you yet.'],
    ['a second review', { state: 'changes-requested', times: { spans: [{ step: 'review', from: 1 }] } }, 'In review again', 'If it passes, it lines up to ship. Nothing needs you yet.'],
    ['tests that run', { state: 'in-review', pr: { ...PR, approvedAtHead: true, checksLeft: 2 } }, 'Approved, 2 tests left', 'It can merge when its last checks pass. Nothing needs you yet.'],
    ['a failed test', { state: 'in-review', pr: { ...PR, approvedAtHead: true, checks: 'red' } }, 'Approved, a test failed', 'The crew fixes the checks before anything ships. Nothing needs you yet.'],
  ])('%s', (_name, state, headline, next) => {
    const issue = { issueId: 'PAN-1', state: 'backlog', ...state } as DerivedIssueState
    expect(deriveNarrative({ hasPlan: true, issue, ci: undefined, plan: undefined, workRunning: false })).toMatchObject({ headline, next })
  })

  it('says who goes on with a review whose checks fail', () => {
    const issue = { issueId: 'PAN-1', state: 'in-review', pr: { ...PR, checks: 'red' } } as DerivedIssueState
    const stalled = stalledStanding(0, 0)
    const args = { hasPlan: true, issue, ci: failing, plan: undefined, workRunning: false }
    expect(deriveNarrative(args)).toMatchObject({ headline: 'In review, a test failed', next: 'The crew fixes the checks before anything ships. Nothing needs you yet.' })
    expect(deriveNarrative({ ...args, standing: stalled })).toMatchObject({ headline: 'In review, a test failed', next: 'Start an agent or a conversation to go on.' })
  })
})

describe('deriveNarrative for an operator-push wait (PAN-7128)', () => {
  const narrative = (status: NonNullable<DerivedIssueState['operatorPush']>['status'], fix: string) => deriveNarrative({
    hasPlan: true,
    issue: { issueId: 'PAN-7', state: 'working', attention: 'awaiting-push', operatorPush: { status, at: '2026-12-23T00:00:00Z', fix, repos: [] } },
    ci: undefined,
    plan: { done: 3, total: 3 },
    workRunning: true,
  })

  it('says the work is ready and the next line names the branch (ac1)', () => {
    const model = narrative('push', 'Ready, waiting for your push: 2 commit(s) on feature/pan-7 in /ws.')
    expect(model.headline).toBe('Ready, waiting for your push')
    expect(model.next).toContain('feature/pan-7')
    expect(model.needsYou).toBe(true)
  })

  it('says the push arrived and the pull request is next (ac4)', () => {
    expect(narrative('pull-request', 'Your push of feature/pan-7 arrived.').headline).toBe('Pushed, waiting for the pull request')
    expect(narrative('nothing-to-push', 'Every item is closed with evidence.').headline).toBe('Finished, nothing to push')
  })
})
