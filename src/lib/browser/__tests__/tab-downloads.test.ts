import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserHostInternals, ViewerOutput } from '../host-types.js';
import { cancelTabDownload, findTabDownload, reserveDownloadPath, safeFileName, saveBufferAsDownload } from '../tab-downloads.js';
import { fakeDownload, hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-14, D-9): a tab's downloads land in the server's downloads folder.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6039-downloads-'));
});

afterEach(async () => {
  await stopServerBrowser();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await settle();
  // Every downloads output so far; the saves run real file I/O, so tests wait for a state.
  const seen: Array<Extract<ViewerOutput, { type: 'downloads' }>['items']> = [];
  const lists = async () => {
    for (const output of await Effect.runPromise(Queue.clear(viewer.output))) if (output.type === 'downloads') seen.push(output.items);
    return seen;
  };
  return { snapshot, page, lists, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('download names', () => {
  it('reserves name (n).ext when the name is taken, and never a folder path', async () => {
    writeFileSync(join(dir, 'report.pdf'), 'old');
    expect(await reserveDownloadPath(dir, 'report.pdf')).toBe(join(dir, 'report (1).pdf'));
    expect(await reserveDownloadPath(dir, 'report.pdf')).toBe(join(dir, 'report (2).pdf'));
    expect(await reserveDownloadPath(dir, 'README')).toBe(join(dir, 'README'));
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('...')).toBe('download');
  });
});

describe('tab downloads', () => {
  it('saves a download beside an existing file of the same name and lists it completed with its size', async () => {
    writeFileSync(join(dir, 'report.pdf'), 'old');
    const harness = hostHarness({ config: { downloadsDir: dir } });
    const { snapshot, page, lists, close } = await setup(harness);
    page.emit('download', fakeDownload('report.pdf', 'new-bytes'));
    await vi.waitFor(async () =>
      expect((await lists()).at(-1)).toEqual([expect.objectContaining({ fileName: 'report (1).pdf', state: 'completed', sizeBytes: 9 })]),
    );
    const latest = (await lists()).at(-1)!;
    expect(findTabDownload(snapshot.tabId, latest[0]!.id)?.path).toBe(join(dir, 'report (1).pdf'));
    await close();
  });

  it('lists the newest 20 and keeps every file on disk', async () => {
    const harness = hostHarness({ config: { downloadsDir: dir } });
    const { page, lists, close } = await setup(harness);
    for (let index = 0; index < 21; index++) page.emit('download', fakeDownload(`file-${index}.txt`));
    await vi.waitFor(async () => expect((await lists()).at(-1)!.every((item) => item.state === 'completed')).toBe(true));
    const latest = (await lists()).at(-1)!;
    expect(latest).toHaveLength(20);
    expect(latest[0]!.fileName).toBe('file-1.txt');
    expect(latest.at(-1)!.fileName).toBe('file-20.txt');
    expect(readdirSync(dir)).toHaveLength(21);
    await close();
  });

  it('saves bytes the host made as a completed download (PAN-6043 D-12)', async () => {
    const harness = hostHarness({ config: { downloadsDir: dir } });
    const { snapshot, lists, close } = await setup(harness);
    const host = await harness.host();
    const internals = { readConfig: () => ({ downloadsDir: dir }), now: Date.now } as unknown as BrowserHostInternals;
    await Effect.runPromise(host.withLiveTab(snapshot.tabId, (tab) => saveBufferAsDownload(tab, internals, 'Page.pdf', Buffer.from('%PDF'))));
    await vi.waitFor(async () =>
      expect((await lists()).at(-1)).toEqual([expect.objectContaining({ fileName: 'Page.pdf', state: 'completed', sizeBytes: 4, url: 'https://a.test/' })]),
    );
    expect(readFileSync(join(dir, 'Page.pdf'), 'utf8')).toBe('%PDF');
    await close();
  });

  it('cancels a download in progress and removes its reserved file', async () => {
    const harness = hostHarness({ config: { downloadsDir: dir } });
    const { snapshot, page, lists, close } = await setup(harness);
    page.emit('download', fakeDownload('big.iso', '', true));
    // Wait until the name is reserved, so the cancel also has a file to remove.
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['big.iso']));
    const [item] = (await lists()).at(-1)!;
    expect(item!.state).toBe('inProgress');
    expect(await cancelTabDownload(snapshot.tabId, item!.id)).toBe(true);
    await vi.waitFor(async () => expect((await lists()).at(-1)).toEqual([expect.objectContaining({ state: 'cancelled', error: null })]));
    expect(await cancelTabDownload(snapshot.tabId, item!.id)).toBe(false);
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
    await close();
  });
});
