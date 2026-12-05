import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CollectorContext } from '../collector.js';
import { copilotCollector, parseCopilotUser } from '../copilot.js';
import { fakeContext } from './helpers/collector-context.js';

const fixtureText = (name: string): Promise<string> => readFile(join(import.meta.dirname, 'fixtures', name), 'utf8');

describe('parseCopilotUser', () => {
  it('reads the recorded Free body: Chat and Completions, no premium requests, Chat preferred', async () => {
    const reading = parseCopilotUser(JSON.parse(await fixtureText('copilot-free.json')))!;
    expect(reading.plan).toBe('Free');
    expect(reading.windows).toEqual([
      expect.objectContaining({ id: 'pool:chat', kind: 'pool', usedPercent: 0, preferred: true, resetsAt: '2027-01-01T00:00:00.000Z', windowMinutes: null }),
      expect.objectContaining({ id: 'pool:completions', usedPercent: 0, resetsAt: '2027-01-01T00:00:00.000Z' }),
    ]);
    expect(reading.windows[1]!.preferred).toBeUndefined();
  });

  it('prefers premium requests on Pro', async () => {
    const reading = parseCopilotUser(JSON.parse(await fixtureText('copilot-pro.json')))!;
    expect(reading.plan).toBe('Pro');
    expect(reading.windows).toEqual([
      expect.objectContaining({ id: 'pool:aic', label: 'Premium requests', shortLabel: 'AIC', usedPercent: 60, preferred: true }),
    ]);
  });

  it('names business plans and falls back to quota_reset_date', () => {
    const reading = parseCopilotUser({
      copilot_plan: 'business',
      quota_reset_date: '2027-02-01',
      quota_snapshots: { chat: { entitlement: 10, percent_remaining: 75, has_quota: true } },
    })!;
    expect(reading.plan).toBe('Business');
    expect(reading.windows[0]).toMatchObject({ usedPercent: 25, resetsAt: '2027-02-01T00:00:00.000Z' });
  });
});

describe('copilotCollector', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN']) {
      saved[name] = process.env[name];
      process.env[name] = 'inherited-token';
    }
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const withGh = (result: Awaited<ReturnType<CollectorContext['execFile']>>) => fakeContext({
    resolveBinary: vi.fn(async () => '/usr/bin/gh'),
    execFile: vi.fn(async () => result),
  });

  it('runs gh api without inherited GitHub tokens', async () => {
    const ctx = withGh({ code: 0, stdout: await fixtureText('copilot-free.json'), stderr: '' });
    const [account] = await copilotCollector.collect(ctx);
    const [file, args, env] = ctx.execFile.mock.calls[0]!;
    expect(file).toBe('/usr/bin/gh');
    expect(args).toEqual(['api', '/copilot_internal/user']);
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN']) expect(env).not.toHaveProperty(name);
    expect(account).toMatchObject({ key: 'copilot:native', label: 'GitHub sign-in', status: 'ok', source: 'cli', plan: 'Free' });
  });

  it('maps a 404 to no subscription and a 401 to an expired sign-in', async () => {
    expect(await copilotCollector.collect(withGh({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }))).toEqual([
      expect.objectContaining({ status: 'unavailable', error: 'No Copilot subscription on this GitHub login' }),
    ]);
    expect(await copilotCollector.collect(withGh({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }))).toEqual([
      expect.objectContaining({ status: 'error', error: 'GitHub sign-in expired — run gh auth login' }),
    ]);
    expect(await copilotCollector.collect(withGh({ code: 1, stdout: '', stderr: 'boom' }))).toEqual([
      expect.objectContaining({ status: 'error', error: 'gh api failed' }),
    ]);
  });

  it('reports not_configured when gh is not found', async () => {
    const ctx = fakeContext();
    expect(await copilotCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'copilot:native', status: 'not_configured' })]);
    expect(ctx.execFile).not.toHaveBeenCalled();
  });
});
