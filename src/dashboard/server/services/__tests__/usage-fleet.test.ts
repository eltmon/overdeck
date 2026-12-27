import { rmSync } from 'node:fs';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6056-usage-fleet-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

const linkFetch = vi.hoisted(() => vi.fn());
const channel = vi.hoisted(() => ({ marker: null as unknown }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: () => channel.marker,
}));
vi.mock('../../../../lib/anywhere/link-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/anywhere/link-client.js')>()),
  linkFetch,
}));

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import type { MachineLink } from '../../../../lib/anywhere/link-store.js';
import type { UsageRow } from '../../../../lib/costs/usage-rollup-totals.js';
import { _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { FLEET_SPEND_TIMEOUT_MS, readFleetSpend, type FleetSpendDeps } from '../usage-fleet.js';
import type { UsageLedger } from '../usage-ledger.js';
import { buildUsageSpend, type UsageSpendAnswer } from '../usage-spend.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function fakeLedger(rows: UsageRow[]): UsageLedger {
  return { catchUp: async () => undefined, rows: (since) => rows.filter((row) => row.hour === -1 || row.hour >= since), oldestTs: () => null };
}

function row(overrides: Partial<UsageRow>): UsageRow {
  return {
    hour: NOW - 2 * HOUR, provider: 'anthropic', model: 'claude-sonnet-4-6', issueId: 'PAN-1', agentId: 'agent-pan-1', sessionId: 's1',
    accountKey: 'claude:native', storedPriced: true, advisor: false, cost: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, count: 1,
    firstTs: NOW - 2 * HOUR, lastTs: NOW - 2 * HOUR, ...overrides,
  };
}

function spend(rows: UsageRow[]): Promise<UsageSpendAnswer> {
  return buildUsageSpend('7d', [], {
    ledger: () => fakeLedger(rows),
    now: () => NOW,
    projects: async () => ({ prefixToProject: new Map([['PAN', 'overdeck']]), sessionToProject: new Map() }),
    lookup: () => () => null,
  });
}

const link = (id: string, label: string) => ({ id: `link-${id}`, environmentId: `env-${id}`, label, revokedAt: null }) as MachineLink;
const LINKS = [link('desk', 'desk'), link('lab', 'lab'), link('old', 'old')];

afterEach(() => {
  vi.useRealTimers();
  linkFetch.mockReset();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('readFleetSpend', () => {
  it('merges an ok peer and reports offline and unsupported peers', async () => {
    const self = await spend([row({ cost: 2 })]);
    const peer = await spend([row({ cost: 3, model: 'gpt-5.5', provider: 'openai', accountKey: 'api' }), row({ cost: 1 })]);
    const fetchPeer = vi.fn(async (environmentId: string) =>
      environmentId === 'env-desk' ? { status: 200, json: peer } : { status: 404, json: { error: 'Not found' } });
    const deps: FleetSpendDeps = {
      links: async () => LINKS,
      status: ((id: string) => ({ state: id === 'link-lab' ? 'offline' : 'online' })) as never,
      fetchPeer,
    };

    const { merged, coverage } = await readFleetSpend(self, '7d', ['anthropic', 'openai'], ['self', 'env-desk', 'env-lab', 'env-old'], deps);
    expect(coverage).toEqual([
      { environmentId: 'env-desk', label: 'desk', status: 'ok' },
      { environmentId: 'env-lab', label: 'lab', status: 'offline' },
      { environmentId: 'env-old', label: 'old', status: 'unsupported' },
    ]);
    expect(merged.totals.cost).toBe(6);
    expect(merged.totals.planShare).toBe(0.5);
    expect(merged.providers).toEqual(['anthropic', 'openai']);
    expect(merged.breakdowns.model.map((model) => [model.rank, model.model, model.cost])).toEqual([[1, 'claude-sonnet-4-6', 3], [2, 'gpt-5.5', 3]]);
    expect(merged.breakdowns.issue[0]).toMatchObject({ key: 'PAN-1', cost: 6, share: 1 });
    expect(merged.series.reduce((sum, bucket) => sum + bucket.total.cost, 0)).toBe(6);
    expect(merged.heatmap).toEqual(self.heatmap);
    expect(fetchPeer).toHaveBeenCalledWith('env-desk', '/api/usage/spend?period=7d&providers=anthropic%2Copenai', expect.any(AbortSignal));
    expect(fetchPeer).not.toHaveBeenCalledWith('env-lab', expect.anything(), expect.anything());
  });

  it('keeps advisor rows apart and reads a peer without the PAN-7459 fields as false and 0', async () => {
    const self = await spend([row({ cost: 2, cacheWriteUnknown: 5 }), row({ cost: 4, advisor: true })]);
    const older = JSON.parse(JSON.stringify(await spend([row({ cost: 1, cacheWriteUnknown: 9 })]))) as UsageSpendAnswer;
    delete (older.totals as Partial<UsageSpendAnswer['totals']>).unknownCacheWrite;
    for (const bucket of [...older.series, ...older.breakdowns.bucket]) delete (bucket.total as Partial<typeof bucket.total>).unknownCacheWrite;
    for (const model of older.breakdowns.model) delete (model as Partial<typeof model>).advisor;

    const { merged } = await readFleetSpend(self, '7d', [], ['env-desk'], {
      links: async () => LINKS, status: () => ({ state: 'online' }) as never, fetchPeer: async () => ({ status: 200, json: older }),
    });

    expect(merged.breakdowns.model.map((model) => [model.model, model.advisor, model.cost])).toEqual([
      ['claude-sonnet-4-6', true, 4], ['claude-sonnet-4-6', false, 3],
    ]);
    expect(merged.totals.unknownCacheWrite).toBe(5);
    expect(merged.series.reduce((sum, bucket) => sum + bucket.total.unknownCacheWrite, 0)).toBe(5);
  });

  it('marks a peer that never answers as error after 5 s and still resolves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const self = await spend([row({ cost: 2 })]);
    const deps: FleetSpendDeps = {
      links: async () => [link('desk', 'desk')],
      status: (() => ({ state: 'online' })) as never,
      fetchPeer: () => new Promise(() => {}),
    };
    const pending = readFleetSpend(self, '7d', [], ['env-desk'], deps);
    await vi.advanceTimersByTimeAsync(FLEET_SPEND_TIMEOUT_MS);
    const { merged, coverage } = await pending;
    expect(coverage).toEqual([{ environmentId: 'env-desk', label: 'desk', status: 'error' }]);
    expect(merged.totals.cost).toBe(2);
  });
});

async function spendRoute(query: string, headers: Record<string, string> = {}) {
  const { usageRouteLayer } = await import('../../routes/usage.js');
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost/api/usage/spend?${query}`, { headers }));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(usageRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  return { response, body: JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) };
}

describe('GET /api/usage/spend machines', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'pan-6288-usage-fleet-internal-token';
    _resetInternalTokenCacheForTests();
  });

  afterEach(async () => {
    channel.marker = null;
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
  });

  it('refuses to fan out for a linked machine\'s channel', async () => {
    channel.marker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
    const { response, body } = await spendRoute('period=7d&machines=self,env-desk');
    expect(response.status).toBe(403);
    expect(body.error).toContain('linked machine');
    expect(linkFetch).not.toHaveBeenCalled();
  });

  it('asks no linked machine and adds no coverage for machines=self', async () => {
    const { response, body } = await spendRoute('period=7d&machines=self');
    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty('coverage');
    expect(linkFetch).not.toHaveBeenCalled();
  });

  it('requires admin to merge a linked machine\'s spend (PAN-6288)', async () => {
    const { token } = await createAccessToken({ name: 'read-costs', scopes: ['read:costs'], kind: 'token' });
    const { response, body } = await spendRoute('period=7d&machines=self,env-desk', { authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'insufficient_scope', missingScope: 'admin' });
    expect(linkFetch).not.toHaveBeenCalled();
  });

  it('answers a read:costs token for machines=self with no coverage (PAN-6288)', async () => {
    const { token } = await createAccessToken({ name: 'read-costs', scopes: ['read:costs'], kind: 'token' });
    const { response, body } = await spendRoute('period=7d&machines=self', { authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty('coverage');
    expect(linkFetch).not.toHaveBeenCalled();
  });

  it('merges a linked machine\'s spend for an admin token (PAN-6288)', async () => {
    const { token } = await createAccessToken({ name: 'admin', scopes: ['admin'], kind: 'token' });
    const { response, body } = await spendRoute('period=7d&machines=self,env-desk', { authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(body).toHaveProperty('coverage');
  });

  it('401s with no credential for a linked machine (PAN-6288)', async () => {
    const { response } = await spendRoute('period=7d&machines=env-desk');
    expect(response.status).toBe(401);
    expect(linkFetch).not.toHaveBeenCalled();
  });
});
