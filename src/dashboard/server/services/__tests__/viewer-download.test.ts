/** PAN-8319 WI-3: the viewer's download comes after the parts of the first answer. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8319-download-'));
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', ROOT);

const { createEngineInstaller } = await import('../../../../lib/browser/engine-installer.js');
const { resetStartHoldForTests, beginStartHold } = await import('../../../../lib/network/start-hold.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { writeHomeViewChoice } = await import('../../../../lib/overdeck/home-view.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createKeptConversation } = await import('../../../../lib/overdeck/kept-start.js');
const viewer = await import('../viewer-download.js');

const row = (name: string) => ({ name, tmuxSession: name, cwd: ROOT, harness: 'claude-code' as const });
const waiting = (name = 'first') => createKeptConversation(row(name), 'A game', true);
/** What the driver does before it says that a conversation has started. */
const finish = (name = 'first') =>
  void getOverdeckDatabase().prepare('UPDATE conversations SET awaiting_start = NULL WHERE name = ?').run(name);

/** The real installer without an engine; `runSetup` is the download. */
function setUp(options: { uid?: number; env?: Record<string, string> } = {}) {
  let done: () => void = () => undefined;
  const runSetup = vi.fn(() => new Promise<{ exitCode: number; needsRoot: boolean }>((resolve) => { done = () => resolve({ exitCode: 0, needsRoot: false }); }));
  const installer = createEngineInstaller({
    resolve: async () => ({ ok: false, reason: 'engine_not_installed', message: 'missing', fixCommand: null }),
    runSetup: runSetup as never,
    writeRecord: async () => undefined,
    now: Date.now,
    uid: options.uid ?? 1000,
    env: options.env ?? {},
    warn: () => undefined,
  });
  return { installer, runSetup, done: () => done() };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  rmSync(join(ROOT, 'overdeck-home'), { recursive: true, force: true });
  viewer._resetViewerDownloadForTests();
  resetStartHoldForTests();
});
afterEach(() => {
  resetStartHoldForTests();
  closeOverdeckDatabase();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('at the boot of the desktop app', () => {
  it('waits in the simple view while nothing was answered, also with a message that waits', async () => {
    const { installer, runSetup } = setUp();
    await viewer.downloadViewerAtDesktopBoot(installer);
    waiting();
    await viewer.downloadViewerAtDesktopBoot(installer);
    expect(runSetup).not.toHaveBeenCalled();
    expect(viewer.viewerDownloadComes()).toBe(false);
  });

  it('keeps the browser out of the own "pan sync" for as long', async () => {
    expect(await viewer.viewerSyncEnv()).toEqual({ OVERDECK_BROWSER_SYNC_WAITS: '1' });
    waiting();
    expect(await viewer.viewerSyncEnv()).toEqual({ OVERDECK_BROWSER_SYNC_WAITS: '1' });
    finish();
    expect(await viewer.viewerSyncEnv()).toEqual({});
  });

  it.each([
    ['a person chose the full view', () => writeHomeViewChoice('everything')],
    ['there is a conversation from elsewhere', () => createConversation(row('outside'))],
    ['a conversation from the simple view has started before', () => { waiting(); finish(); }],
    ['a conversation was answered', () => { waiting(); getOverdeckDatabase().exec('UPDATE conversations SET total_tokens = 5'); }],
  ])('downloads at once when %s', async (_what, arrange) => {
    await arrange();
    const { installer, runSetup } = setUp();
    await viewer.downloadViewerAtDesktopBoot(installer);
    expect(runSetup).toHaveBeenCalledTimes(1);
  });
});

describe('after a start', () => {
  it('downloads once for two conversations from the simple view, and not for another one', async () => {
    const { installer, runSetup } = setUp();
    createConversation(row('outside'));
    viewer.downloadViewerAfterStart('outside', installer);
    await settle();
    expect(runSetup).not.toHaveBeenCalled();
    for (const name of ['first', 'second']) {
      waiting(name);
      finish(name);
      viewer.downloadViewerAfterStart(name, installer);
    }
    await settle();
    expect(runSetup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['as root', { uid: 0 }],
    ['with OVERDECK_PUBLIC_LINK_ONLY=1', { env: { OVERDECK_PUBLIC_LINK_ONLY: '1' } }],
  ])('does not download %s', async (_what, options) => {
    waiting();
    const { installer, runSetup } = setUp(options);
    viewer.downloadViewerAfterStart('first', installer);
    await settle();
    expect(runSetup).not.toHaveBeenCalled();
  });

  it('is held on a connection that costs money', async () => {
    beginStartHold('This connection costs money');
    waiting();
    const { installer, runSetup } = setUp();
    viewer.downloadViewerAfterStart('first', installer);
    await settle();
    expect(runSetup).not.toHaveBeenCalled();
    expect(installer.state()).toEqual({ _tag: 'Idle' });
  });
});
