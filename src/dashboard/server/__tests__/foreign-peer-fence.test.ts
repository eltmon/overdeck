/**
 * PAN-7886: what a linked machine or a connected app of somebody else may do here. Every row of `ROUTE_SCOPES` that is
 * not a read `GET` is listed below as open, held or refused; a new row fails this test until somebody lists it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { forgetPeerOwner, sayPeerOwner } from '../../../lib/overdeck/peer-owner-records.js';
import { foreignPeerDecision } from '../foreign-peer-fence.js';
import { gatePathnameCased, requiredScopeFor, ROUTE_SCOPES } from '../route-scopes.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

const machine: DashboardCredential = { kind: 'machine', tokenId: 't', environmentId: 'env-desk', scopes: ['admin'], actor: 'operator', access: 'operator' };
const app: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['admin'] };
const PEERS = ['machine:env-desk', 'token:t'];

const listed = (text: string): string[] => text.split(',').map((row) => row.trim()).filter((row) => row !== '');

const OPEN = listed(`
  DELETE /api/machines/self, DELETE /api/connectors/self, POST /api/bot-tasks/:id/claim, POST /api/bot-tasks/:id/report`);
const OPEN_TO_A_MACHINE = listed(`
  POST /api/machines/work/bot-handoffs, POST /api/machines/work/bot-handoffs/check, POST /api/machines/work/bot-handoffs/:id/cancel,
  POST /api/machines/work/bot-handoffs/:id/delete, POST /api/machines/work/bot-turns/stop, POST /api/machines/work/bot-turns/delete,
  POST /api/managed-bots/invites/accept, POST /api/managed-bots/:id/shared, POST /api/managed-bots/rooms/:id/posts,
  POST /api/managed-bots/rooms/:id/files, POST /api/managed-bots/rooms/:id/stop, POST /api/managed-bots/rooms/:id/delete`);
/** What the request waits as, when a machine sends it and when an app does. */
const HELD: Record<string, [machine: string, app: string]> = {
  'POST /api/conversations/:name/message': ['message', 'message'],
  'POST /api/agents/:id/message': ['message', 'message'],
  'POST /api/agents/:id/tell': ['message', 'message'],
  'POST /api/agents/:id/answer-question': ['answer', 'answer'],
  'POST /api/machines/work/conversations': ['conversation', 'refuse'],
  'POST /api/fleet/conversations': ['refuse', 'conversation'],
  'POST /api/conversations': ['refuse', 'conversation'],
  'POST /api/machines/work/workers': ['worker', 'refuse'],
  'POST /api/fleet/workers': ['refuse', 'worker'],
  'POST /api/workers': ['refuse', 'worker'],
  'POST /api/machines/work/issues/:id/start': ['issue-start', 'refuse'],
  'POST /api/fleet/issues/:id/start': ['refuse', 'issue-start'],
  'POST /api/machines/work/lanes': ['lane', 'refuse'],
  'POST /api/lanes': ['refuse', 'lane'],
};
const REFUSED = listed(`
  GET /api/issues/resource-allocated, POST /api/issues/:id/members, POST /api/issue-homes, POST /api/epics/:key/items,
  POST /api/epics/:key/items/:id/deployed, DELETE /api/epics/:key/items/:id, POST /api/epics/:key/answers,
  POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay, POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up,
  POST /api/projects/:projectKey/delivery-metrics/review-activity, POST /api/projects/:projectKey/issue-tracker, POST /api/projects/:projectKey/issues,
  GET /api/projects/:projectKey/feedback, GET /api/projects/:projectKey/feedback/sources/:sourceId/preview,
  POST /api/projects/:projectKey/feedback/import, POST /api/projects/:projectKey/feedback/manual,
  POST /api/projects/:projectKey/feedback/sources/:sourceId/purge, POST /api/projects/:projectKey/feedback/proposals/:proposalId/split,
  POST /api/projects/:projectKey/feedback/proposals/:proposalId/dismiss, POST /api/projects/:projectKey/feedback/proposals/:proposalId/approve,
  POST /api/agent-directory/log/:id/cancel, POST /api/playbooks/preview, POST /api/playbooks/runs, POST /api/playbooks/runs/:id/retry,
  POST /api/playbooks/runs/:id/cancel, POST /api/plan-homes/:project/repair, POST /api/registered-projects/refresh,
  POST /api/registered-projects/personal/star, POST /api/registered-projects/personal/open, POST /api/registered-projects/personal/change,
  POST /api/registered-projects/personal/filters, POST /api/github/organizations/star, POST /api/registered-projects/news/seen,
  POST /api/conversations/:name/message/cancel, POST /api/conversations/:name/rewind, POST /api/conversations/:name/send-now,
  POST /api/agents/:id/send-now, POST /api/conversations/:name/read-state, POST /api/conversations/:name/kickoff, PATCH /api/conversations/:name/issue,
  POST /api/conversations/:name/scheduled-messages, PATCH /api/conversations/:name/scheduled-messages/:id,
  DELETE /api/conversations/:name/scheduled-messages/:id, POST /api/conversations/:name/schedules, PATCH /api/conversations/:name/schedules/:id,
  DELETE /api/conversations/:name/schedules/:id, POST /api/conversations/:id/permission, POST /api/conversations/:id/pane-choice,
  POST /api/conversations/:id/pi-ask-answer, POST /api/conversations/:id/codex-approval, POST /api/conversations/:name/plan-action,
  POST /api/agents/:id/plan-action, POST /api/agents/:id/permissions/:requestId/respond, POST /api/conversations/:name/stop,
  POST /api/conversations/:name/abort, POST /api/conversations/:name/archive, POST /api/conversations/:name/unarchive, POST /api/lanes/:name/stop,
  POST /api/machines/work/bot-turns, POST /api/fleet/placement, POST /api/fleet/workers/:id/stop, POST /api/machines/work/projects,
  POST /api/machines/work/lanes/:name/reap, POST /api/workers/:id/stop, POST /api/self/workers, POST /api/self/workers/:id/stop, POST /api/self/lanes,
  POST /api/self/skills, POST /api/self/lanes/wait, POST /api/self/lanes/report, POST /api/self/tasks/claim, POST /api/self/tasks/done,
  POST /api/self/tasks/block, POST /api/self/done, POST /api/self/handoff, POST /api/self/worker-report, POST /api/agents/:id/heartbeat,
  POST /api/agents/:id/work-complete, POST /api/agents/:id/stuck, POST /api/agents/:id/plan-checklist, POST /api/agents/:id/classify-completion,
  POST /api/hooks/turn-complete, POST /api/hooks/user-prompt-submit, POST /api/hooks/permission-event, POST /api/memory/inject,
  POST /api/memory/session/start, POST /api/memory/turn, POST /api/internal/agents/:id/permissions/request, POST /api/conversations/:name/control-ack,
  POST /api/specialists/:name/auto-complete, POST /api/issues/:id/complete-planning, POST /api/self/cli, POST /api/self/secret-requests,
  POST /api/self/machine-link-requests, POST /api/self/memory/facts, POST /api/self/memory/search, POST /api/questions, POST /api/questions/:id/resolve,
  POST /api/questions/:id/answer, POST /api/questions/:id/dismiss, GET /api/to-approve, GET /api/to-approve/:id/files/:n,
  POST /api/to-approve/notice-seen, POST /api/to-approve/:id/approve, POST /api/to-approve/:id/decline, POST /api/to-approve/:id/automatic,
  POST /api/to-approve/:id/hold, POST /api/to-approve/:id/answer-first, POST /api/to-approve/people, POST /api/bot-tasks, POST /api/managed-bots/layout,
  POST /api/managed-bots/:id/requests, POST /api/managed-bots/jobs/:id/stop, GET /api/managed-bots/authority, POST /api/managed-bots/grants/:id/revoke,
  POST /api/managed-bots/effects, POST /api/managed-bots/effects/:id/decide, POST /api/managed-bots/:id/chats, POST /api/managed-bots/chats/:id/messages,
  POST /api/managed-bots/chats/:id/files, POST /api/managed-bots/chats/:id/invite, POST /api/managed-bots/chats/:id/remove,
  POST /api/managed-bots/chats/:id/state, POST /api/managed-bots/handoffs, POST /api/managed-bots/handoffs/:id/cancel,
  GET /api/managed-bots/rooms/candidates, POST /api/managed-bots/:id/memory, POST /api/managed-bots/memory/:id/change,
  POST /api/managed-bots/suggestions, POST /api/managed-bots/suggestions/:id/decide, POST /api/managed-bots/tools/:id/revoke,
  POST /api/managed-bots/:id/items, POST /api/managed-bots/items/:id/change, POST /api/managed-bots/items/:id/state, POST /api/managed-bots/:id/work,
  POST /api/managed-bots/work/:id/stop, POST /api/managed-bots/:id/specialist, POST /api/managed-bots/:id/rules/preview,
  POST /api/managed-bots/:id/rules, POST /api/managed-bots/rules/:id/change, POST /api/agent-requests/:id/sign-in,
  POST /api/agent-requests/:id/sign-in/open, POST /api/conversations/:name/pull-requests, DELETE /api/conversations/:name/pull-requests,
  POST /api/conversations/:name/pull-requests/sync, POST /api/self/pull-request-watches, DELETE /api/self/pull-request-watches/:id,
  POST /api/self/pull-requests, POST /api/self/chat-answer-files, POST /api/self/chat-messages, POST /api/self/mcp-tools,
  POST /api/conversations/:name/release, GET /api/conversations/:name/release/transfer/:transferId, POST /api/conversations/:name/release/undo,
  POST /api/conversations/:name/release/complete, POST /api/conversations/:name/skills, POST /api/conversations/:name/upload-image,
  POST /api/conversations/:name/delete-image, POST /api/conversation-drafts/:draftId/upload-image, POST /api/conversation-drafts/:draftId/delete-image,
  POST /api/conversations/:name/switch-model, POST /api/conversations/:name/compact, POST /api/conversations/:name/thinking-level,
  POST /api/conversations/:name/resume, POST /api/backend-restart-recovery/resume-all, POST /api/backend-restart-recovery/dismiss,
  POST /api/backend-restart-recovery/later, POST /api/backend-restart-recovery/stop, POST /api/network/resume-held, POST /api/notifications/pause,
  PUT /api/home-view, POST /api/start-account, GET /api/conversations/:name/sign-in, POST /api/conversations/:name/sign-in,
  POST /api/conversations/:name/files/open, POST /api/conversations/:name/result/tab, POST /api/conversations/:name/result/open,
  POST /api/plan-usage/refresh, POST /api/usage-limit-hold/resume-all, POST /api/usage-limit-hold/stop,
  POST /api/usage-limit-hold/:id/auto-continue, POST /api/usage-limit-hold/:id/resume, POST /api/conversations/:name/compact-and-send,
  POST /api/conversations/:name/restart, GET /api/budgets/holds, POST /api/budgets/holds/:id/resume, POST /api/shutdown, POST /api/shutdown/cancel,
  POST /api/shutdown/force-stop, POST /api/shutdown/force-all, GET /api/trial, POST /api/trial/start, POST /api/trial/end,
  POST /api/trial/keep, POST /api/trial/delete, POST /api/resources/actions/preview, POST /api/resources/actions/execute,
  POST /api/versions/self/update, DELETE /api/versions/self/update, PUT /api/phones/self/push-key, PUT /api/phones/self/notification-preferences,
  DELETE /api/phones/self, GET /api/explorer/download, POST /api/explorer/upload, GET /api/explorer/outside, POST /api/explorer/outside/open,
  GET /api/explorer/outside/folders, POST /api/explorer/outside/folders, DELETE /api/explorer/outside/folders, POST /api/ui/open,
  GET /api/explorer/edit-workspaces/:workspaceId, GET /api/explorer/edit-workspaces/:workspaceId/changes,
  POST /api/explorer/edit-workspaces/:workspaceId/pr, POST /api/explorer/edit-workspaces/:workspaceId/merge,
  POST /api/explorer/edit-workspaces/:workspaceId/discard, POST /api/orders, PATCH /api/orders/:id, POST /api/orders/:id/start,
  POST /api/orders/:id/items, POST /api/orders/from-epic, PATCH /api/orders/:id/items/:issue, DELETE /api/orders/:id/items/:issue,
  POST /api/skills/packs/preview, POST /api/skills/packs, PUT /api/skills/overrides, POST /api/browser/engine/install, GET /api/browser/tabs,
  POST /api/browser/tabs, GET /api/browser/tabs/:tabId, DELETE /api/browser/tabs/:tabId, POST /api/browser/tabs/:tabId/navigate,
  POST /api/browser/tabs/:tabId/reload, POST /api/browser/tabs/:tabId/history, POST /api/browser/tabs/:tabId/load, POST /api/browser/tabs/:tabId/render,
  GET /api/browser/profiles, POST /api/browser/profiles, PATCH /api/browser/profiles/:profileId, DELETE /api/browser/profiles/:profileId,
  POST /api/browser/profiles/:profileId/clear-cookies, PUT /api/browser/profile-bindings, GET /api/browser/settings, PUT /api/browser/settings,
  GET /api/browser/cookie-import/sources, POST /api/browser/cookie-import/check, POST /api/browser/cookie-import/open-full-disk-access,
  POST /api/browser/cookie-import/:checkId/run, GET /api/browser/cookie-import/:checkId, GET /api/browser/extensions,
  PUT /api/browser/extensions/settings, POST /api/browser/extensions/preview, POST /api/browser/extensions/check-updates, POST /api/browser/extensions,
  DELETE /api/browser/extensions/:extensionId, POST /api/browser/extensions/:extensionId/reload,
  PUT /api/browser/extensions/:extensionId/profiles/:profileId, POST /api/browser/extensions/:extensionId/update,
  POST /api/browser/extensions/:extensionId/options, GET /api/browser/extensions/:extensionId/icon, GET /api/browser/passwords/status,
  GET /api/browser/passwords/:profileId/entries, POST /api/browser/passwords/:profileId/entries, PUT /api/browser/passwords/:profileId/entries/:entryId,
  DELETE /api/browser/passwords/:profileId/entries/:entryId, DELETE /api/browser/passwords/:profileId/entries,
  DELETE /api/browser/passwords/:profileId/never, POST /api/browser/passwords/reauth, POST /api/browser/passwords/:profileId/entries/:entryId/reveal,
  GET /api/browser/passwords/import/sources, POST /api/browser/passwords/:profileId/import/browser, POST /api/browser/passwords/:profileId/import/csv,
  GET /api/agent-isolation/settings, PUT /api/agent-isolation/settings, POST /api/browser/tabs/:tabId/reopen, GET /api/browser/sites,
  PUT /api/browser/sites/permissions, PUT /api/browser/sites/display, DELETE /api/browser/sites/certificates/:id,
  POST /api/browser/tabs/:tabId/permission, POST /api/browser/tabs/:tabId/certificate/trust, POST /api/browser/tabs/:tabId/file-chooser/:chooserId,
  POST /api/browser/dev-servers/stop, POST /api/machines/dev-servers/stop, POST /api/browser/tabs/:tabId/devtools, POST /api/browser/agent/open,
  POST /api/browser/agent/close, POST /api/browser/agent/release, POST /api/browser/agent/navigate, POST /api/browser/agent/snapshot,
  POST /api/browser/agent/screenshot, POST /api/browser/agent/act, POST /api/browser/agent/query, POST /api/browser/agent/evaluate,
  POST /api/browser/agent/wait, POST /api/browser/agent/extensions/:extensionId/reload, POST /api/browser/agent/sign-in, POST /api/browser/agent/dialog,
  POST /api/browser/agent/resize, POST /api/browser/agent/appearance, POST /api/browser/agent/console, POST /api/browser/agent/network,
  POST /api/browser/agent/capture, POST /api/browser/agent/intercept, POST /api/browser/agent/emulate, POST /api/browser/agent/cookies,
  POST /api/browser/agent/storage, POST /api/browser/agent/clipboard, POST /api/browser/agent/pdf, POST /api/browser/agent/download,
  POST /api/browser/agent/recording, GET /api/browser/agent-access, PUT /api/browser/agent-access, GET /api/browser/history, POST /api/browser/history,
  DELETE /api/browser/history, DELETE /api/browser/history/:entryId, GET /api/browser/open-tabs, POST /api/browser/open-tabs/close-finished,
  GET /api/browser/closed-tabs, DELETE /api/browser/closed-tabs/:closedTabId, GET /api/browser/tabs/:tabId/downloads/:downloadId,
  POST /api/browser/tabs/:tabId/downloads/:downloadId/cancel, POST /api/browser/tabs/:tabId/downloads/:downloadId/reveal,
  POST /api/browser/tabs/:tabId/screenshot, POST /api/browser/tabs/:tabId/recording, GET /api/browser/captures, GET /api/browser/captures/:name,
  DELETE /api/browser/captures/:name, POST /api/browser/captures/:name/reveal, POST /api/browser/captures/prune,
  POST /api/browser/tabs/:tabId/share-artifact, POST /api/browser/tabs/:tabId/drop/:dropId, POST /api/browser/tabs/:tabId/design/capture,
  GET /api/browser/tabs/:tabId/notes, POST /api/browser/tabs/:tabId/notes, DELETE /api/browser/tabs/:tabId/notes,
  DELETE /api/browser/tabs/:tabId/notes/:noteId, GET /api/browser/tabs/:tabId/notes/:noteId/screenshot, POST /api/browser/tabs/:tabId/note-images,
  POST /api/browser/tabs/:tabId/notes/prepare`);

const before = process.env.OVERDECK_HOME;
let home: string;
beforeAll(() => {
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7886-fence-'));
  process.env.OVERDECK_HOME = home;
});
afterAll(() => {
  closeOverdeckDatabase();
  if (before === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = before;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => { for (const peer of PEERS) sayPeerOwner(peer, 'other', 1); });

/** As the gate calls it. */
function decide(credential: DashboardCredential, method: string, url: string) {
  const path = gatePathnameCased(url)!;
  return foreignPeerDecision(credential, method, path, requiredScopeFor(method, path.toLowerCase()));
}
/** `open`, `refuse` or the act that waits. */
function outcome(credential: DashboardCredential, row: string, spell = (path: string) => path): string {
  const [method, path] = row.split(' ') as [string, string];
  const decision = decide(credential, method, spell(path.replace(/:\w+/g, 'Name-1')));
  return decision === null ? 'open' : decision === 'refuse' ? 'refuse' : decision.act;
}

const expected = new Map<string, [machine: string, app: string]>([
  ...OPEN.map((row) => [row, ['open', 'open']] as const),
  ...OPEN_TO_A_MACHINE.map((row) => [row, ['open', 'refuse']] as const),
  ...Object.entries(HELD),
  ...REFUSED.map((row) => [row, ['refuse', 'refuse']] as const),
] as [string, [string, string]][]);

describe('foreignPeerDecision', () => {
  it('ac4: knows every route that is not a read', () => {
    const rows = ROUTE_SCOPES.filter(({ method, scope }) => method !== 'GET' || !scope.startsWith('read:')).map(({ method, path }) => `${method} ${path}`);
    expect(rows.filter((row) => !expected.has(row)), 'list these rows here as open, held or refused').toEqual([]);
    expect([...expected.keys()].filter((row) => !rows.includes(row)), 'these rows are gone').toEqual([]);
  });

  it.each([
    ['as it is', (path: string) => path],
    ['in upper case', (path: string) => path.toUpperCase()],
    ['with a slash at the end', (path: string) => `${path}/`],
    ['with double slashes and escapes', (path: string) => path.replace('/api/', '//%61pi//')],
  ])('ac3: decides each of them the same, spelled %s', (_how, spell) => {
    for (const [row, [fromMachine, fromApp]] of expected) {
      expect(outcome(machine, row, spell), `machine: ${row}`).toBe(fromMachine);
      expect(outcome(app, row, spell), `app: ${row}`).toBe(fromApp);
    }
  });

  it('lets it read, but not in "To approve" or in a sign-in', () => {
    for (const { method, path, scope } of ROUTE_SCOPES.filter((row) => row.method === 'GET' && row.scope.startsWith('read:'))) {
      expect(outcome(app, `${method} ${path}`), `${scope} ${path}`).toBe('open');
    }
    for (const path of ['/api/to-approve', '/api/to-approve/x/files/1', '/api/to-approve/anything/new', '/api/conversations/x/sign-in', '/api/settings', '/api/peer-owners']) {
      expect(outcome(app, `GET ${path}`), path).toBe('refuse');
    }
    // Also when such a route gets a read scope one day.
    expect(foreignPeerDecision(app, 'GET', '/api/to-approve/people', 'read:state')).toBe('refuse');
  });

  it('refuses a route that nobody listed', () => {
    for (const row of ['POST /api/new', 'PUT /api/conversations/x/message', 'DELETE /api/agents/x', 'PATCH /api/lanes', 'POST /api/conversations/x/message/now']) {
      expect(outcome(machine, row), row).toBe('refuse');
    }
  });

  it('hands over the name as it was sent, and no conversation of a third machine', () => {
    expect(decide(machine, 'POST', '/API/Conversations/My%20Conv/Message')).toEqual({ act: 'message', peer: 'machine:env-desk', credential: machine, path: '/api/conversations/:name/message', target: 'My Conv' });
    expect(decide(app, 'POST', '/api/fleet/conversations')).toMatchObject({ act: 'conversation', peer: 'token:t', target: null });
    for (const name of ['@desk', '%40desk', '@desk%2Fconv', '@desk/conv']) expect(decide(machine, 'POST', `/api/conversations/${name}/message`), name).toBe('refuse');
  });

  it('ac1: decides nothing for one that is mine, one that is not known, and the owner', () => {
    for (const row of expected.keys()) expect(outcome({ kind: 'root-session' }, row), row).toBe('open');
    for (const peer of PEERS) sayPeerOwner(peer, 'mine', 2);
    for (const row of expected.keys()) expect([outcome(machine, row), outcome(app, row)], row).toEqual(['open', 'open']);
    for (const peer of PEERS) forgetPeerOwner(peer);
    for (const row of expected.keys()) expect([outcome(machine, row), outcome(app, row)], row).toEqual(['open', 'open']);
  });
});
