/**
 * PAN-6231: which credential may run which composer command. Every credential
 * kind is checked against every command path the scope table names, one
 * terminal-only path and one sub-command path.
 */
import { describe, expect, it, vi } from 'vitest';

import { AGENT_TOKEN_SCOPES } from '../../../lib/mcp/agent-token.js';
import { CONNECTOR_SCOPE_CHOICES, PHONE_TOKEN_SCOPES, type AccessTokenScope } from '../../../lib/access-tokens.js';
import { composerCommandAuthorizer, mayRunComposerCommand } from '../composer-command-authorization.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';

/** PAN-7886: the peers that the owner said are somebody else's. */
const foreign = vi.hoisted(() => new Set<string>());
vi.mock('../../../lib/overdeck/peer-owner-records.js', () => ({ getPeerOwner: (peer: string) => (foreign.has(peer) ? { owner: 'other' } : null) }));

const KEY = 'a'.repeat(64);
const CLIENT_ID = '11111111-1111-4111-8111-111111111111';

const PATHS = ['help', 'reload', 'start', 'plan', 'tell', 'show', 'status', 'handoff', 'fork', 'doctor', 'plan finalize'] as const;
type CommandPath = (typeof PATHS)[number];

const EVERY_PATH: readonly CommandPath[] = PATHS;
const NO_PATH: readonly CommandPath[] = [];
const OPERATE_PATHS: readonly CommandPath[] = ['help', 'start', 'plan', 'tell', 'handoff', 'fork'];
const READ_STATE_PATHS: readonly CommandPath[] = ['help', 'show', 'status'];

function device(scopes: AccessTokenScope[]): DashboardCredential {
  return { kind: 'device', deviceId: 'dev-1', scopes };
}
function token(scopes: AccessTokenScope[], extra: Partial<Extract<DashboardCredential, { kind: 'token' }>> = {}): DashboardCredential {
  return { kind: 'token', tokenId: 'tok-1', scopes, ...extra };
}
function machine(scopes: AccessTokenScope[], actor: 'operator' | { agentId: string }): DashboardCredential {
  return { kind: 'machine', tokenId: 'tok-2', environmentId: 'env-1', scopes, actor, access: 'operator' };
}
function phone(scopes: AccessTokenScope[]): DashboardCredential {
  return { kind: 'phone', tokenId: 'tok-3', clientId: CLIENT_ID, phoneKey: KEY, scopes };
}
function connector(scopes: AccessTokenScope[]): DashboardCredential {
  return { kind: 'connector', tokenId: 'tok-4', clientId: CLIENT_ID, connectorKey: KEY, scopes };
}

interface Case {
  name: string;
  credential: DashboardCredential | null;
  allowed: readonly CommandPath[];
  /** False when the credential runs no composer command at all. */
  sender: boolean;
}

const CASES: Case[] = [
  { name: 'no credential (a trusted local caller)', credential: null, allowed: EVERY_PATH, sender: true },
  { name: 'the internal token', credential: { kind: 'internal-token' }, allowed: EVERY_PATH, sender: true },
  { name: 'the root session', credential: { kind: 'root-session' }, allowed: EVERY_PATH, sender: true },
  { name: 'a paired device (admin)', credential: device(['admin']), allowed: EVERY_PATH, sender: true },
  { name: 'a device with operate', credential: device(['operate']), allowed: OPERATE_PATHS, sender: true },
  { name: 'a device with tell', credential: device(['tell']), allowed: ['help', 'tell'], sender: true },
  { name: 'a device with read:state', credential: device(['read:state']), allowed: READ_STATE_PATHS, sender: true },
  { name: 'a device with read:conversations', credential: device(['read:conversations']), allowed: ['help'], sender: true },
  {
    name: 'a work agent token',
    credential: token([...AGENT_TOKEN_SCOPES.work], { agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' }),
    allowed: NO_PATH,
    sender: false,
  },
  {
    name: 'a review agent token',
    credential: token([...AGENT_TOKEN_SCOPES.review], { agentId: 'agent-pan-1-review', agentKind: 'agent', role: 'review' }),
    allowed: NO_PATH,
    sender: false,
  },
  {
    name: 'a conversation agent token',
    credential: token([...AGENT_TOKEN_SCOPES.conversation], { agentId: 'conv-1', agentKind: 'conversation', role: 'conversation' }),
    allowed: NO_PATH,
    sender: false,
  },
  { name: 'an OAuth token with tell and operate', credential: token(['read:state', 'tell', 'operate'], { oauthClientId: 'client-1' }), allowed: NO_PATH, sender: false },
  { name: 'a plain token with tell and operate', credential: token(['read:state', 'tell', 'operate']), allowed: NO_PATH, sender: false },
  { name: 'a plain token with tell', credential: token(['tell']), allowed: NO_PATH, sender: false },
  { name: 'an admin token', credential: token(['admin']), allowed: EVERY_PATH, sender: true },
  { name: 'a connector', credential: connector([...CONNECTOR_SCOPE_CHOICES]), allowed: NO_PATH, sender: false },
  { name: 'a linked machine acting for an agent', credential: machine(['read:state', 'tell', 'operate'], { agentId: 'agent-pan-1' }), allowed: NO_PATH, sender: false },
  {
    name: 'a linked machine acting for its operator',
    credential: machine(['read:state', 'tell', 'operate'], 'operator'),
    allowed: [...OPERATE_PATHS, 'show', 'status'],
    sender: true,
  },
  { name: 'a linked machine operator with read:state only', credential: machine(['read:state'], 'operator'), allowed: READ_STATE_PATHS, sender: true },
  { name: 'a phone', credential: phone([...PHONE_TOKEN_SCOPES]), allowed: [...OPERATE_PATHS, 'show', 'status'], sender: true },
  { name: 'a phone with read:state only', credential: phone(['read:state']), allowed: READ_STATE_PATHS, sender: true },
];

describe('mayRunComposerCommand (PAN-6231)', () => {
  describe.each(CASES)('$name', ({ credential, allowed, sender }) => {
    it.each(PATHS)('%s', (path) => {
      expect(mayRunComposerCommand(credential, path.split(' '))).toBe(allowed.includes(path));
    });

    it('gets an authorizer only when it may run composer commands, and the authorizer gives the same answers', () => {
      const authorize = composerCommandAuthorizer(credential);
      expect(authorize !== undefined).toBe(sender);
      for (const path of PATHS) {
        expect(authorize?.(path.split(' ')) ?? false).toBe(allowed.includes(path));
      }
    });
  });

  it('asks for admin on a path that is not in the scope table', () => {
    expect(mayRunComposerCommand(device(['operate', 'tell', 'read:state']), ['constructor'])).toBe(false);
    expect(mayRunComposerCommand(device(['admin']), ['constructor'])).toBe(true);
  });
});

describe('a machine or app of somebody else (PAN-7886)', () => {
  it.each([
    ['an admin token', token(['admin']), 'token:tok-1'],
    ['the operator of a linked machine', machine(['operate', 'tell'], 'operator'), 'machine:env-1'],
  ])('%s runs no command', (_name, credential, peer) => {
    expect(mayRunComposerCommand(credential, ['help'])).toBe(true);
    foreign.add(peer);
    try {
      for (const path of PATHS) expect(mayRunComposerCommand(credential, path.split(' ')), path).toBe(false);
      expect(composerCommandAuthorizer(credential)).toBeUndefined();
    } finally {
      foreign.clear();
    }
  });
});
