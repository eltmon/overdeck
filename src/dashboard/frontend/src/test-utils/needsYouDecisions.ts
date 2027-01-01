/**
 * PAN-8220: one real decision for each kind that a feed makes, built by the shared builders, so that a
 * test sees the ids, labels and payloads that the page sees. Kinds of a waiting agent are not here.
 */
import {
  agentQuestionDecisions, agentRequestDecisions, backendRestartDecisions, budgetHoldDecisions, chatPlaceDecisions, connectorNoticeDecisions,
  connectorRequestDecisions, diskAlertDecisions, githubAppDecisions, harnessUpdateDecisions, mcpSignInDecisions, type NeedsYouDecision,
  operatorPushDecisions, planHomeDriftDecisions, planUsageAlertTitle, unreachableMachineDecisions, usageLimitHoldDecisions,
} from '@overdeck/contracts';

const AT = '2026-12-30T10:00:00.000Z';
const LATER = '2026-12-31T10:00:00.000Z';

const disk = (level: 'warning' | 'critical') => diskAlertDecisions({
  level, path: '/home/u/.overdeck', availableBytes: 1e9, totalBytes: 1e12, warningBytes: 2e10, criticalBytes: 5e9, since: AT, checkedAt: AT, measuring: false, holders: null,
});
const asked = { agentId: 'chat-1', agentKind: 'conversation' as const, label: 'chat-1', createdAt: AT, expiresAt: LATER };
const usage = {
  provider: 'claude', providerName: 'Claude',
  window: { id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 84, resetsAt: null, windowMinutes: 10080, modelScope: null, limitReached: false },
};

/** By kind; `usageLimitHold` is the hold of all sessions, whose kind is `usageLimit`. */
export const FEED_DECISIONS = {
  diskLow: disk('warning'),
  diskCritical: disk('critical'),
  machineUnreachable: unreachableMachineDecisions([{ environmentId: 'env-1', label: 'laptop', since: AT, reason: 'timed out' }]),
  harnessUpdateFailed: harnessUpdateDecisions({
    failures: [{ binary: 'claude', label: 'Claude Code', error: 'E404', cause: 'other', blocksModel: null, command: 'npm i', failedAt: AT }],
  } as unknown as Parameters<typeof harnessUpdateDecisions>[0]),
  planHomeDrift: planHomeDriftDecisions({
    homes: [{ project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'GitHub', commits: 2, since: AT, onlyOrder: true, why: null, details: null }],
  }),
  githubAppIncomplete: githubAppDecisions({
    missingSince: AT,
    check: {
      checkedAt: AT, slug: 'overdeck-octo', permissionsUrl: 'https://github.com/settings/apps/overdeck-octo/permissions', error: null, installations: [],
      missing: [{ kind: 'permission', name: 'issues', label: 'Issues', access: 'write', tier: 'required', reason: 'Overdeck reads your issues.', current: null }],
    },
  } as unknown as Parameters<typeof githubAppDecisions>[0]),
  mcpSignIn: mcpSignInDecisions([{
    id: 'approval-1', clientId: 'c', clientName: 'Cursor', redirectHost: 'cursor.com', requestedLevel: 'read', createdAt: AT, expiresAt: LATER,
    sharedAddress: false, ingress: null, clientIp: '127.0.0.1', fromThisMachine: true,
  }]),
  connectorRequest: connectorRequestDecisions([{ id: 'r1', name: 'desk-bot', platform: 'hermes', scopes: ['tell'], code: '123 456', createdAt: AT, expiresAt: LATER }]),
  connectorConnected: connectorNoticeDecisions([{ id: 'n1', connectorId: 'c1', name: 'desk-bot', scopes: ['tell'], pairedAt: AT }]),
  chatPlace: chatPlaceDecisions([{ provider: 'slack', workspaceId: 'T1', place: 'C1', label: '#team', offeredAt: AT }]),
  budgetHold: budgetHoldDecisions([{
    id: 'h1', issueId: 'PAN-12', projectKey: 'demo', scope: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted', detail: { metric: 'usd', settled: 8, inFlight: 2, limit: 10 }, createdAt: AT,
  }]),
  awaitingPush: operatorPushDecisions({ 'PAN-12': { operatorPush: { status: 'nothing-to-push', at: AT, fix: 'Push the branch.', repos: [] } } }, new Map()),
  secretRequest: agentRequestDecisions([{ ...asked, id: 'req-secret', kind: 'secret', name: 'KEY', prompt: 'For the test' }]),
  machineLink: agentRequestDecisions([{ ...asked, id: 'req-link', kind: 'machine-link', hint: 'my Mac' }]),
  signInRequest: agentRequestDecisions([{ ...asked, id: 'req-sign-in', kind: 'sign-in', name: 'GitHub', prompt: 'To read', url: 'https://github.com/login' }]),
  agentQuestion: agentQuestionDecisions([{
    id: 'q-1', askerKind: 'conversation', askerId: 'chat-1', askerLabel: 'chat-1', askerEnded: false, issueId: null, title: 'Which way?', context: 'Both work.', choices: [],
    recommended: null, careful: false, link: null, allowFreeAnswer: true, askedAt: AT, status: 'open', answer: null, lastError: null,
  }]),
  backendRestart: backendRestartDecisions({ lostAt: AT, cause: 'reboot', conversations: [{ name: 'a', title: null }], agents: [], run: null } as unknown as Parameters<typeof backendRestartDecisions>[0]),
  usageLimitHold: usageLimitHoldDecisions({
    entries: [{ id: 'chat-1', window: 'weekly', since: AT, resetsAt: LATER }], run: null, autoResumeEnabled: true,
  } as unknown as Parameters<typeof usageLimitHoldDecisions>[0]),
  planUsageAlert: [{ id: 'plan-usage-near:claude', source: 'agent', label: planUsageAlertTitle(usage), kinds: ['planUsageAlert'], since: AT, blocking: false, planUsageAlert: usage }],
} satisfies Record<string, NeedsYouDecision[]>;
