import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { sayPeerOwner } from '../../../lib/overdeck/peer-owner-records.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } from '../routes/dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { authorizeBrowserViewerUpgrade, authorizeDashboardUpgrade, authorizeMemberTerminalUpgrade } from '../ws-auth.js';
import type { TeamAccessDeps } from '../team-access.js';
import { getOverdeckHome } from '../../../lib/paths.js';

const TRUSTED_ORIGIN = 'http://localhost:3011';

/** Extract the `name=value` pair from a Set-Cookie header for use as a request cookie. */
function requestCookie(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0];
}

describe('authorizeDashboardUpgrade', () => {
  beforeEach(() => {
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    // The token file wins over env (PAN-4628); delete any file a sibling
    // test in this worker's shared OVERDECK_HOME left behind.
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
  });

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
  });

  it('rejects a trusted origin with no credential (401)', () => {
    const result = authorizeDashboardUpgrade({ origin: TRUSTED_ORIGIN }, 'GET');
    expect(result).toEqual({ ok: false, status: 401, message: 'Unauthorized' });
  });

  it('rejects an untrusted origin even with a valid cookie (403)', () => {
    const cookie = requestCookie(dashboardSessionCookieHeader());
    const result = authorizeDashboardUpgrade({ origin: 'https://evil.example', cookie }, 'GET');
    expect(result.ok).toBe(false);
    expect((result as { status: number }).status).toBe(403);
  });

  it('accepts a trusted origin with a valid session cookie', () => {
    const cookie = requestCookie(dashboardSessionCookieHeader());
    const result = authorizeDashboardUpgrade({ origin: TRUSTED_ORIGIN, cookie }, 'GET');
    expect(result).toEqual({ ok: true, credential: { kind: 'root-session' } });
  });

  it('refuses a Tailscale Funnel upgrade with 403 even with a valid internal token (PAN-4648)', () => {
    const result = authorizeDashboardUpgrade(
      { [INTERNAL_TOKEN_HEADER]: 'stable-internal-token', 'tailscale-funnel-request': '?1' },
      'GET',
    );
    expect(result).toEqual({ ok: false, status: 403, message: 'Forbidden: public requests cannot open sockets' });
  });

  it('accepts no origin with the internal token header', () => {
    const result = authorizeDashboardUpgrade({ [INTERNAL_TOKEN_HEADER]: 'stable-internal-token' }, 'GET');
    expect(result).toEqual({ ok: true, credential: { kind: 'internal-token' } });
  });

  it('accepts no origin with an Authorization Bearer internal token', () => {
    const result = authorizeDashboardUpgrade({ authorization: 'Bearer stable-internal-token' }, 'GET');
    expect(result).toEqual({ ok: true, credential: { kind: 'internal-token' } });
  });

  it('rejects no origin with no credential (401)', () => {
    const result = authorizeDashboardUpgrade({}, 'GET');
    expect(result).toEqual({ ok: false, status: 401, message: 'Unauthorized' });
  });

  it('rejects with 503 when no internal token is configured', () => {
    // getInternalToken() falls back to reading <OVERDECK_HOME>/internal-token
    // when the env var is unset. The shared per-worker OVERDECK_HOME (see
    // tests/setup/overdeck-home.ts) can already have that file from an
    // earlier test in the same worker (e.g. one that calls
    // ensureInternalToken()), which would make this "unconfigured" case see a
    // configured token and return 401 instead of 503. A fresh, empty home for
    // just this test keeps it hermetic regardless of run order.
    const previousHome = process.env.OVERDECK_HOME;
    const emptyHome = mkdtempSync(join(tmpdir(), 'ws-auth-no-token-home-'));
    process.env.OVERDECK_HOME = emptyHome;
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    try {
      const result = authorizeDashboardUpgrade({ origin: TRUSTED_ORIGIN }, 'GET');
      expect(result.ok).toBe(false);
      expect((result as { status: number }).status).toBe(503);
    } finally {
      process.env.OVERDECK_HOME = previousHome;
      _resetInternalTokenCacheForTests();
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('rejects a cookie minted under a different internal token (401)', () => {
    const cookie = requestCookie(dashboardSessionCookieHeader());

    process.env.OVERDECK_INTERNAL_TOKEN = 'a-different-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();

    const result = authorizeDashboardUpgrade({ origin: TRUSTED_ORIGIN, cookie }, 'GET');
    expect(result).toEqual({ ok: false, status: 401, message: 'Unauthorized' });
  });
});

describe('authorizeDashboardUpgrade scopes (PAN-2351)', () => {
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
  });

  afterEach(async () => {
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

  it('rejects a read:events token with 403 for the default scope and for operate', async () => {
    const headers = await bearer(['read:events']);
    expect(authorizeDashboardUpgrade(headers, 'GET')).toMatchObject({ ok: false, status: 403, message: 'Forbidden: missing scope admin' });
    expect(authorizeDashboardUpgrade(headers, 'GET', 'operate')).toMatchObject({ ok: false, status: 403, message: 'Forbidden: missing scope operate' });
  });

  it('accepts an operate token for operate and rejects it for the admin default', async () => {
    const headers = await bearer(['operate']);
    expect(authorizeDashboardUpgrade(headers, 'GET', 'operate').ok).toBe(true);
    expect(authorizeDashboardUpgrade(headers, 'GET')).toMatchObject({ ok: false, status: 403 });
  });

  it('accepts an admin token and root credentials for both scopes', async () => {
    const headers = await bearer(['admin']);
    expect(authorizeDashboardUpgrade(headers, 'GET').ok).toBe(true);
    expect(authorizeDashboardUpgrade(headers, 'GET', 'operate').ok).toBe(true);
    const internal = { [INTERNAL_TOKEN_HEADER]: 'stable-internal-token' };
    expect(authorizeDashboardUpgrade(internal, 'GET').ok).toBe(true);
    expect(authorizeDashboardUpgrade(internal, 'GET', 'operate').ok).toBe(true);
    const cookie = requestCookie(dashboardSessionCookieHeader());
    expect(authorizeDashboardUpgrade({ origin: TRUSTED_ORIGIN, cookie }, 'GET', 'operate').ok).toBe(true);
  });

  it('PAN-7886: one of somebody else opens only a socket for reading, also with admin', async () => {
    closeOverdeckDatabase();
    const { token, record } = await createAccessToken({ name: 'app', scopes: ['admin'], kind: 'token' });
    const headers = { authorization: `Bearer ${token}` };
    const peer = `token:${record.id}`;
    const answers = () => (['operate', 'forward', 'admin', 'tell', 'read:events'] as const).map((scope) => {
      const auth = authorizeDashboardUpgrade(headers, 'GET', scope);
      return auth.ok ? 'open' : auth.status;
    });
    try {
      expect(answers()).toEqual(['open', 'open', 'open', 'open', 'open']);
      sayPeerOwner(peer, 'mine', 1);
      expect(answers()).toEqual(['open', 'open', 'open', 'open', 'open']);
      sayPeerOwner(peer, 'other', 2);
      expect(answers()).toEqual([403, 403, 403, 403, 'open']);
      expect(authorizeBrowserViewerUpgrade(headers, 'GET')).toMatchObject({ ok: false, status: 403 });
      getOverdeckDatabase().exec('DROP TABLE peer_owners');
      expect(answers().slice(0, 4)).toEqual([503, 503, 503, 503]);
    } finally {
      closeOverdeckDatabase();
    }
  });
});

describe('authorizeMemberTerminalUpgrade (PAN-630 D-8)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const EDITOR = '11111111-1111-4111-8111-111111111111';
  let home: string;
  let fresh = true;
  const deps: TeamAccessDeps = {
    effectiveRole: (_orgId, _userId, projectKey) => (fresh ? { fresh: true, linked: projectKey === 'alpha', role: projectKey === 'alpha' ? 'editor' : null } : { fresh: false }),
    projectExists: (projectKey) => projectKey === 'alpha' || projectKey === 'beta',
    issueProject: (issueId) => ({ 'ALP-1': 'alpha', 'BET-1': 'beta' } as Record<string, string>)[issueId] ?? null,
    agentIssue: (agentId) => ({ 'agent-alp-1': 'ALP-1', 'agent-bet-1': 'BET-1' } as Record<string, string>)[agentId] ?? null,
  };

  beforeEach(() => {
    fresh = true;
    home = mkdtempSync(join(tmpdir(), 'pan-630-ws-auth-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'stable-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    _resetAccessTokensForTests();
  });

  afterEach(async () => {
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

  async function memberHeaders() {
    const { token } = await createAccessToken({ name: 'Teammate', kind: 'member', scopes: [], memberUserId: EDITOR, memberLogin: 'octo', orgId: ORG_A });
    return { authorization: `Bearer ${token}` };
  }

  it('authorizes an editor on its project\'s agent session and names the project', async () => {
    expect(authorizeMemberTerminalUpgrade(await memberHeaders(), 'GET', null, 'agent-alp-1', deps)).toMatchObject({ ok: true, projectKey: 'alpha', principal: { kind: 'member', userId: EDITOR } });
  });

  it('refuses another project\'s agent, a reauth session, a missing session and an unknown one with 403', async () => {
    const headers = await memberHeaders();
    expect(authorizeMemberTerminalUpgrade(headers, 'GET', null, 'agent-bet-1', deps)).toMatchObject({ ok: false, status: 403, reason: 'not-shared' });
    for (const session of ['reauth-x', null, 'agent-gone']) {
      expect(authorizeMemberTerminalUpgrade(headers, 'GET', null, session, deps), String(session)).toMatchObject({ ok: false, status: 403, reason: 'no-project-context' });
    }
  });

  it('answers 503 when the membership snapshot is stale, and keeps the shared pre-checks', async () => {
    const headers = await memberHeaders();
    fresh = false;
    expect(authorizeMemberTerminalUpgrade(headers, 'GET', null, 'agent-alp-1', deps)).toMatchObject({ ok: false, status: 503 });
    expect(authorizeMemberTerminalUpgrade({}, 'GET', null, 'agent-alp-1', deps)).toMatchObject({ ok: false, status: 401 });
    expect(authorizeMemberTerminalUpgrade({ ...headers, 'tailscale-funnel-request': '?1' }, 'GET', null, 'agent-alp-1', deps)).toMatchObject({ ok: false, status: 403 });
    expect(authorizeMemberTerminalUpgrade({ ...headers, origin: 'https://evil.example' }, 'GET', null, 'agent-alp-1', deps)).toMatchObject({ ok: false, status: 403 });
  });

  it('never lets a member credential through the scope-based upgrade', async () => {
    expect(authorizeDashboardUpgrade(await memberHeaders(), 'GET', 'operate')).toMatchObject({ ok: false, status: 403 });
  });
});
