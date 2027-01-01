/**
 * PAN-4835 WI-6: the phone surface inventory as a scope test. Table A is the
 * fixture every phone screen must reach after this issue; table B is a
 * representative admin-only sample the phone must never reach. Table C is
 * the linked-machine reach the phone now has through its paired machine
 * (PAN-4887).
 *
 * PAN-4837 WI-23: the phone app's logged run (`apps/mobile/request-log.json`,
 * recorded on the Android emulator against a real machine) must stay inside
 * the phone token's scopes, request by request.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PHONE_TOKEN_SCOPES, scopeSatisfies } from '../../../lib/access-tokens.js';
import { REMOTE_GATE_ALLOWLIST } from '../remote-request-gate.js';
import { allowedRpcTags, requiredScopeFor, WS_LINKED_RPC_PHONE_SCOPE, WS_RPC_UPGRADE_SCOPES } from '../route-scopes.js';

const PHONE_SURFACE_HTTP: ReadonlyArray<[string, string]> = [
  ['GET', '/api/activity'],
  ['GET', '/api/issues/PAN-1'],
  ['GET', '/api/conversations/pending-input'],
  ['POST', '/api/conversations/c1/codex-approval'],
  ['POST', '/api/agents/a1/answer-question'],
  ['POST', '/api/conversations/c1/pi-ask-answer'],
  ['POST', '/api/conversations/c1/message'],
  ['GET', '/api/conversations'],
  ['GET', '/api/conversations/c1'],
  ['GET', '/api/conversations/c1/messages'],
  ['GET', '/api/conversations/c1/questions'],
  ['GET', '/api/agents/a1/conversation/questions'],
  ['GET', '/api/conversations/c1/tool-body/t1'],
  ['GET', '/api/conversations/c1/tool-body/t1/pictures/0'],
  ['GET', '/api/conversations/c1/diffs'],
  ['GET', '/api/conversations/c1/diffs/turn-1'],
  ['GET', '/api/conversations/c1/about'],
  ['GET', '/api/conversations/c1/bookmarks'],
  ['GET', '/api/conversations/c1/scheduled-messages'],
  ['GET', '/api/conversations/c1/kickoff'],
  ['GET', '/api/conversations/c1/archived-children'],
  ['POST', '/api/conversations/c1/read-state'],
  ['POST', '/api/conversations/c1/kickoff'],
  ['GET', '/api/conversations/c1/attachments/a.png'],
  ['POST', '/api/conversations/c1/upload-image'],
  ['POST', '/api/conversations/c1/delete-image'],
  ['POST', '/api/conversations/c1/compact'],
  ['POST', '/api/conversations/c1/thinking-level'],
  ['POST', '/api/conversations/c1/resume'],
  ['POST', '/api/conversations/c1/abort'],
  ['POST', '/api/conversations/c1/stop'],
  ['POST', '/api/conversations/c1/plan-action'],
  ['POST', '/api/conversations/c1/pane-choice'],
  ['GET', '/api/to-approve'], // PAN-7881
  ['GET', '/api/to-approve/m-1/files/1'], // PAN-7891
  ['POST', '/api/to-approve/m-1/approve'],
  ['POST', '/api/to-approve/m-1/decline'],
  ['POST', '/api/to-approve/m-1/automatic'], // PAN-8246
  ['POST', '/api/to-approve/m-1/hold'],
  ['POST', '/api/to-approve/m-1/answer-first'],
  ['POST', '/api/to-approve/people'],
  ['POST', '/api/to-approve/notice-seen'],
  ['PUT', '/api/phones/self/push-key'],
  ['PUT', '/api/phones/self/notification-preferences'],
  ['DELETE', '/api/phones/self'],
  ['GET', '/api/phones/self/appearance'], // PAN-7975
];

const PHONE_SURFACE_RPC = ['pan.getSnapshot', 'pan.replayEvents', 'pan.subscribeDomainEvents', 'pan.subscribeConversationMessages'];

const ADMIN_ONLY_HTTP: ReadonlyArray<[string, string]> = [
  ['GET', '/api/settings'],
  ['GET', '/api/color-themes'],
  ['POST', '/api/push/subscriptions'],
  ['GET', '/api/settings/available-models'],
  ['POST', '/api/conversations/c1/retitle'],
  // PAN-5853: archive left this sample; it takes operate, like stop (see below).
  ['POST', '/api/pairing/credentials'],
  ['GET', '/api/devices'],
  ['DELETE', '/api/devices/d1'],
];

const ADMIN_ONLY_RPC = ['pan.getAvailableEditors', 'pan.shellOpenInEditor', 'pan.readWorkspaceFile', 'pan.resolveFilePathExists', 'pan.terminalWrite', 'pan.deepWipe'];

/** Table C (PAN-4887): fleet Needs-You and the linked-conversation reach the phone now has through its paired machine. */
const PHONE_LINKED_HTTP: ReadonlyArray<[string, string]> = [
  ['GET', '/api/fleet/needs-you'],
  ['GET', '/api/conversations/@desk/c1/messages'],
  ['POST', '/api/conversations/@desk/c1/message'],
  ['GET', '/api/conversations/@desk/c1/tool-body/t1'],
  ['GET', '/api/conversations/@desk/c1/tool-body/t1/pictures/0'],
  ['POST', '/api/conversations/@desk/c1/abort'],
];

describe('phone surface inventory (PAN-4835 WI-6)', () => {
  it('every inventory-A HTTP request resolves to a scope PHONE_TOKEN_SCOPES satisfies', () => {
    for (const [method, path] of PHONE_SURFACE_HTTP) {
      expect(scopeSatisfies(PHONE_TOKEN_SCOPES, requiredScopeFor(method, path)), `${method} ${path}`).toBe(true);
    }
  });

  it.each(['/api/conversations/c1/questions', '/api/agents/a1/conversation/questions'])('%s needs read:conversations (PAN-7670)', (path) => {
    expect(requiredScopeFor('GET', path)).toBe('read:conversations');
    expect(scopeSatisfies(PHONE_TOKEN_SCOPES.filter((scope) => scope !== 'read:conversations'), requiredScopeFor('GET', path))).toBe(false);
  });

  it('allowedRpcTags(PHONE_TOKEN_SCOPES) contains every inventory-A RPC tag and none of the admin-only tags', () => {
    const allowed = allowedRpcTags([...PHONE_TOKEN_SCOPES]);
    for (const tag of PHONE_SURFACE_RPC) expect(allowed, tag).toContain(tag);
    for (const tag of ADMIN_ONLY_RPC) expect(allowed, tag).not.toContain(tag);
  });

  it('every inventory-B admin-only row still requires admin and is not satisfied by PHONE_TOKEN_SCOPES', () => {
    for (const [method, path] of ADMIN_ONLY_HTTP) {
      expect(requiredScopeFor(method, path), `${method} ${path}`).toBe('admin');
      expect(scopeSatisfies(PHONE_TOKEN_SCOPES, requiredScopeFor(method, path)), `${method} ${path}`).toBe(false);
    }
  });

  it('archive and unarchive take operate (PAN-5853), which PHONE_TOKEN_SCOPES satisfies', () => {
    for (const path of ['/api/conversations/c1/archive', '/api/conversations/c1/unarchive']) {
      expect(requiredScopeFor('POST', path), path).toBe('operate');
      expect(scopeSatisfies(PHONE_TOKEN_SCOPES, requiredScopeFor('POST', path)), path).toBe(true);
    }
  });

  it('PHONE_TOKEN_SCOPES never carries admin or forward, and holds at least one WS_RPC_UPGRADE_SCOPES scope', () => {
    expect(PHONE_TOKEN_SCOPES).not.toContain('admin');
    expect(PHONE_TOKEN_SCOPES).not.toContain('forward');
    expect(WS_RPC_UPGRADE_SCOPES.some((scope) => PHONE_TOKEN_SCOPES.includes(scope))).toBe(true);
  });

  it('ac1: every table-C request resolves to a non-admin scope PHONE_TOKEN_SCOPES satisfies', () => {
    for (const [method, path] of PHONE_LINKED_HTTP) {
      const scope = requiredScopeFor(method, path);
      expect(scope, `${method} ${path}`).not.toBe('admin');
      expect(scopeSatisfies(PHONE_TOKEN_SCOPES, scope), `${method} ${path}`).toBe(true);
    }
  });

  it('ac2: WS_LINKED_RPC_PHONE_SCOPE is read:conversations, is a WS_RPC_UPGRADE_SCOPES entry, and PHONE_TOKEN_SCOPES satisfies it', () => {
    expect(WS_LINKED_RPC_PHONE_SCOPE).toBe('read:conversations');
    expect(WS_RPC_UPGRADE_SCOPES).toContain(WS_LINKED_RPC_PHONE_SCOPE);
    expect(scopeSatisfies(PHONE_TOKEN_SCOPES, WS_LINKED_RPC_PHONE_SCOPE)).toBe(true);
  });
});

interface PhoneRequestLog {
  http: Array<{ method: string; path: string; status: number }>;
  rpc: string[];
}

/** Throws, naming the first entry, unless every logged request is one the phone token may make. */
function assertPhoneRequests(log: PhoneRequestLog): void {
  const allowed = allowedRpcTags([...PHONE_TOKEN_SCOPES]);
  for (const { method, path } of log.http) {
    if (REMOTE_GATE_ALLOWLIST.has(`${method} ${path}`)) continue;
    const required = requiredScopeFor(method, path);
    if (!scopeSatisfies(PHONE_TOKEN_SCOPES, required)) {
      throw new Error(`${method} ${path} needs ${required}, which the phone token does not have`);
    }
  }
  for (const tag of log.rpc) {
    if (!allowed.includes(tag)) throw new Error(`RPC ${tag} is not allowed for the phone token`);
  }
}

const PHONE_APP_REQUEST_LOG = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../apps/mobile/request-log.json', import.meta.url)), 'utf8'),
) as PhoneRequestLog;

describe('phone app logged requests (PAN-4837 WI-23)', () => {
  it('the log covers HTTP and RPC traffic', () => {
    expect(PHONE_APP_REQUEST_LOG.http.length).toBeGreaterThan(0);
    expect(PHONE_APP_REQUEST_LOG.rpc.length).toBeGreaterThan(0);
  });

  it('every logged request is credential-free or within PHONE_TOKEN_SCOPES', () => {
    expect(() => assertPhoneRequests(PHONE_APP_REQUEST_LOG)).not.toThrow();
  });

  it('names the entry when a logged request needs a scope the phone lacks', () => {
    expect(() => assertPhoneRequests({ http: [{ method: 'GET', path: '/api/settings', status: 403 }], rpc: [] })).toThrow(
      'GET /api/settings needs admin',
    );
    expect(() => assertPhoneRequests({ http: [], rpc: ['pan.getAvailableEditors'] })).toThrow('RPC pan.getAvailableEditors');
  });
});
