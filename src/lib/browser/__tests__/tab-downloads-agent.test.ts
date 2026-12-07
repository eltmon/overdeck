import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserHostInternals } from '../host-types.js';
import { claimForAgent } from '../tab-control.js';
import { fakeDownload } from './browser-host-fakes.js';
import { observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-14 (D-13): where a tab's download is saved, the 1 GiB agent limit and awaitTabDownload.

const big = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn(async (target: string) => {
      const info = await actual.stat(target);
      return big.on && String(target).includes('browser-downloads') ? Object.assign(info, { size: 1024 * 1024 * 1024 + 1 }) : info;
    }),
  };
});
vi.mock('../agent-profile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-profile.js')>()),
  agentProfileFor: vi.fn(async () => 'agents'),
}));

const { AGENT_DOWNLOAD_TOO_LARGE, awaitTabDownload, feature: tabDownloads, listTabDownloads } = await import('../tab-downloads.js');

let root: string;
const savedHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pan-6043-tabdl-'));
  process.env.OVERDECK_HOME = path.join(root, 'home');
  big.on = false;
});

afterEach(async () => {
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(root, { recursive: true, force: true });
});

const downloadsDir = () => path.join(root, 'Downloads');
const agentDir = () => path.join(root, 'home', 'tmp', 'browser-downloads', 'agent-1');

async function tabIn(profileId: string, tabId: string) {
  const h = observeHarness({ tab: { tabId, owner: { kind: 'issue', issueId: 'PAN-1' }, profileId, loading: false } });
  const internals = { readConfig: () => ({ downloadsDir: downloadsDir() }), now: Date.now, warn: () => undefined } as unknown as BrowserHostInternals;
  await tabDownloads.install!(h.tab, internals);
  return h;
}

const finished = async (tabId: string) =>
  vi.waitFor(() => {
    const [item] = listTabDownloads(tabId);
    expect(item && item.state !== 'inProgress').toBe(true);
    return item!;
  });

describe('agent downloads', () => {
  it('saves into the agent folder on an agent-led tab of the agents profile', async () => {
    const h = await tabIn('agents', 'tab-a');
    claimForAgent(h.tab, { agentId: 'agent-1', label: 'Agent' });
    h.page.emit('download', fakeDownload('report.pdf'));
    expect(await finished('tab-a')).toMatchObject({ state: 'completed', fileName: 'report.pdf' });
    expect(await readdir(agentDir())).toEqual(['report.pdf']);
    expect(existsSync(downloadsDir())).toBe(false);
  });

  it('saves into downloadsDir on a tab a person drives and on an agent-led tab of another profile', async () => {
    const person = await tabIn('agents', 'tab-p');
    claimForAgent(person.tab, { agentId: 'agent-1', label: 'Agent' });
    await person.tab.control.take('viewer-1');
    person.page.emit('download', fakeDownload('mine.txt'));
    await finished('tab-p');
    const foreign = await tabIn('default', 'tab-f');
    claimForAgent(foreign.tab, { agentId: 'agent-1', label: 'Agent' });
    foreign.page.emit('download', fakeDownload('theirs.txt'));
    await finished('tab-f');
    expect((await readdir(downloadsDir())).sort()).toEqual(['mine.txt', 'theirs.txt']);
    expect(existsSync(agentDir())).toBe(false);
  });

  it('removes an agent file over 1 GiB and marks it failed', async () => {
    big.on = true;
    const h = await tabIn('agents', 'tab-b');
    claimForAgent(h.tab, { agentId: 'agent-1', label: 'Agent' });
    h.page.emit('download', fakeDownload('huge.iso'));
    expect(await finished('tab-b')).toMatchObject({ state: 'failed', error: AGENT_DOWNLOAD_TOO_LARGE });
    expect(await readdir(agentDir())).toEqual([]);
  });
});

describe('awaitTabDownload', () => {
  it('resolves on completion, returns the in-progress entry at the deadline, and null for an unknown id', async () => {
    const h = await tabIn('agents', 'tab-w');
    h.page.emit('download', fakeDownload('slow.bin', 'x', true));
    const [item] = listTabDownloads('tab-w');
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const waiting = awaitTabDownload('tab-w', item!.id, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await waiting)!.item.state).toBe('inProgress');
    vi.useRealTimers();
    expect(await awaitTabDownload('tab-w', 'nope', 10)).toBeNull();

    const quick = await tabIn('agents', 'tab-q');
    quick.page.emit('download', fakeDownload('quick.bin'));
    const [next] = listTabDownloads('tab-q');
    expect((await awaitTabDownload('tab-q', next!.id, 5_000))!.item.state).toBe('completed');
  });
});
