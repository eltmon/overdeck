import { beforeEach, describe, expect, it, vi } from 'vitest'

const navigateToDecisionSubject = vi.fn()
const requestReopen = vi.fn()
const openAgentRequestDialog = vi.fn()

vi.mock('../../navigateToDecision', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../navigateToDecision')>()),
  navigateToDecisionSubject: (...args: unknown[]) => navigateToDecisionSubject(...args),
}))
vi.mock('../../agentRequestDialogStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agentRequestDialogStore')>()),
  openAgentRequestDialog: (...args: unknown[]) => openAgentRequestDialog(...args),
}))
import type { DerivedIssueState } from '@overdeck/contracts'
import { buildNeedsYouList, needsYouItemKey, parseNeedsYouTarget } from '@overdeck/contracts'
import type { PendingInputSubject } from '../../store'
import { chatPlaceDecisions, mcpSignInDecisions, type Decision } from '../../useDecisions'
import type { NeedsYouRow } from '../../../components/flywheel/needsYouRows'
import { buildNeedsYouItems, isSubjectUnresolved, issueOpenedBy, splitNeedsYouByProject, type NeedsYouItem, type NeedsYouSources } from '../needsYou'
import { useAskUserQuestionUiStore } from '../../askUserQuestionUiStore'
import { buildProjectResolver } from '../projectOf'
import { useRestartRecoveryDialogStore } from '../../restartRecoveryDialogStore'
import { consumePendingReveal } from '../../flywheelReveal'

const projectOf = buildProjectResolver(
  [
    { key: 'od-registry', name: 'overdeck', path: '/home/u/Projects/overdeck', linearTeam: 'PAN' },
    { key: 'krux', path: '/home/u/Projects/krux', linearTeam: 'KRUX' },
  ],
  [{ name: 'chat-1', tmuxSession: 'conv-chat-1', cwd: '/home/u/Projects/krux' }],
)

const emptyResolution = {
  answeredToolUseIds: new Set<string>(),
  dismissedSubjectIds: new Set<string>(),
  resolvedPlanToolUseIds: new Set<string>(),
  dismissedPlanSubjectIds: new Set<string>(),
}

function sources(overrides: Partial<NeedsYouSources> = {}): NeedsYouSources {
  return {
    subjects: [],
    resolution: emptyResolution,
    derived: {},
    flywheelRows: [],
    decisions: [],
    issueTitles: new Map([['PAN-12', 'Frame seams']]),
    projectOf,
    ...overrides,
  }
}

function subject(agentId: string, extra: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId, source: 'agent', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '', ...extra }
}

function auq(toolUseId: string, question: string): PendingInputSubject['pendingAskUserQuestion'] {
  return { toolUseId, questions: [{ question }] } as unknown as PendingInputSubject['pendingAskUserQuestion']
}

function decision(id: string, extra: Partial<Decision> = {}): Decision {
  return { id, source: 'agent', label: id, kinds: [], since: '', blocking: false, ...extra }
}

function derived(issueId: string): DerivedIssueState {
  return { issueId, state: 'in-progress', attention: 'needs-you' } as unknown as DerivedIssueState
}

function row(text: string, key = needsYouItemKey(text)): NeedsYouRow {
  const { label, target } = parseNeedsYouTarget(text)
  return { key, text, label, ...(target ? { target } : {}) }
}

function secretRequest(extra: Partial<NonNullable<Decision['agentRequest']>> = {}): NonNullable<Decision['agentRequest']> {
  return { id: 'req-1', kind: 'secret', name: 'OPENAI_API_KEY', prompt: 'p', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', expiresAt: '', ...extra }
}

beforeEach(() => {
  navigateToDecisionSubject.mockReset()
  openAgentRequestDialog.mockReset()
  requestReopen.mockReset()
  useAskUserQuestionUiStore.setState({ requestReopen })
})

describe('buildNeedsYouItems (PAN-5287 §6.5)', () => {
  it('drops a subject whose AskUserQuestion was answered', () => {
    const s = subject('agent-pan-12', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-1', 'Which way?') })
    const resolution = { ...emptyResolution, answeredToolUseIds: new Set(['tu-1']) }
    expect(isSubjectUnresolved(s, resolution)).toBe(false)
    expect(buildNeedsYouItems(sources({ subjects: [s], resolution }))).toEqual([])
  })

  it('folds two subjects on one issue and its needs-you attention into one item', () => {
    const items = buildNeedsYouItems(
      sources({
        subjects: [
          subject('review-pan-12-a', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-a', 'Approve the plan?'), since: '2026-11-14T10:00:00Z' }),
          subject('review-pan-12-b', { issueId: 'pan-12', pendingAskUserQuestion: auq('tu-b', 'Second?') }),
        ],
        derived: { 'PAN-12': derived('PAN-12') },
      }),
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ key: 'issue:PAN-12', kind: 'pending-input', ask: '2 questions. First: Approve the plan?', projectKey: 'od-registry' })
    expect(items[0].title).toContain('PAN-12')
  })

  it('keeps a flywheel row without an issue id as its own item', () => {
    const items = buildNeedsYouItems(sources({ flywheelRows: [row('Approve the restart', 'approve-the-restart')] }))
    expect(items).toEqual([
      expect.objectContaining({ key: 'flywheel:approve-the-restart', kind: 'flywheel', title: 'Flywheel', ask: 'Approve the restart' }),
    ])
  })

  it('files a flywheel row naming an issue under flywheel:<key> with issueId, title and project, replacing the placeholder', () => {
    const items = buildNeedsYouItems(
      sources({ derived: { 'PAN-12': derived('PAN-12') }, flywheelRows: [row('Merge PAN-12 needs you')] }),
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ key: `flywheel:${needsYouItemKey('Merge PAN-12 needs you')}`, kind: 'flywheel', issueId: 'PAN-12', projectKey: 'od-registry' })
    expect(items[0].title).toContain('PAN-12')
  })

  it('lists two flywheel rows naming the same issue as two items', () => {
    const items = buildNeedsYouItems(
      sources({
        flywheelRows: [row('MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>'), row('MIN-1157 decide B')],
      }),
    )
    expect(items).toHaveLength(2)
    expect(items[0].key).not.toBe(items[1].key)
    expect(items[0].issueId).toBe('MIN-1157')
    expect(items[1].issueId).toBe('MIN-1157')
    expect(items[0].ask).not.toContain('<')
  })

  it('keeps a pending-input item and a flywheel row on the same issue as two items', () => {
    const s = subject('agent-pan-12', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-1', 'Which way?') })
    const items = buildNeedsYouItems(sources({ subjects: [s], flywheelRows: [row('Merge PAN-12 needs you', 'merge-pan-12')] }))
    expect(items.map((i) => i.key)).toEqual(['issue:PAN-12', 'flywheel:merge-pan-12'])
  })

  it('strips the target from ask and opens the row\'s Flywheel card, not the target', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const target = 'https://example.com/decide'
    const [item] = buildNeedsYouItems(sources({ flywheelRows: [row(`decide X <${target}>`)] }))
    expect(item.ask).not.toContain('<')
    expect(item.target).toBe(target)
    item.open()
    expect(openSpy).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/flywheel')
    expect(consumePendingReveal()).toEqual({ rowKey: needsYouItemKey(`decide X <${target}>`) })
    openSpy.mockRestore()
  })

  it('treats a malformed target as absent and still opens the Flywheel card (review finding)', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const pushState = vi.spyOn(window.history, 'pushState')
    const [item] = buildNeedsYouItems(sources({ flywheelRows: [row('Review PAN-12 <https://%>')] }))
    expect(item.target).toBeUndefined()
    expect(item.issueId).toBe('PAN-12')
    item.open()
    expect(openSpy).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/flywheel')
    openSpy.mockRestore()
    pushState.mockRestore()
  })

  it('ignores an issue id that appears only in the target', () => {
    const [item] = buildNeedsYouItems(
      sources({ flywheelRows: [row('rotate secrets <https://linear.app/x/issue/MIN-1157>')] }),
    )
    expect(item.issueId).toBeUndefined()
    expect(item.title).toBe('Flywheel')
  })

  it('opens the row\'s Flywheel card whether or not the row names an issue', () => {
    const pushState = vi.spyOn(window.history, 'pushState')
    window.history.pushState({}, '', '/')
    const [withId] = buildNeedsYouItems(sources({ flywheelRows: [row('Merge PAN-12 needs you')] }))
    withId.open()
    expect(window.location.pathname).toBe('/flywheel')
    expect(consumePendingReveal()).toEqual({ rowKey: needsYouItemKey('Merge PAN-12 needs you') })

    window.history.pushState({}, '', '/')
    const [withoutId] = buildNeedsYouItems(sources({ flywheelRows: [row('Approve the restart')] }))
    withoutId.open()
    expect(window.location.pathname).toBe('/flywheel')
    expect(consumePendingReveal()).toEqual({ rowKey: needsYouItemKey('Approve the restart') })
    pushState.mockRestore()
  })

  it('sets issueId on pending-input and placeholder items', () => {
    const s = subject('agent-pan-12', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-1', 'Which way?') })
    const [pendingInput] = buildNeedsYouItems(sources({ subjects: [s] }))
    expect(pendingInput.issueId).toBe('PAN-12')
    const [placeholder] = buildNeedsYouItems(sources({ derived: { 'PAN-12': derived('PAN-12') } }))
    expect(placeholder.issueId).toBe('PAN-12')
  })

  it('lists disk-alert and fleet decisions once and never duplicates a pending-input subject', () => {
    const s = subject('agent-pan-12', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-1', 'Which way?') })
    const items = buildNeedsYouItems(
      sources({
        subjects: [s],
        decisions: [
          decision('agent-pan-12', { issueId: 'PAN-12', kinds: ['askUserQuestion'] }),
          decision('disk-alert', { label: 'Disk space', kinds: ['diskCritical'] }),
          decision('@laptop/agent-krux-3', { label: 'KRUX-3', remote: true, machineLabel: 'laptop' }),
          decision('disk-alert', { label: 'Disk space', kinds: ['diskCritical'] }),
        ],
      }),
    )
    expect(items.map((i) => i.key)).toEqual(['issue:PAN-12', 'decision:disk-alert', 'decision:@laptop/agent-krux-3'])
  })

  it('keeps only the matching project when filtering, dropping decision items', () => {
    const items = buildNeedsYouItems(
      sources({
        subjects: [
          subject('agent-pan-12', { issueId: 'PAN-12' }),
          subject('chat-1', { source: 'conversation', kinds: ['permissionRequest'] }),
        ],
        derived: { 'KRUX-3': derived('KRUX-3') },
        decisions: [decision('disk-alert', { kinds: ['diskCritical'] })],
      }),
      { projectKey: 'od-registry' },
    )
    expect(items.map((i) => i.key)).toEqual(['issue:PAN-12'])
    const krux = buildNeedsYouItems(
      sources({
        subjects: [subject('chat-1', { source: 'conversation', kinds: ['permissionRequest'] })],
        derived: { 'KRUX-3': derived('KRUX-3') },
      }),
      { projectKey: 'krux' },
    )
    expect(krux.map((i) => i.key)).toEqual(['conversation:chat-1', 'issue:KRUX-3'])
  })

  it('orders dated items oldest first, then the rest in insertion order', () => {
    const items = buildNeedsYouItems(
      sources({
        subjects: [
          subject('a', { since: '2026-11-14T12:00:00Z' }),
          subject('b'),
          subject('c', { since: '2026-11-14T09:00:00Z' }),
        ],
      }),
    )
    expect(items.map((i) => i.key)).toEqual(['agent:c', 'agent:a', 'agent:b'])
  })

  it('opens a pending-input item by navigating to its subject and reopening its dialog', () => {
    window.history.replaceState(null, '', '/')
    const s = subject('agent-pan-12', { issueId: 'PAN-12', pendingAskUserQuestion: auq('tu-1', 'Which way?') })
    const [item] = buildNeedsYouItems(sources({ subjects: [s] }))
    item.open()
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-12')
    expect(requestReopen).toHaveBeenCalledWith('agent-pan-12')
  })

  // PAN-6014: a permission prompt opens the subject's conversation view; no dialog is reopened.
  it('sends a conversation permission the card cannot show straight to the terminal', () => {
    window.history.replaceState(null, '', '/')
    const s = subject('chat-1', { source: 'conversation', kinds: ['permissionRequest'], permissionView: 'terminal' })
    const [item] = buildNeedsYouItems(sources({ subjects: [s] }))
    item.open()
    expect(window.location.pathname + window.location.search).toBe('/conv/chat-1?view=terminal')
    expect(requestReopen).not.toHaveBeenCalled()
  })

  it('sends a short conversation permission to the conversation view, where its card answers it', () => {
    window.history.replaceState(null, '', '/')
    const s = subject('chat-1', { source: 'conversation', kinds: ['permissionRequest'], permissionView: 'inline' })
    const [item] = buildNeedsYouItems(sources({ subjects: [s] }))
    item.open()
    expect(window.location.pathname + window.location.search).toBe('/conv/chat-1')
    expect(requestReopen).not.toHaveBeenCalled()
  })

  it("sends an agent's permission prompt to its session terminal in the issue drawer", () => {
    window.history.replaceState(null, '', '/')
    const s = subject('planning-pan-6010', { issueId: 'PAN-6010', kinds: ['permissionRequest'], permissionView: 'terminal' })
    const [item] = buildNeedsYouItems(sources({ subjects: [s] }))
    item.open()
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-6010?tab=terminal&agent=planning-pan-6010')
    expect(requestReopen).not.toHaveBeenCalled()
  })
})

describe('buildNeedsYouItems MCP sign-ins (PAN-6236 FR-7)', () => {
  it('counts one waiting sign-in as exactly one item', () => {
    const decisions = mcpSignInDecisions([{
      id: 'approval-1', clientId: 'c', clientName: 'Cursor', redirectHost: 'grok.com', requestedLevel: 'read',
      ingress: null,
      clientIp: '127.0.0.1', createdAt: '2026-12-06T21:58:00.000Z', expiresAt: '2026-12-06T22:08:00.000Z',
    }])
    const items = buildNeedsYouItems(sources({ decisions }))
    expect(items.map((i) => i.key)).toEqual(['decision:approval-1'])
  })
})

describe('buildNeedsYouItems chat places (PAN-8220)', () => {
  it.each([
    ['slack', '#team', 'People to allow in “#team”'],
    ['slack', null, 'People to allow in a Slack channel'],
    ['google-chat', null, 'People to allow in a Google Chat space'],
  ] as const)('names the place in the title only: %s %s', (provider, label, title) => {
    const decisions = chatPlaceDecisions([{ provider, workspaceId: 'W1', place: 'C1', label, offeredAt: '2026-12-30T10:00:00.000Z' }])
    const [item] = buildNeedsYouItems(sources({ decisions }))
    expect(item!.title).toBe(title)
    expect(item!.decision!.label).toBe('People to allow')
    // The list that the server sends to agents too.
    const [shared] = buildNeedsYouList({ subjects: [], decisions, derived: {}, flywheelRows: [], titles: new Map(), projectOf })
    expect(shared).toMatchObject({ title: 'People to allow', ask: 'Allow people, or choose Not now' })
  })
})

describe('buildNeedsYouItems system rows (PAN-7478)', () => {
  it('opens a page on GitHub in a new tab and leaves the dashboard where it is', () => {
    const link = 'https://github.com/o/r/actions/runs/77'
    const pushState = vi.spyOn(window.history, 'pushState')
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const row = { kind: 'entry', key: 'entry:red-main:o/r:77:again', family: 'other', source: 'cloister', level: 'warn', message: 'r: main is broken and nobody repairs it. Start an agent.', details: null, at: '2026-12-24T06:00:00Z', since: '2026-12-24T06:00:00Z', needsYou: true, link } as const
    buildNeedsYouItems(sources({ feedRows: [row] }))[0]!.open()
    expect(open).toHaveBeenCalledWith(link, '_blank', 'noopener,noreferrer')
    expect(pushState).not.toHaveBeenCalled()
    pushState.mockRestore()
    open.mockRestore()
  })
})

describe('buildNeedsYouItems agent requests (PAN-5541)', () => {
  it('opens the dialog store with the request id, never navigating or pushing history (AC1)', () => {
    const pushState = vi.spyOn(window.history, 'pushState')
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('req-1', { agentRequest: secretRequest() })] }))
    item.open()
    expect(openAgentRequestDialog).toHaveBeenCalledWith('req-1')
    expect(navigateToDecisionSubject).not.toHaveBeenCalled()
    expect(pushState).not.toHaveBeenCalled()
    pushState.mockRestore()
  })

  it('asks "Secret requested: <NAME>" for a secret and "Machine link requested: <hint>" for a machine link', () => {
    const items = buildNeedsYouItems(
      sources({
        decisions: [
          decision('req-1', { agentRequest: secretRequest() }),
          decision('req-2', { agentRequest: { ...secretRequest(), id: 'req-2', kind: 'machine-link', hint: 'my desk Mac' } }),
        ],
      }),
    )
    expect(items.map((i) => i.ask)).toEqual(['Secret requested: OPENAI_API_KEY', 'Machine link requested: my desk Mac'])
  })

  it("files a conversation owner's request under the conversation's project (AC2)", () => {
    const [item] = buildNeedsYouItems(
      sources({ decisions: [decision('req-1', { agentRequest: { ...secretRequest(), agentId: 'chat-1', agentKind: 'conversation', issueId: null } })] }),
    )
    expect(item).toMatchObject({ projectKey: 'krux' })
  })

  it("files an agent owner's request under projectOf.issue(issueId) (AC2)", () => {
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('req-1', { agentRequest: secretRequest({ issueId: 'PAN-7' }) })] }))
    expect(item).toMatchObject({ projectKey: 'od-registry' })
  })

  it('files no projectKey for an agent owner with no issue id', () => {
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('req-1', { agentRequest: secretRequest({ issueId: null }) })] }))
    expect(item.projectKey).toBeUndefined()
  })

  it('keeps the agent-request item when filtering to its project (AC3)', () => {
    const items = buildNeedsYouItems(
      sources({ decisions: [decision('req-1', { agentRequest: secretRequest({ issueId: 'PAN-7' }) })] }),
      { projectKey: 'od-registry' },
    )
    expect(items.map((i) => i.key)).toEqual(['decision:req-1'])
  })
})

describe('buildNeedsYouItems restart recovery (PAN-5803)', () => {
  it('opens the restart-recovery dialog instead of navigating', () => {
    useRestartRecoveryDialogStore.getState().close()
    const snapshot = { lostAt: '2026-12-01T19:04:00.000Z', cause: 'reboot' as const, conversations: [{ name: 'a', title: null }], agents: [], run: null }
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('backend-restart', { kinds: ['backendRestart'], backendRestart: snapshot })] }))
    item!.open()
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true)
    expect(navigateToDecisionSubject).not.toHaveBeenCalled()
  })
})

describe('buildNeedsYouItems usage-limit hold (PAN-5856)', () => {
  it('opens the Activity page, where the hold card lives, instead of a subject', () => {
    window.history.pushState({}, '', '/')
    const snapshot = { entries: [], run: null, autoResumeEnabled: true }
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('usage-limit-hold', { kinds: ['usageLimit'], usageLimitHold: snapshot })] }))
    item!.open()
    expect(window.location.pathname).toBe('/activity')
    expect(window.location.search).toBe('?view=feed')
    expect(navigateToDecisionSubject).not.toHaveBeenCalled()
  })

  // PAN-6057: a near-limit row has no subject; Open shows the provider's usage details.
  it('opens the plan-usage details for a near-limit row instead of a subject', () => {
    const events: unknown[] = []
    const listener = (event: Event) => void events.push((event as CustomEvent).detail)
    window.addEventListener('overdeck:open-plan-usage', listener)
    const window_ = { id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 84, resetsAt: null, windowMinutes: 10080, modelScope: null, limitReached: false }
    const [item] = buildNeedsYouItems(sources({ decisions: [decision('plan-usage-near:claude:native:weekly:none', { kinds: ['planUsageAlert'], blocking: false, planUsageAlert: { provider: 'claude', providerName: 'Claude', window: window_ } })] }))
    item!.open()
    window.removeEventListener('overdeck:open-plan-usage', listener)
    expect(events).toEqual([{ provider: 'claude' }])
    expect(navigateToDecisionSubject).not.toHaveBeenCalled()
    expect(item!.ask).toBe('Switch the account, or pause work')
  })
})

describe('issueOpenedBy (PAN-8072)', () => {
  const one = (over: Partial<NeedsYouSources>) => {
    const items = buildNeedsYouItems(sources(over))
    expect(items).toHaveLength(1)
    return issueOpenedBy(items[0]!)
  }
  const asked = { pendingAskUserQuestion: auq('tu-1', 'Which way?') }

  it("names the issue of an agent's question, of a decision and of a derived state", () => {
    expect(one({ subjects: [subject('agent-pan-12', { issueId: 'PAN-12', ...asked })] })).toBe('PAN-12')
    expect(one({ decisions: [decision('agent-pan-12', { issueId: 'PAN-12' })] })).toBe('PAN-12')
    expect(one({ derived: { 'PAN-12': derived('PAN-12') } })).toBe('PAN-12')
  })

  it('names none where a click opens something else', () => {
    expect(one({ subjects: [subject('conv-chat-1', { source: 'conversation', issueId: 'PAN-12', ...asked })] })).toBeUndefined()
    expect(one({ flywheelRows: [row('Merge PAN-12 needs you')] })).toBeUndefined()
    const item = { key: 'k', kind: 'system', title: 't', ask: 'a', issueId: 'PAN-12', open: vi.fn() } as unknown as NeedsYouItem
    const elsewhere = [
      { agentRequest: secretRequest() }, { agentQuestion: {} }, { backendRestart: {} }, { usageLimitHold: {} }, { planUsageAlert: {} }, { source: 'conversation' },
    ] as unknown as Partial<Decision>[]
    for (const extra of elsewhere) {
      expect(issueOpenedBy({ ...item, decision: decision('d', { issueId: 'PAN-12', ...extra }) }), Object.keys(extra)[0]).toBeUndefined()
    }
    expect(issueOpenedBy({ ...item, entry: {} } as unknown as NeedsYouItem)).toBeUndefined()
  })
})

describe('splitNeedsYouByProject (PAN-6898)', () => {
  const item = (key: string, projectKey?: string): NeedsYouItem => ({ key, kind: 'decision', projectKey, title: key, ask: key, open: () => {} })
  const items = [item('a-2', 'a'), item('b-1', 'b'), item('none'), item('a-1', 'a')]

  it('keeps the project items in the shared order and counts every other item as outside', () => {
    const split = splitNeedsYouByProject(items, 'a')
    expect(split.here.map((i) => i.key)).toEqual(['a-2', 'a-1'])
    expect(split.outside).toBe(2)
  })

  it('is empty without a project key', () => {
    expect(splitNeedsYouByProject(items, undefined)).toEqual({ here: [], outside: 0 })
  })
})
