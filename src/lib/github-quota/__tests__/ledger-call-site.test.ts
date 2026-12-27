/** PAN-7476: a ledger line names the functions that asked, also across the cache of `getPrFacts`. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('../../tracker-utils.js', async (original) => ({ ...(await original<object>()), resolveGitHubPullRequestRepo: () => ({ owner: 'o', repo: 'r' }) }));
vi.mock('../../github-pr-lookup.js', async (original) => ({
  ...(await original<object>()),
  lookupPullRequestForBranch: async () => {
    const { runGh } = await import('../run-gh.js');
    await runGh(['pr', 'list'], { caller: 'pr-facts', exec: mocks.exec });
    return null;
  },
}));

import { getPrFacts, resetPrFactsCache } from '../../cloister/pr-facts.js';
import { flushLedgerWrites, queueLedgerEntry, readLedgerWindow, type LedgerEntryInput } from '../ledger.js';
import { runGh } from '../run-gh.js';

const LINE: LedgerEntryInput = { kind: 'call', caller: 'pr-facts', pool: 'user', bucket: 'rest', cost: 1, estimated: false, outcome: 'ok' };
const lines = async () => {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now());
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ledger-call-site-'));
  vi.stubEnv('OVERDECK_HOME', home);
  mocks.exec.mockReset().mockResolvedValue({ stdout: '[]' });
  resetPrFactsCache();
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the call site of a ledger line (PAN-7476)', () => {
  it('names each patrol, also when two ask at the same time', async () => {
    async function onePatrol() { await getPrFacts('PAN-1'); }
    async function otherPatrol() { await getPrFacts('PAN-2'); }
    await Promise.all([onePatrol(), otherPatrol()]);

    const sites = (await lines()).map(({ at }) => at ?? '');
    expect(sites.length).toBeGreaterThan(1);
    for (const site of sites) expect(site).toMatch(/^\w+<.*\bgetPrFacts<(?:onePatrol|otherPatrol)$/);
    expect(new Set(sites.map((site) => site.split('<').at(-1)))).toEqual(new Set(['onePatrol', 'otherPatrol']));
    expect(sites.join()).not.toMatch(/runGh|queueLedgerEntry/);
  });

  it('is there for a call that failed or was refused', async () => {
    async function askedInVain() { await runGh(['pr', 'view', '1'], { caller: 'pr-facts', exec: mocks.exec }); }
    mocks.exec.mockRejectedValueOnce(Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }));
    await expect(askedInVain()).rejects.toThrow('gh failed');
    mocks.exec.mockRejectedValueOnce(Object.assign(new Error('gh failed'), { stderr: 'gh: API rate limit exceeded (HTTP 403)' }));
    await expect(askedInVain()).rejects.toThrow();
    expect((await lines()).map(({ outcome, at }) => [outcome, at])).toEqual([['error', 'askedInVain'], ['rate_limited', 'askedInVain']]);
  });

  it('is left out when the stack has no name, and in a sample', async () => {
    await new Promise<void>((resolve) => { setTimeout(() => { queueLedgerEntry(LINE); resolve(); }, 0); });
    (function sampler() { queueLedgerEntry({ ...LINE, kind: 'sample' }); })();
    const written = await lines();
    expect(written).toHaveLength(2);
    for (const line of written) expect(line).not.toHaveProperty('at');
  });
});
