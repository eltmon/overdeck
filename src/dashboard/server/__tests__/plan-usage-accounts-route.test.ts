/**
 * PAN-6058: plan-usage account action routes (switch, …).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';
import type { PoolSnapshot } from '../../../lib/cliproxy-pool.js';

const service = vi.hoisted(() => ({
  getPlanUsageSnapshot: vi.fn<() => PlanUsageSnapshot | null>(),
  isPlanUsageFixtureMode: vi.fn(() => false),
  isPlanUsageServiceRunning: vi.fn(() => true),
  publishPlanUsageOverride: vi.fn((snapshot: PlanUsageSnapshot) => snapshot),
  redactSnapshotEmails: (snapshot: PlanUsageSnapshot) => snapshot,
  refreshPoolNow: vi.fn<() => Promise<PlanUsageSnapshot | null>>(),
  refreshPlanUsage: vi.fn(async () => null),
}));
vi.mock('../services/plan-usage-service.js', () => service);
const preferred = vi.hoisted(() => ({ savePreferredAccount: vi.fn(async () => undefined) }));
vi.mock('../../../lib/plan-usage/preferred-accounts.js', () => preferred);
const routing = vi.hoisted(() => ({ getPoolSnapshot: vi.fn<() => PoolSnapshot | null>() }));
vi.mock('../../../lib/cliproxy-routing.js', () => routing);
const affected = vi.hoisted(() => ({ affectedConversations: vi.fn(async () => [{ name: 'conv-a', title: 'A', busy: false }]) }));
vi.mock('../services/plan-usage-affected.js', () => affected);
// PAN-6058 WI-10: conversation modules behind the restart route.
const convs = vi.hoisted(() => {
  const rows = vi.fn(() => [] as Array<Record<string, unknown>>);
  return {
    rows,
    listActiveConversations: vi.fn(() => rows().filter((row) => row.status === 'active')),
    getConversationById: vi.fn(() => null),
  };
});
vi.mock('../../../lib/overdeck/conversations.js', () => convs);
const liveSessions = vi.hoisted(() => ({ listLiveConversationSessions: vi.fn(async () => new Set<string>() as ReadonlySet<string> | null) }));
vi.mock('../../../lib/overdeck/conversation-liveness.js', () => liveSessions);
const turn = vi.hoisted(() => ({ isSessionAtTurnBoundary: vi.fn((_session: string) => true) }));
vi.mock('../../../lib/agents/liveness.js', () => turn);
const restarter = vi.hoisted(() => ({ restartConversationSession: vi.fn(async () => 'restarted' as 'restarted' | 'failed') }));
vi.mock('../../../lib/overdeck/conversation-restart-all.js', () => restarter);
const reads = vi.hoisted(() => ({ resolveSessionFile: vi.fn(async () => null) }));
vi.mock('../../../lib/overdeck/conversation-reads.js', () => reads);
// PAN-6058 WI-11: sign-in terminals.
const auth = vi.hoisted(() => ({
  startAuthTerminal: vi.fn(async (_command: string) => ({ sessionName: 'reauth-test', cookie: 'pan_codex_reauth=reauth-test%3Atok; HttpOnly' })),
  isHeadlessAuthHost: vi.fn(() => false),
}));
vi.mock('../routes/codex-auth.js', () => auth);
vi.mock('../../../lib/cliproxy.js', () => ({
  getCliproxyBinary: () => '/home/op/.overdeck/bin/cliproxy',
  getCliproxyConfigPath: () => '/home/op/.overdeck/cliproxy/config.yaml',
}));
// PAN-6058 WI-12: the native login identities a swap compares.
const identities = vi.hoisted(() => ({
  claude: 'old@example.com' as string | null,
  codex: { mode: 'oauth', accessToken: 't', accountId: 'acct-old', email: 'old@example.com' } as Record<string, unknown> | null,
}));
vi.mock('../../../lib/claude-auth.js', () => ({ readClaudeAccountEmail: async () => identities.claude }));
vi.mock('../../../lib/plan-usage/codex.js', () => ({ readNativeCodexToken: async () => identities.codex }));
const credits = vi.hoisted(() => ({ clearCodexResetCreditsOverlay: vi.fn() }));
vi.mock('../services/plan-usage-reset-credits.js', () => credits);
const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
const hasInternalToken = vi.hoisted(() => vi.fn(() => false));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken,
}));

const { planUsageAccountsRouteLayer, resetNativeSwapsForTests } = await import('../routes/plan-usage-accounts.js');
const { maskEmails } = await import('../services/plan-usage-redact.js');

const EMAIL_FILE = 'codex-dana@example.com-plus.json';
const MASKED = maskEmails(`codex:pool:${EMAIL_FILE}`);

function account(key: string, over: Partial<PlanUsageAccount> = {}): PlanUsageAccount {
  return {
    key, provider: key.split(':')[0]!, label: key, email: null, isNative: !key.includes(':pool:'), plan: null,
    status: 'ok', error: null, stale: false, source: 'pool', checkedAt: null, lastGoodAt: null, windows: [],
    credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false, ...over,
  };
}

function snapshot(): PlanUsageSnapshot {
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: [
      {
        id: 'claude', name: 'Claude', plan: null, planLong: null, manageUsageUrl: null,
        activeAccountKey: 'claude:native', preferredAccountKey: null,
        accounts: [account('claude:native'), account('claude:pool:alt.json')],
      },
      {
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null,
        activeAccountKey: 'codex:native', preferredAccountKey: null,
        accounts: [
          account('codex:native', { routingRank: 1 }),
          account('codex:pool:work.json', { routingRank: 2 }),
          account(MASKED, { routingRank: 3 }),
          account('codex:pool:off.json', { status: 'unavailable', error: 'Disabled in CLIProxy' }),
        ],
      },
    ],
  };
}

const POOL: PoolSnapshot = {
  checkedAt: '2026-12-05T12:00:00.000Z', managementAvailable: true,
  accounts: [['codex', 'work.json'], ['codex', EMAIL_FILE], ['codex', 'off.json'], ['claude', 'alt.json']].map(([provider, name]) => ({
    name: name!, authIndex: name!, provider: provider!, email: null, plan: null, disabled: name === 'off.json', priority: null,
    windows: [], weeklyResetsAt: null, exhausted: false, usage: null, error: null, usageRead: true,
  })),
};

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ status: number; body: T; headers: Record<string, string> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planUsageAccountsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as T, headers: response.headers as Record<string, string> };
}

beforeEach(() => {
  service.getPlanUsageSnapshot.mockReturnValue(snapshot());
  service.refreshPoolNow.mockResolvedValue(snapshot());
  routing.getPoolSnapshot.mockReturnValue(POOL);
});

afterEach(() => {
  vi.clearAllMocks();
  service.isPlanUsageFixtureMode.mockImplementation(() => false);
  service.isPlanUsageServiceRunning.mockImplementation(() => true);
  validateOrigin.mockImplementation(() => ({ ok: true }));
  hasInternalToken.mockImplementation(() => false);
  auth.isHeadlessAuthHost.mockReturnValue(false);
});

describe('POST /api/plan-usage/accounts/native-swap', () => {
  const swap = (provider: string, phase: string) => post('/api/plan-usage/accounts/native-swap', { provider, phase });

  beforeEach(() => {
    resetNativeSwapsForTests();
    identities.claude = 'old@example.com';
    identities.codex = { mode: 'oauth', accessToken: 't', accountId: 'acct-old', email: 'old@example.com' };
  });

  it('answers changed false when the login did not change', async () => {
    expect((await swap('claude', 'begin')).body).toEqual({ ok: true });
    const { status, body } = await swap('claude', 'finish');
    expect(status).toBe(200);
    expect(body).toEqual({ changed: false, stillOnOld: [] });
    expect(affected.affectedConversations).not.toHaveBeenCalled();
  });

  it('answers changed with the conversations on the old login, and clears the Codex credits overlay', async () => {
    await swap('codex', 'begin');
    identities.codex = { mode: 'oauth', accessToken: 't', accountId: 'acct-new', email: 'new@example.com' };
    const { body } = await swap('codex', 'finish');
    expect(body).toEqual({ changed: true, stillOnOld: [{ name: 'conv-a', title: 'A', busy: false }] });
    expect(affected.affectedConversations).toHaveBeenCalledWith('codex', 'native');
    expect(credits.clearCodexResetCreditsOverlay).toHaveBeenCalledOnce();
    expect(service.refreshPlanUsage).toHaveBeenCalledWith({ manual: true });
    expect((await swap('codex', 'finish')).status).toBe(409);
  });

  it('never returns an email', async () => {
    const begin = await swap('claude', 'begin');
    identities.claude = 'new@example.com';
    const finish = await swap('claude', 'finish');
    expect(JSON.stringify([begin.body, finish.body])).not.toContain('@');
    expect(credits.clearCodexResetCreditsOverlay).not.toHaveBeenCalled();
  });

  it('refuses finish without a recent begin', async () => {
    expect((await swap('claude', 'finish')).body).toEqual({ error: 'Start the swap first' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await swap('claude', 'begin');
      vi.setSystemTime(Date.now() + 61 * 60_000);
      expect((await swap('claude', 'finish')).status).toBe(409);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses on a peer dashboard (review)', async () => {
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    const { status, body } = await swap('claude', 'begin');
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Plan usage runs on the primary dashboard only' });
  });

  it('is not available in fixture mode and refuses a bad body', async () => {
    expect((await swap('claude', 'later')).status).toBe(400);
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    expect((await swap('claude', 'begin')).status).toBe(409);
  });
});

describe('POST /api/plan-usage/accounts/sign-in', () => {
  const BIN = "'/home/op/.overdeck/bin/cliproxy' -config '/home/op/.overdeck/cliproxy/config.yaml'";

  it.each([
    ['claude', 'native', false, 'claude auth login --claudeai'],
    ['codex', 'native', false, 'codex login'],
    ['codex', 'native', true, 'codex login --device-auth'],
    ['claude', 'pool', false, `${BIN} -claude-login -no-browser`],
    ['codex', 'pool', false, `${BIN} -codex-login -no-browser`],
    ['codex', 'pool', true, `${BIN} -codex-device-login -no-browser`],
  ])('%s / %s (headless %s) runs the fixed command', async (provider, target, headless, command) => {
    auth.isHeadlessAuthHost.mockReturnValue(headless as boolean);
    const { status, body, headers } = await post('/api/plan-usage/accounts/sign-in', { provider, target });
    expect(status).toBe(200);
    expect(auth.startAuthTerminal).toHaveBeenCalledWith(command);
    expect(body).toEqual({ sessionName: 'reauth-test' });
    expect(headers['set-cookie']).toContain('pan_codex_reauth=');
  });

  it('never interpolates request text: an injected provider is a 400', async () => {
    const { status } = await post('/api/plan-usage/accounts/sign-in', { provider: 'claude; rm -rf ~', target: 'native' });
    expect(status).toBe(400);
    expect(auth.startAuthTerminal).not.toHaveBeenCalled();
  });

  it('is not available in fixture mode', async () => {
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    const { status, body } = await post('/api/plan-usage/accounts/sign-in', { provider: 'codex', target: 'native' });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Sign-in is not available in fixture mode' });
    expect(auth.startAuthTerminal).not.toHaveBeenCalled();
  });

  it('refuses a missing Origin and a peer dashboard', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    expect((await post('/api/plan-usage/accounts/sign-in', { provider: 'codex', target: 'native' })).status).toBe(403);
    validateOrigin.mockImplementation(() => ({ ok: true }));
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    expect((await post('/api/plan-usage/accounts/sign-in', { provider: 'codex', target: 'native' })).status).toBe(409);
    expect(auth.startAuthTerminal).not.toHaveBeenCalled();
  });
});

describe('POST /api/plan-usage/accounts/restart-sessions', () => {
  function conv(name: string, over: Record<string, unknown> = {}) {
    return { name, tmuxSession: name, status: 'active', archivedAt: null, clearedToConvId: null, ...over };
  }

  beforeEach(() => {
    convs.rows.mockReturnValue([conv('conv-idle'), conv('conv-busy'), conv('conv-dead'), conv('conv-old', { tmuxSession: 'conv-idle', clearedToConvId: 9 })]);
    liveSessions.listLiveConversationSessions.mockResolvedValue(new Set(['conv-idle', 'conv-busy']));
    turn.isSessionAtTurnBoundary.mockImplementation((session: string) => session !== 'conv-busy');
  });

  it('restarts only idle conversations and reports busy and gone ones', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle', 'conv-busy', 'conv-dead', 'conv-old', 'conv-nope'] });
    expect(status).toBe(200);
    expect(body).toEqual({ restarted: ['conv-idle'], busy: ['conv-busy'], gone: ['conv-dead', 'conv-old', 'conv-nope'], failed: [] });
    expect(restarter.restartConversationSession).toHaveBeenCalledOnce();
    expect(restarter.restartConversationSession).toHaveBeenCalledWith(expect.objectContaining({ name: 'conv-idle' }), { resolveSessionFile: reads.resolveSessionFile });
  });

  it('reports an ended conversation with a live terminal as gone', async () => {
    convs.rows.mockReturnValue([conv('conv-idle', { status: 'ended' })]);
    const { body } = await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] });
    expect(body).toEqual({ restarted: [], busy: [], gone: ['conv-idle'], failed: [] });
    expect(restarter.restartConversationSession).not.toHaveBeenCalled();
  });

  it('reports a failed restart', async () => {
    restarter.restartConversationSession.mockResolvedValueOnce('failed');
    const { body } = await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] });
    expect(body).toMatchObject({ restarted: [], failed: ['conv-idle'] });
  });

  it('restarts nothing in fixture mode', async () => {
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    const { body } = await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] });
    expect(body).toEqual({ restarted: [], busy: [], gone: [], failed: [], note: 'Fixture mode: no conversation restarted' });
    expect(restarter.restartConversationSession).not.toHaveBeenCalled();
  });

  it('answers 503 when the terminal backend does not answer', async () => {
    liveSessions.listLiveConversationSessions.mockResolvedValueOnce(null);
    expect((await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] })).status).toBe(503);
    expect(restarter.restartConversationSession).not.toHaveBeenCalled();
  });

  it('refuses a bad body, a missing Origin and a peer dashboard', async () => {
    expect((await post('/api/plan-usage/accounts/restart-sessions', { names: [] })).status).toBe(400);
    expect((await post('/api/plan-usage/accounts/restart-sessions', { names: Array.from({ length: 51 }, (_, i) => `c${i}`) })).status).toBe(400);
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    expect((await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] })).status).toBe(403);
    validateOrigin.mockImplementation(() => ({ ok: true }));
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    expect((await post('/api/plan-usage/accounts/restart-sessions', { names: ['conv-idle'] })).status).toBe(409);
    expect(restarter.restartConversationSession).not.toHaveBeenCalled();
  });
});

describe('POST /api/plan-usage/accounts/switch', () => {
  it('pins a pool account by its unmasked key, re-reads the pool and lists conversations on the old account', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('codex', 'codex:pool:work.json');
    expect(service.refreshPoolNow).toHaveBeenCalledOnce();
    expect(affected.affectedConversations).toHaveBeenCalledWith('codex', 'pool');
    expect(body).toMatchObject({ changed: true, stillOnOld: [{ name: 'conv-a', busy: false }], note: null });
  });

  it('resolves a masked email key to the real pool file name', async () => {
    expect(MASKED).not.toContain('@');
    const { status } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: MASKED });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('codex', `codex:pool:${EMAIL_FILE}`);
  });

  it('refuses an account that cannot take traffic', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:off.json' });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Disabled in CLIProxy' });
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('accepts a pool account that is being re-read and still has a reading', async () => {
    const refreshing = snapshot();
    refreshing.providers[1] = {
      ...refreshing.providers[1]!,
      accounts: refreshing.providers[1]!.accounts.map((a) => (a.key === 'codex:pool:work.json'
        ? { ...a, status: 'fetching' as const, windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 10, resetsAt: null, windowMinutes: null, modelScope: null, limitReached: false }] }
        : a)),
    };
    service.getPlanUsageSnapshot.mockReturnValue(refreshing);
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' })).status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('codex', 'codex:pool:work.json');
  });

  it('answers 404 for an unknown account and 409 when the pool no longer lists it', async () => {
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:nope.json' })).status).toBe(404);
    routing.getPoolSnapshot.mockReturnValue({ ...POOL, accounts: [] });
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Account list changed; refresh and try again' });
  });

  it('saves null for Claude native, codex:native for Codex native, and null for automatic order', async () => {
    await post('/api/plan-usage/accounts/switch', { provider: 'claude', accountKey: 'claude:native' });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('claude', null);
    await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:native' });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('codex', 'codex:native');
    await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null });
    expect(preferred.savePreferredAccount).toHaveBeenLastCalledWith('codex', null);
  });

  it('adds the CLIProxy note for a Claude pool pin', async () => {
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'claude', accountKey: 'claude:pool:alt.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).toHaveBeenCalledWith('claude', 'claude:pool:alt.json');
    expect(body.note).toContain('other CLIProxy clients');
  });

  it('answers unchanged when the account is already active and pinned', async () => {
    const pinned = snapshot();
    pinned.providers[1] = { ...pinned.providers[1]!, activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' };
    service.getPlanUsageSnapshot.mockReturnValue(pinned);
    const { body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(body.changed).toBe(false);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('in fixture mode publishes an override and touches nothing real', async () => {
    service.isPlanUsageFixtureMode.mockImplementation(() => true);
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    const { status, body } = await post<{ snapshot: PlanUsageSnapshot }>('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: 'codex:pool:work.json' });
    expect(status).toBe(200);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
    expect(service.refreshPoolNow).not.toHaveBeenCalled();
    expect(affected.affectedConversations).not.toHaveBeenCalled();
    const codex = body.snapshot.providers[1]!;
    expect(codex).toMatchObject({ activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' });
    expect(codex.accounts.map((a) => [a.key, a.routingRank]).slice(0, 2)).toEqual([['codex:native', 2], ['codex:pool:work.json', 1]]);
  });

  it('refuses a missing Origin without the internal token, and a bad body', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'Missing origin' }));
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null })).status).toBe(403);
    validateOrigin.mockImplementation(() => ({ ok: true }));
    expect((await post('/api/plan-usage/accounts/switch', { provider: 'gemini', accountKey: null })).status).toBe(400);
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });

  it('refuses on a peer dashboard (service not running, no fixture)', async () => {
    service.isPlanUsageServiceRunning.mockImplementation(() => false);
    const { status, body } = await post('/api/plan-usage/accounts/switch', { provider: 'codex', accountKey: null });
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'Plan usage runs on the primary dashboard only' });
    expect(preferred.savePreferredAccount).not.toHaveBeenCalled();
  });
});
