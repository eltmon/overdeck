/**
 * CP-16B and CP-16C: user recordings in the real host (PAN-6052, WI-A5, WI-A6, PRD §8). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/user-recording.slow.test.ts
 *
 * Records 3 s of a page that repaints every animation frame at 30 and at 60 fps through
 * `startUserRecording`/`stopUserRecording` (the real encoder page, drain and part file), checks the
 * saved video is non-empty, and counts its frames with `ffprobe` when it is installed.
 *
 * Result (2026-12-07, chromium-1243, playwright-core 1.63.0, ffprobe 6.1.1): the encoder chose
 * `video/mp4` (avc1). 30 fps: 129 frames, 1.9 MB; 60 fps: 245 frames, 3.4 MB. 60 fps records about
 * twice the frames, so CP-16B needs no fallback; CP-16C (MediaRecorder in the helper page) holds.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { startUserRecording, stopUserRecording } from '../captures/user-recording.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import type { ServerTab } from '../host-types.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser, type ServerBrowserDeps } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const run = promisify(execFile);

const ANIMATED =
  '<!doctype html><title>Animated</title><body style="margin:0"><canvas id="c" width="1280" height="800"></canvas><script>' +
  "const c = document.getElementById('c').getContext('2d'); let n = 0;" +
  "const tick = () => { n += 1; c.fillStyle = 'hsl(' + (n * 7 % 360) + ',80%,50%)'; c.fillRect(0, 0, 1280, 800); c.fillStyle = '#000'; c.font = '120px sans-serif'; c.fillText(String(n), 100, 300); requestAnimationFrame(tick); };" +
  'requestAnimationFrame(tick);</script>';

async function frameCount(path: string): Promise<number | null> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', path]);
    const count = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

describe('user recordings in the real host (PAN-6052, CP-16B, CP-16C)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let server: Server;
  let base: string;

  const deps = (): ServerBrowserDeps => {
    const config = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    return defaultServerBrowserDeps({
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      navigationPolicy: async () => ({ trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork: 'loopback' }),
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6052-rec-slow-'));
    process.env.OVERDECK_HOME = home;
    server = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'text/html' }).end(ANIMATED));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await stopServerBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('records a non-empty video at 30 and 60 fps', async () => {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps())).pipe(Layer.provide(tabManagerLayer)))),
    );
    const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-6052' }, url: `${base}/`, force: true }));
    const tab = await Effect.runPromise(host.withLiveTab(snapshot.tabId, async (live: ServerTab) => live));
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    const results: Record<number, { bytes: number; frames: number | null; mimeType: string }> = {};
    for (const frameRate of [30, 60] as const) {
      await startUserRecording(tab, { keyStyle: 'pc' }, {
        home,
        now: Date.now,
        settings: () => ({ frameRate, showInput: true, retentionDays: 30 }),
        protect: async (tabId) => Effect.runPromise(host.protect(tabId, 'recording')),
      });
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const { capture } = await stopUserRecording(tab);
      const bytes = (await stat(capture.path)).size;
      results[frameRate] = { bytes, frames: await frameCount(capture.path), mimeType: capture.mimeType };
      expect(bytes).toBeGreaterThan(0);
      expect(capture.sizeBytes).toBe(bytes);
      expect(capture.name).toMatch(/^browser-recording-127-0-0-1-\d+-\d{8}T\d{6}Z-[0-9a-f]{8}\.(webm|mp4)$/);
    }
    process.stderr.write(`[CP-16B] ${JSON.stringify(results)}\n`);
  }, 120_000);
});
