/**
 * PAN-5849 D1: the request classifier that decides who starts a conversation.
 */
import { describe, expect, it } from 'vitest';
import { conversationStartOrigin } from '../conversation-start-origin.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

const access = {} as Extract<DashboardCredential, { kind: 'machine' }>['access'];

const cases: Array<[string, DashboardCredential | null, { sender?: string; secFetchSite?: string }, unknown]> = [
  [
    'conversation agent token',
    { kind: 'token', tokenId: 't1', scopes: [], agentId: '20261202-ab12', agentKind: 'conversation' },
    {},
    { startedBy: 'agent', callerName: '20261202-ab12' },
  ],
  [
    'pipeline agent token',
    { kind: 'token', tokenId: 't2', scopes: [], agentId: 'agent-pan-1', agentKind: 'agent' },
    {},
    { startedBy: 'agent', callerName: 'agent-pan-1' },
  ],
  ['plain token', { kind: 'token', tokenId: 't3', scopes: [] }, { sender: 'conv-flywheel' }, { startedBy: 'operator' }],
  ['root session', { kind: 'root-session' }, {}, { startedBy: 'operator' }],
  ['device', { kind: 'device', deviceId: 'd1', scopes: [] }, {}, { startedBy: 'operator' }],
  ['phone', { kind: 'phone', tokenId: 'p1', clientId: 'c', phoneKey: 'k', scopes: [] }, {}, { startedBy: 'operator' }],
  ['connector', { kind: 'connector', tokenId: 'n1', clientId: 'c', connectorKey: 'k', scopes: [] }, {}, { startedBy: 'operator' }],
  [
    'operator machine',
    { kind: 'machine', tokenId: 'm1', environmentId: 'e1', scopes: [], actor: 'operator', access },
    {},
    { startedBy: 'operator' },
  ],
  [
    'agent machine',
    { kind: 'machine', tokenId: 'm2', environmentId: 'e1', scopes: [], actor: { agentId: 'x' }, access },
    { sender: 'conv-flywheel' },
    { startedBy: 'agent' },
  ],
  ['local pane sender', null, { sender: 'conv-flywheel' }, { startedBy: 'agent', callerName: 'conv-flywheel' }],
  ['internal token + operator shell', { kind: 'internal-token' }, { sender: 'conv-operator-77' }, { startedBy: 'operator' }],
  ['malformed sender', null, { sender: 'bad id!' }, { startedBy: 'unknown' }],
  ['credential-less browser', null, { secFetchSite: 'same-origin' }, { startedBy: 'operator' }],
  ['credential-less script', null, {}, { startedBy: 'unknown' }],
];

describe('conversationStartOrigin (PAN-5849 D1)', () => {
  it.each(cases)('%s', (_label, credential, headers, expected) => {
    expect(conversationStartOrigin(credential, headers)).toEqual(expected);
  });
});
