import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRINT_BINDING, PRINT_COOLDOWN_MS, blockedPrints, printShimSource } from '../tab-print.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6043 WI-12 (D-12): window.print() is refused on an agent-led tab, ignored on a tab nobody
// controls, and saved as a PDF download on a tab a person controls.

let dir: string;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6043-print-'));
  clock = 1_000_000;
});

afterEach(async () => {
  await stopServerBrowser();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'Report');
  await settle();
  const pdf = vi.fn(async () => Buffer.from('%PDF-1.7 printed'));
  Object.assign(page, { pdf });
  const cdp = harness.context.cdps.get(page)!;
  const print = async () => {
    cdp.emit('Runtime.bindingCalled', { name: PRINT_BINDING, payload: '', executionContextId: 1 });
    await settle();
  };
  const tab = () => Effect.runPromise(host.withLiveTab(snapshot.tabId, async (live) => live));
  const scope = await Effect.runPromise(Scope.make());
  const attach = () =>
    Effect.runPromise(
      host.attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
  return { host, snapshot, cdp, pdf, print, tab, attach, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

const harness = () => hostHarness({ config: { downloadsDir: dir }, deps: { now: () => clock } });

describe('tab print', () => {
  it('adds a hidden binding and a new-document shim that replaces window.print', async () => {
    const { cdp } = await setup(harness());
    expect(cdp.sent).toContainEqual({ method: 'Runtime.addBinding', params: { name: PRINT_BINDING } });
    expect(cdp.sent).toContainEqual({ method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: printShimSource(PRINT_BINDING), runImmediately: true } });
    expect(PRINT_BINDING).toMatch(/^__overdeck_print_[0-9a-f]{12}$/);
    expect(printShimSource(PRINT_BINDING)).toContain(`delete globalThis[${JSON.stringify(PRINT_BINDING)}]`);
  });

  it('counts a print on an agent-led tab and renders nothing', async () => {
    const { host, snapshot, pdf, print, tab } = await setup(harness());
    await Effect.runPromise(host.claimForAgent(snapshot.tabId, { agentId: 'agent-1', label: 'Agent' }));
    await print();
    expect(blockedPrints(await tab())).toBe(1);
    expect(pdf).not.toHaveBeenCalled();
  });

  it('ignores a print on a tab nobody controls', async () => {
    const { pdf, print, tab } = await setup(harness());
    await print();
    expect(blockedPrints(await tab())).toBe(0);
    expect(pdf).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('saves a PDF download when a person controls the tab, at most once per 10 s', async () => {
    const { pdf, print, attach, close } = await setup(harness());
    await attach();
    await settle();
    await print();
    // The name is reserved (an empty file) before the bytes land.
    await vi.waitFor(() => expect(readFileSync(join(dir, 'Report.pdf'), 'utf8')).toBe('%PDF-1.7 printed'));
    expect(readdirSync(dir)).toEqual(['Report.pdf']);
    expect(pdf).toHaveBeenCalledTimes(1);
    expect(pdf).toHaveBeenCalledWith({ printBackground: true });

    clock += PRINT_COOLDOWN_MS - 1;
    await print();
    expect(pdf).toHaveBeenCalledTimes(1);
    clock += 1;
    await print();
    await vi.waitFor(() => expect(readdirSync(dir).sort()).toEqual(['Report (1).pdf', 'Report.pdf']));
    expect(pdf).toHaveBeenCalledTimes(2);
    await close();
  });
});
