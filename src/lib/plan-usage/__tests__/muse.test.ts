import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { museCollector, parseMuseUsage } from '../muse.js';
import { fakeContext } from './helpers/collector-context.js';

const fixtureText = (name: string): Promise<string> => readFile(join(import.meta.dirname, 'fixtures', name), 'utf8');

const withMuse = (stdout: string, code = 0) => fakeContext({
  resolveBinary: vi.fn(async () => '/usr/local/bin/muse'),
  execFile: vi.fn(async () => ({ code, stdout, stderr: '' })),
});

describe('parseMuseUsage', () => {
  it('maps the allowance to session and weekly windows with the tier as plan', async () => {
    expect(parseMuseUsage(JSON.parse(await fixtureText('muse-allowance.json')))).toEqual({
      kind: 'allowance',
      plan: 'Muse Pro',
      windows: [
        expect.objectContaining({ id: 'session', kind: 'session', usedPercent: 18, resetsAt: '2026-12-05T13:00:00.000Z' }),
        expect.objectContaining({ id: 'weekly', kind: 'weekly', usedPercent: 42.5, resetsAt: '2026-12-09T00:00:00.000Z' }),
      ],
    });
  });
});

describe('museCollector', () => {
  it('runs muse usage --json and reports the recorded no-allowance answer', async () => {
    const ctx = withMuse(await fixtureText('muse-no-allowance.json'));
    expect(await museCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'muse:native', status: 'unavailable', error: 'This account has no subscription limits.' }),
    ]);
    expect(ctx.execFile).toHaveBeenCalledWith('/usr/local/bin/muse', ['usage', '--json']);
  });

  it('reports a null allowance without a reason as no limits', async () => {
    expect(await museCollector.collect(withMuse('{"allowance":null}'))).toEqual([
      expect.objectContaining({ status: 'unavailable', error: 'No limits reported.' }),
    ]);
  });

  it('returns the allowance windows', async () => {
    const [account] = await museCollector.collect(withMuse(await fixtureText('muse-allowance.json')));
    expect(account).toMatchObject({ status: 'ok', source: 'cli', plan: 'Muse Pro' });
    expect(account!.windows).toHaveLength(2);
  });

  it('reports a failed run', async () => {
    expect(await museCollector.collect(withMuse('', 2))).toEqual([expect.objectContaining({ status: 'error', error: 'muse usage failed' })]);
  });

  it('reports not_configured when muse is not found', async () => {
    const ctx = fakeContext();
    expect(await museCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'muse:native', status: 'not_configured' })]);
    expect(ctx.execFile).not.toHaveBeenCalled();
  });
});
