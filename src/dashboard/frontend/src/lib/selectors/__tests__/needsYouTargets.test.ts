/**
 * PAN-8220: where a press on each kind of Needs-you item leads. The kinds come from `NEEDS_YOU_ACTION`
 * at run time, so a new kind that makes an item fails here until it has a row.
 */
import { NEEDS_YOU_ACTION, connectionBreakDecisions, fleetDecisions, type ConnectionBreakSnapshot, type PendingInputSubject } from '@overdeck/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { FEED_DECISIONS } from '../../../test-utils/needsYouDecisions'
import { useAgentQuestionDialogStore } from '../../agentQuestionDialogStore'
import { useAgentRequestDialogStore } from '../../agentRequestDialogStore'
import { useAskUserQuestionUiStore } from '../../askUserQuestionUiStore'
import { useNeedsYouDialogStore } from '../../needsYouDialogStore'
import { useRestartRecoveryDialogStore } from '../../restartRecoveryDialogStore'
import type { Decision } from '../../useDecisions'
import { buildNeedsYouItems, issueOpenedBy } from '../needsYou'

interface Target {
  path: string
  /** The question or plan window that is asked for. */
  window: string | null
  dialog: string | null
  request: string | null
  question: string | null
  restart: boolean
  usage: string | null
}
const NOWHERE: Target = { path: '/', window: null, dialog: null, request: null, question: null, restart: false, usage: null }

interface Row { name: string; subject?: PendingInputSubject; decision?: Decision; target: Partial<Target> }

const AGENT = 'agent-x'
const ISSUE_PATH = '/issues/PAN-12'
const CONVERSATION_PATH = '/conv/chat-1'

/** A waiting conversation, an agent with an issue and one without. */
function waiting(kind: string, extra: Partial<PendingInputSubject> = {}, own: { withoutIssue: Partial<Target>; window?: boolean; query?: string } = { withoutIssue: { dialog: `agent:${AGENT}` }, window: true }): Row[] {
  const base = { kinds: [kind], permissionRequestIds: [], since: '', ...extra }
  const asksFor = (id: string) => (own.window ? { window: id } : {})
  return [
    { name: 'conversation', subject: { ...base, agentId: 'chat-1', source: 'conversation' }, target: { path: `${CONVERSATION_PATH}${own.query ? '?view=terminal' : ''}`, ...asksFor('chat-1') } },
    { name: 'agent with an issue', subject: { ...base, agentId: AGENT, source: 'agent', issueId: 'PAN-12' }, target: { path: `${ISSUE_PATH}${own.query ?? ''}`, ...asksFor(AGENT) } },
    { name: 'agent without an issue', subject: { ...base, agentId: AGENT, source: 'agent' }, target: own.withoutIssue },
  ]
}

function broken(kind: 'agent' | 'conversation', id: string, issueId: string | null): Decision {
  const entry = { session: id, id, kind, label: id, issueId, role: null, since: '2026-12-30T10:00:00.000Z', tries: 3, state: 'gave-up', reason: 'tries' }
  return connectionBreakDecisions({ entries: [entry] } as ConnectionBreakSnapshot)[0]!
}

const feed = (kind: keyof typeof FEED_DECISIONS, target: Partial<Target>): Row => ({ name: 'notice', decision: FEED_DECISIONS[kind][0], target })
const inDialog = (kind: keyof typeof FEED_DECISIONS): Row[] => [feed(kind, { dialog: `decision:${FEED_DECISIONS[kind][0]!.id}` })]

const QUESTION = { toolUseId: 'tu-1', askedAt: '', questions: [{ question: 'Which way?', options: [] }] } as unknown as PendingInputSubject['pendingAskUserQuestion']
const PLAN = { toolUseId: 'plan-1', askedAt: '', plan: '# Plan' } as PendingInputSubject['pendingProposedPlan']

const ROWS: Record<string, Row[]> = {
  askUserQuestion: waiting('askUserQuestion', { pendingAskUserQuestion: QUESTION }, { withoutIssue: { window: AGENT }, window: true }),
  exitPlanMode: waiting('exitPlanMode', { pendingProposedPlan: PLAN }, { withoutIssue: { window: AGENT }, window: true }),
  permissionRequest: [
    ...waiting('permissionRequest', { permissionView: 'terminal' }, { withoutIssue: { dialog: `agent:${AGENT}` }, query: `?tab=terminal&agent=${AGENT}` }),
    // The question's window stays closed while the prompt waits.
    { name: 'agent without an issue whose question waits behind the prompt', subject: { agentId: AGENT, source: 'agent', kinds: ['askUserQuestion', 'permissionRequest'], permissionRequestIds: [], since: '', permissionView: 'terminal', pendingAskUserQuestion: QUESTION }, target: { dialog: `agent:${AGENT}` } },
  ],
  sessionResume: waiting('sessionResume'),
  rateLimit: waiting('rateLimit'),
  paneChoice: waiting('paneChoice'),
  usageLimit: [...waiting('usageLimit'), { ...feed('usageLimitHold', { path: '/activity?view=feed' }), name: 'hold of all sessions' }],
  agentTurnEnded: waiting('agentTurnEnded'),
  paneQuestion: waiting('paneQuestion'),
  heldKickoff: waiting('heldKickoff'),
  connectionBroke: [
    { name: 'conversation', decision: broken('conversation', 'chat-1', null), target: { path: CONVERSATION_PATH } },
    { name: 'agent with an issue', decision: broken('agent', AGENT, 'PAN-12'), target: { path: ISSUE_PATH } },
    { name: 'agent without an issue', decision: broken('agent', AGENT, null), target: { dialog: `decision:${AGENT}` } },
  ],
  secretRequest: [feed('secretRequest', { request: 'req-secret' })],
  machineLink: [feed('machineLink', { request: 'req-link' })],
  signInRequest: [feed('signInRequest', { request: FEED_DECISIONS.signInRequest[0]!.id })],
  agentQuestion: [feed('agentQuestion', { question: 'q-1' })],
  backendRestart: [feed('backendRestart', { restart: true })],
  planUsageAlert: [feed('planUsageAlert', { usage: 'claude' })],
  mcpSignIn: inDialog('mcpSignIn'),
  connectorRequest: inDialog('connectorRequest'),
  connectorConnected: inDialog('connectorConnected'),
  diskLow: inDialog('diskLow'),
  diskCritical: inDialog('diskCritical'),
  machineUnreachable: inDialog('machineUnreachable'),
  harnessUpdateFailed: inDialog('harnessUpdateFailed'),
  planHomeDrift: inDialog('planHomeDrift'),
  githubAppIncomplete: inDialog('githubAppIncomplete'),
  chatPlace: inDialog('chatPlace'),
  budgetHold: inDialog('budgetHold'),
  awaitingPush: inDialog('awaitingPush'),
}

const itemOf = ({ subject, decision }: Pick<Row, 'subject' | 'decision'>) => {
  const items = buildNeedsYouItems({
    subjects: subject ? [subject] : [],
    decisions: decision ? [decision] : [],
    resolution: { answeredToolUseIds: new Set(), dismissedSubjectIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedPlanSubjectIds: new Set() },
    derived: {},
    flywheelRows: [],
    issueTitles: new Map(),
    projectOf: { issue: () => undefined, conversation: () => undefined } as never,
  })
  expect(items).toHaveLength(1)
  return items[0]!
}

/** Everything that a press can open, read after it. The title is a link to the issue exactly when the press opens it (PAN-8072). */
function press(row: Pick<Row, 'subject' | 'decision'>): Target {
  let usage: string | null = null
  const onUsage = (event: Event) => { usage = (event as CustomEvent<{ provider: string }>).detail.provider }
  window.addEventListener('overdeck:open-plan-usage', onUsage)
  const item = itemOf(row)
  item.open()
  window.removeEventListener('overdeck:open-plan-usage', onUsage)
  expect(issueOpenedBy(item)).toBe(window.location.pathname === ISSUE_PATH ? 'PAN-12' : undefined)
  return {
    path: window.location.pathname + window.location.search,
    window: useAskUserQuestionUiStore.getState().reopenId,
    dialog: useNeedsYouDialogStore.getState().item?.key ?? null,
    request: useAgentRequestDialogStore.getState().requestId,
    question: useAgentQuestionDialogStore.getState().questionId,
    restart: useRestartRecoveryDialogStore.getState().open,
    usage,
  }
}

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  useAskUserQuestionUiStore.setState({ reopenId: null })
  useNeedsYouDialogStore.getState().close()
  useAgentRequestDialogStore.getState().close()
  useAgentQuestionDialogStore.getState().close()
  useRestartRecoveryDialogStore.getState().close()
})

describe('where a Needs-you item leads (PAN-8220)', () => {
  it('has a row for every kind that makes an item', () => {
    const kinds = Object.entries(NEEDS_YOU_ACTION).flatMap(([kind, action]) => (action === null ? [] : [kind]))
    expect(kinds.filter((kind) => !ROWS[kind]?.length), 'kinds without a target').toEqual([])
  })

  const rows = Object.entries(ROWS).flatMap(([kind, all]) => all.map((row) => ({ ...row, kind })))
  it.each(rows)('$kind: $name', ({ kind, subject, decision, target }) => {
    expect((subject ?? decision)!.kinds).toContain(kind)
    expect(press({ subject, decision })).toEqual({ ...NOWHERE, ...target })
  })

  it('opens the dialog for an agent of a linked machine and never an issue of this one, also after a broken connection', () => {
    for (const kind of ['agentTurnEnded', 'connectionBroke']) {
      const [decision] = fleetDecisions([{ environmentId: 'env-1', label: 'laptop', conversations: [], agents: [{ id: AGENT, issueId: 'PAN-12', pendingInputKinds: [kind] }] }])
      expect(press({ decision })).toEqual({ ...NOWHERE, dialog: `decision:@env-1/${AGENT}` })
    }
  })

  it('opens a conversation of a linked machine', () => {
    const [decision] = fleetDecisions([{ environmentId: 'env-1', label: 'laptop', agents: [], conversations: [{ name: 'chat-1', pendingInputKinds: ['paneQuestion'] }] }])
    expect(press({ decision })).toEqual({ ...NOWHERE, path: '/conv/@env-1/chat-1' })
  })

  it('opens the dialog for a kind that this version does not know', () => {
    expect(press({ decision: { id: 'new-1', source: 'agent', label: 'New', kinds: ['somethingNew'], since: '', blocking: false } })).toEqual({ ...NOWHERE, dialog: 'decision:new-1' })
  })
})
