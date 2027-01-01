import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WebSocket as WsClient } from 'ws';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { setupTerminalWebSocket } from '../ws-terminal.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { _setAgentIsolationEnabledForTests } from '../../../lib/agent-isolation/config.js';
import { _resetTeamAuditForTests, readTeamAudit } from '../../../lib/teams/team-audit.js';
import { closeDeviceConnections } from '../device-connections.js';
import { _setMemberTerminalAccessDepsForTests } from '../ws-terminal-member.js';

// These tests are about who may open a terminal: one that is never found keeps an allowed socket open.
vi.mock('../services/terminal-service.js', async (original) => ({
  ...(await original<object>()),
  resolveHerdrTerminalId: () => new Promise(() => undefined),
}));

const TRUSTED_ORIGIN = 'http://localhost:3011';

/** Extract the `name=value` pair from a Set-Cookie header for use as a request cookie. */
function requestCookie(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0];
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected an AddressInfo');
      resolve(address.port);
    });
  });
}

/** Resolve with the HTTP status of a rejected upgrade, or 101 when it opens. */
function upgradeStatus(client: WsClient): Promise<number> {
  return new Promise<number>((resolve) => {
    client.once('open', () => resolve(101));
    client.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? -1));
    client.once('error', () => {
      // 'unexpected-response' also fires an 'error'; ignore it here.
    });
  });
}

describe('/ws/terminal upgrade gate', () => {
  let server: http.Server;

  beforeEach(() => {
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    server = http.createServer();
    setupTerminalWebSocket(server);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
  });

  it('rejects the upgrade with 401 when no credential is sent', async () => {
    const port = await listen(server);
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=x`, {
      headers: { origin: TRUSTED_ORIGIN },
    });

    const statusCode = await new Promise<number>((resolve, reject) => {
      client.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? -1));
      client.once('open', () => reject(new Error('expected the upgrade to be rejected')));
      client.once('error', () => {
        // 'unexpected-response' also fires an 'error'; ignore it here.
      });
    });

    expect(statusCode).toBe(401);
    client.terminate();
  });

  it('accepts the upgrade with a valid session cookie', async () => {
    const port = await listen(server);
    const cookie = requestCookie(dashboardSessionCookieHeader());
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=x`, {
      headers: { origin: TRUSTED_ORIGIN, cookie },
    });

    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('unexpected-response', (_req, res) =>
        reject(new Error(`expected the upgrade to be accepted, got ${res.statusCode}`)),
      );
      client.once('error', (err) => reject(err));
    });

    client.terminate();
  });
});

describe('/ws/terminal upgrade scopes (PAN-2351)', () => {
  let server: http.Server;
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-2351-ws-scope-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    _resetAccessTokensForTests();
    server = http.createServer();
    setupTerminalWebSocket(server);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function bearer(scopes: Parameters<typeof createAccessToken>[0]['scopes']) {
    const { token } = await createAccessToken({ name: scopes.join('+'), scopes, kind: 'token' });
    return { authorization: `Bearer ${token}` };
  }

  it('upgrades an operate-scoped Bearer token and rejects a read:events token with 403', async () => {
    const port = await listen(server);
    const operate = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=x`, { headers: await bearer(['operate']) });
    expect(await upgradeStatus(operate)).toBe(101);
    operate.terminate();

    const readOnly = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=x`, { headers: await bearer(['read:events']) });
    expect(await upgradeStatus(readOnly)).toBe(403);
    readOnly.terminate();
  });

  it('refuses an isolated agent token with 403 even with the operate scope (PAN-5754)', async () => {
    _setAgentIsolationEnabledForTests(true);
    try {
      const port = await listen(server);
      const { token } = await createAccessToken({ name: 'agent:work:agent-pan-1', scopes: ['operate'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
      const agent = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=conv-flywheel`, { headers: { authorization: `Bearer ${token}` } });
      expect(await upgradeStatus(agent)).toBe(403);
      agent.terminate();
    } finally {
      _setAgentIsolationEnabledForTests(null);
    }
  });
});

describe('/ws/terminal upgrades by a teammate (PAN-630 D-8)', () => {
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const EDITOR = '11111111-1111-4111-8111-111111111111';
  const VIEWER = '22222222-2222-4222-8222-222222222222';
  const ROLES: Record<string, 'editor' | 'viewer'> = { [EDITOR]: 'editor', [VIEWER]: 'viewer' };
  const AGENT_ISSUE: Record<string, string> = { 'agent-alp-1': 'ALP-1', 'agent-bet-1': 'BET-1' };
  const ISSUE_PROJECT: Record<string, string> = { 'ALP-1': 'alpha', 'BET-1': 'beta' };
  const originalHome = process.env.OVERDECK_HOME;
  let server: http.Server;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-630-ws-member-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    _resetAccessTokensForTests();
    _resetTeamAuditForTests();
    _setMemberTerminalAccessDepsForTests({
      effectiveRole: (orgId, userId, projectKey) => ({ fresh: true, linked: orgId === ORG_A && projectKey === 'alpha', role: projectKey === 'alpha' ? ROLES[userId] ?? null : null }),
      projectExists: (projectKey) => projectKey === 'alpha' || projectKey === 'beta',
      issueProject: (issueId) => ISSUE_PROJECT[issueId] ?? null,
      agentIssue: (agentId) => AGENT_ISSUE[agentId] ?? null,
    });
    server = http.createServer();
    setupTerminalWebSocket(server);
  });

  afterEach(async () => {
    _setMemberTerminalAccessDepsForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function member(userId: string) {
    const { token, record } = await createAccessToken({ name: 'Teammate', kind: 'member', scopes: [], memberUserId: userId, memberLogin: 'octo', orgId: ORG_A });
    return { headers: { authorization: `Bearer ${token}` }, tokenId: record.id };
  }

  // AC member-terminal.ac1
  it('upgrades an editor of alpha on an alpha work agent\'s session, after a pending and before an allowed audit line', async () => {
    const port = await listen(server);
    const editor = await member(EDITOR);
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=agent-alp-1`, { headers: editor.headers });
    expect(await upgradeStatus(client)).toBe(101);
    client.terminate();
    const lines = (await readTeamAudit({ limit: 10 })).reverse();
    expect(lines.map((line) => [line.action, line.outcome])).toEqual([['team.terminal', 'pending'], ['team.terminal', 'allowed']]);
    expect(lines[1]!.requestId).toBe(lines[0]!.requestId);
  });

  // AC member-terminal.ac2
  it('refuses a viewer, another project\'s agent and a reauth session with 403, one denied line each', async () => {
    const port = await listen(server);
    const viewer = await member(VIEWER);
    const editor = await member(EDITOR);
    for (const [headers, session] of [[viewer.headers, 'agent-alp-1'], [editor.headers, 'agent-bet-1'], [editor.headers, 'reauth-x']] as const) {
      const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=${session}`, { headers });
      expect(await upgradeStatus(client), session).toBe(403);
      client.terminate();
    }
    const lines = await readTeamAudit({ limit: 10 });
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.outcome === 'denied' && line.status === 403)).toBe(true);
  });

  // AC member-terminal.ac3
  it('closes an open member terminal socket with 4401 when its connections are closed', async () => {
    const port = await listen(server);
    const editor = await member(EDITOR);
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=agent-alp-1`, { headers: editor.headers });
    const closed = new Promise<number>((resolve) => client.once('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('unexpected-response', (_req, res) => reject(new Error(`expected an upgrade, got ${res.statusCode}`)));
    });
    expect(closeDeviceConnections(editor.tokenId)).toBe(1);
    expect(await closed).toBe(4401);
  });

  // AC member-terminal.ac3
  it('leaves a root-session upgrade as before', async () => {
    const port = await listen(server);
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal?session=agent-bet-1`, {
      headers: { origin: TRUSTED_ORIGIN, cookie: requestCookie(dashboardSessionCookieHeader()) },
    });
    expect(await upgradeStatus(client)).toBe(101);
    client.terminate();
    expect(await readTeamAudit({ limit: 10 })).toEqual([]);
  });
});
