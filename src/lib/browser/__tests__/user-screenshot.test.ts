import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserAgentError } from '../agent-refs.js';
import { captureName, capturesDir, writeCapture } from '../captures/capture-store.js';
import { SCREENSHOT_TIMEOUT_MS, takeUserScreenshot, type UserScreenshotDeps } from '../captures/user-screenshot.js';
import { documentUrlOf, mintDocumentGrant, revokeAllDocumentGrants } from '../documents/document-grants.js';
import type { ServerTab } from '../host-types.js';

// PAN-6052 (P16) WI-A4: a person's screenshot (D-4) with a fake tab and injected capture functions.

const NOW = Date.parse('2026-12-06T10:15:00Z');
const PNG = Buffer.from('fake-png');

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6052-shot-'));
});

afterEach(async () => {
  vi.useRealTimers();
  revokeAllDocumentGrants();
  await rm(home, { recursive: true, force: true });
});

const fakeTab = (url: string, extra: Partial<{ design: { active: boolean }; closing: boolean }> = {}) =>
  ({
    page: { url: () => url, isClosed: () => false },
    cdp: {},
    design: extra.design ?? null,
    closing: extra.closing ?? false,
  }) as unknown as ServerTab;

const deps = (extra: Partial<UserScreenshotDeps> = {}): UserScreenshotDeps & { calls: string[] } => {
  const calls: string[] = [];
  return {
    home,
    now: () => NOW,
    retentionDays: 30,
    paint: vi.fn(async () => void calls.push('paint')),
    captureViewport: vi.fn(async () => {
      calls.push('capture');
      return PNG.toString('base64');
    }),
    captureDesignViewport: vi.fn(async () => {
      calls.push('design');
      return { png: PNG, width: 1, height: 1, bytes: PNG.length };
    }),
    ...extra,
    calls,
  };
};

describe('takeUserScreenshot', () => {
  it('paints, captures and writes a PNG named after the page host', async () => {
    const d = deps();
    const capture = await takeUserScreenshot(fakeTab('http://localhost:5173/x'), d);
    expect(d.calls).toEqual(['paint', 'capture']);
    expect(d.captureViewport).toHaveBeenCalledWith({}, { format: 'png', timeoutMs: SCREENSHOT_TIMEOUT_MS });
    expect(capture).toMatchObject({ kind: 'screenshot', mimeType: 'image/png', sizeBytes: PNG.length, pageUrl: 'http://localhost:5173/x' });
    expect(capture.name).toMatch(/^browser-screenshot-localhost-5173-20261206T101500Z-[0-9a-f]{8}\.png$/);
    expect(await readFile(capture.path)).toEqual(PNG);
  });

  it('still captures when the paint probe fails', async () => {
    const d = deps({ paint: vi.fn(async () => Promise.reject(new Error('no world'))) });
    await expect(takeUserScreenshot(fakeTab('https://example.com/'), d)).resolves.toMatchObject({ kind: 'screenshot' });
    expect(d.captureViewport).toHaveBeenCalled();
  });

  it('uses the clean design capture while Design Mode is active', async () => {
    const d = deps();
    await takeUserScreenshot(fakeTab('https://example.com/', { design: { active: true } }), d);
    expect(d.captureDesignViewport).toHaveBeenCalled();
    expect(d.captureViewport).not.toHaveBeenCalled();
  });

  it('names a document page after its file and records its file address', async () => {
    await writeFile(join(home, 'Report.Final.html'), '<p>x</p>');
    const url = documentUrlOf(await mintDocumentGrant(join(home, 'Report.Final.html')));
    const capture = await takeUserScreenshot(fakeTab(url), deps());
    expect(capture.name).toMatch(/^browser-screenshot-report-final-2026/);
    expect(capture.pageUrl).toMatch(/^file:\/\/\/.*Report\.Final\.html$/);
  });

  it('rejects with capture_timeout when the capture never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const d = deps({ captureViewport: vi.fn(() => new Promise<string>(() => undefined)) });
    const taking = expect(takeUserScreenshot(fakeTab('https://example.com/'), d)).rejects.toMatchObject({ code: 'capture_timeout' });
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
    await taking;
  });

  it('maps the P6 timeout and other failures to the capture codes', async () => {
    const timeout = deps({ captureViewport: vi.fn(async () => Promise.reject(new BrowserAgentError('browser_timeout', 'slow'))) });
    await expect(takeUserScreenshot(fakeTab('https://example.com/'), timeout)).rejects.toMatchObject({ code: 'capture_timeout' });
    const failed = deps({ captureViewport: vi.fn(async () => Promise.reject(new Error('Target closed'))) });
    await expect(takeUserScreenshot(fakeTab('https://example.com/'), failed)).rejects.toMatchObject({
      code: 'capture_failed',
      message: 'The screenshot failed: Target closed.',
    });
    await expect(takeUserScreenshot(fakeTab('https://example.com/', { closing: true }), deps())).rejects.toMatchObject({ code: 'tab_not_live' });
  });

  it('runs retention before writing', async () => {
    const old = await writeCapture(home, captureName('screenshot', 'old', NOW, 'png'), new Uint8Array([1]));
    const when = new Date(NOW - 31 * 24 * 60 * 60 * 1000);
    await utimes(old.path, when, when);
    const capture = await takeUserScreenshot(fakeTab('https://example.com/'), deps());
    expect(await readdir(await capturesDir(home))).toEqual([capture.name]);
  });
});
