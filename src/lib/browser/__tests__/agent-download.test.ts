import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';
import type { BrowserHostInternals } from '../host-types.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-14 (D-13): browser_download clicks, waits up to the deadline and answers the agent file.

const clickEffect = vi.hoisted(() => ({ current: null as null | (() => void) }));
vi.mock('../agent-actions.js', () => ({ click: vi.fn(async () => clickEffect.current?.()) }));
vi.mock('../agent-profile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-profile.js')>()),
  agentProfileFor: vi.fn(async () => 'agents'),
}));

const { download } = await import('../agent-download.js');
const { feature: tabDownloads } = await import('../tab-downloads.js');

let root: string;
let workspace: string;
const savedHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pan-6043-dl-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  process.env.OVERDECK_HOME = path.join(root, 'home');
  clickEffect.current = null;
});

afterEach(async () => {
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(root, { recursive: true, force: true });
});

/** A download whose save the test finishes (also before the save starts). */
function heldDownload(name: string, site = 'https://a.test') {
  const done = Promise.withResolvers<void>();
  return {
    finish: () => done.resolve(),
    download: {
      suggestedFilename: () => name,
      url: () => `${site}/${name}`,
      saveAs: async (target: string) => {
        await done.promise;
        await writeFile(target, 'file-bytes');
      },
      failure: async () => null,
      cancel: async () => undefined,
    },
  };
}

async function harness() {
  const h = observeHarness({
    page: { waitForEvent: (event: string) => new Promise((resolve) => h0.page.once(event, resolve)) },
    tab: { owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'agents', loading: false },
  });
  const h0 = h;
  const internals = { readConfig: () => ({ downloadsDir: path.join(root, 'Downloads') }), now: Date.now, warn: () => undefined } as unknown as BrowserHostInternals;
  await tabDownloads.install!(h.tab, internals);
  return h;
}

const agent = () => agentCaller('agent-pan-1', [workspace]);

describe('download', () => {
  it('clicks, waits for the finished download and answers the agent file', async () => {
    const h = await harness();
    const held = heldDownload('report.csv');
    clickEffect.current = () => {
      h.page.emit('download', held.download);
      setTimeout(() => held.finish(), 10);
    };
    const answer = await download(h.rt, agent(), { target: { ref: 'aria-ref=1-e2' } });
    const expected = path.join(root, 'home', 'tmp', 'browser-downloads', 'agent-pan-1', 'report.csv');
    expect(answer).toMatchObject({ state: 'completed', fileName: 'report.csv', path: expected, sizeBytes: 10 });
    expect(await readFile(expected, 'utf8')).toBe('file-bytes');
    expect(h.tab.control.agentId).toBe('agent-pan-1');
  });

  it('gives an agent no file of a vendor whose write access has one owner (PAN-8213)', async () => {
    const odb = setupOverdeckTestDb();
    try {
      ownVendorForTest();
      const h = await harness();
      const held = heldDownload('export.csv', 'https://github.com');
      clickEffect.current = () => {
        h.page.emit('download', held.download);
        held.finish();
      };
      await expect(download(h.rt, agent(), { target: { ref: 'aria-ref=1-e2' } })).rejects.toMatchObject({ code: 'browser_vendor_owned' });
    } finally {
      teardownOverdeckTestDb(odb);
    }
  });

  it('answers inProgress at the deadline, and a later call by id answers the completed item', async () => {
    const h = await harness();
    const held = heldDownload('big.bin');
    clickEffect.current = () => void h.page.emit('download', held.download);
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const first = download(h.rt, agent(), { target: { ref: 'aria-ref=1-e2' }, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_100);
    const pending = await first;
    expect(pending).toEqual({ downloadId: expect.any(String), state: 'inProgress', path: null });
    vi.useRealTimers();
    held.finish();
    const done = await download(h.rt, agent(), { downloadId: pending.downloadId, timeoutMs: 5_000 });
    expect(done).toMatchObject({ downloadId: pending.downloadId, state: 'completed', fileName: 'big.bin' });
  });

  it('copies the finished file to path inside the workspace, and refuses /etc before clicking', async () => {
    const h = await harness();
    const held = heldDownload('a.txt');
    clickEffect.current = () => {
      h.page.emit('download', held.download);
      held.finish();
    };
    await expect(download(h.rt, agent(), { target: { ref: 'aria-ref=1-e2' }, path: '/etc/out.bin' })).rejects.toMatchObject({
      code: 'browser_write_path_denied',
    });
    expect(h.tab.control.agentId).toBeNull();
    const copy = path.join(workspace, 'copy.txt');
    const answer = await download(h.rt, agent(), { target: { ref: 'aria-ref=1-e2' }, path: copy });
    expect(answer.path).toBe(copy);
    expect(await readFile(copy, 'utf8')).toBe('file-bytes');
  });

  it('refuses a tab of another profile and a call with neither target nor downloadId', async () => {
    const foreign = observeHarness({ profileId: 'default', viewers: 1 });
    await expect(download(foreign.rt, agent(), { downloadId: 'd1' })).rejects.toMatchObject({ code: 'browser_profile_data_denied' });
    await expect(download(foreign.rt, agent(), {} as never)).rejects.toMatchObject({ code: 'bad_request' });
  });
});
