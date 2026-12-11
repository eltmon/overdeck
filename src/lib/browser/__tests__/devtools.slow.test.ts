/**
 * PAN-6049 (WI-10, CP-7 result): docked DevTools against Playwright's real Chromium. Pins the
 * relay's use of Playwright internals (D-4) and the composed path — the engine's frontend read
 * through a reader page, served with the storage shim, loaded in the dock's sandboxed iframe, and
 * relayed over the pipe — to the installed playwright-core and Chromium. Run with
 * VITEST_INCLUDE_SLOW=1 after `pan browser setup`.
 */
import * as NodeFS from 'node:fs';
import * as NodeHttp from 'node:http';
import type * as NodeNet from 'node:net';
import * as NodeOS from 'node:os';
import * as NodePath from 'node:path';

import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { createDevToolsFrontend, frontendHeaders, injectStorageShim, type DevToolsFrontend } from '../devtools-frontend.js';
import { openDevToolsRelay, resolveRawSession, type DevToolsRelay } from '../devtools-relay.js';
import { applyZoom } from '../site-display.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';

/** The dock's iframe sandbox (BrowserDevToolsDock.tsx DEVTOOLS_FRAME_SANDBOX). */
const DOCK_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-modals allow-downloads';

const launch = () => chromium.launch({ headless: true, channel: 'chromium', chromiumSandbox: false });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 30_000);

const tempDir = (prefix: string) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

/** All text in the frame, open shadow roots included (the DevTools UI lives in shadow roots). */
const frameText = (frame: Frame) =>
  frame.evaluate(() => {
    const texts: string[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const element of Array.from(root.querySelectorAll('*'))) {
        if (element.shadowRoot) walk(element.shadowRoot);
      }
      texts.push((root instanceof Document ? root.documentElement.textContent : root.textContent) ?? '');
    };
    walk(document);
    return texts.join('\n');
  });

/** Text of the selected Elements tree items, open shadow roots included. */
const selectedTreeItems = (frame: Frame) =>
  frame.evaluate(() => {
    const out: string[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const element of Array.from(root.querySelectorAll('*'))) {
        if (element.getAttribute('role') === 'treeitem' && element.getAttribute('aria-selected') === 'true') out.push(element.textContent ?? '');
        if (element.shadowRoot) walk(element.shadowRoot);
      }
    };
    walk(document);
    return out;
  });

const until = async <A>(read: () => Promise<A>, ok: (value: A) => boolean, ms: number): Promise<A> => {
  const deadline = Date.now() + ms;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    value = await read();
  }
  return value;
};

interface Composite {
  readonly port: number;
  readonly target: Page;
  readonly host: Page;
  readonly frame: () => Frame;
  /** CDP methods the relay sent to the frontend, in order. */
  readonly relayed: string[];
  readonly relays: DevToolsRelay[];
}

/**
 * A Node server that serves the frontend like the asset route and relays like the socket route,
 * a target page, and a host page that loads the frontend in the dock's iframe. `onRelay` runs as
 * soon as a relay opens, before the frontend's first message is handled.
 */
async function composite(options: { readonly targetHtml: string; readonly onRelay?: (relay: DevToolsRelay, target: Page) => Promise<void> | void }): Promise<Composite> {
  const browser: Browser = await launch();
  cleanups.push(() => browser.close());
  const readerContext = await browser.newContext({ javaScriptEnabled: false });
  const frontend: DevToolsFrontend = createDevToolsFrontend({ cacheDir: tempDir('overdeck-devtools-cache-'), readerPage: () => readerContext.newPage() });
  const target = await (await browser.newContext()).newPage();
  const relayed: string[] = [];
  const relays: DevToolsRelay[] = [];

  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      const url = request.url ?? '/';
      if (url.startsWith('/target')) return response.writeHead(200, { 'content-type': 'text/html' }).end(options.targetHtml);
      if (url.startsWith('/child')) return response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><p>child</p>');
      const match = /^\/api\/browser\/devtools\/([^/]+)\/([^?]+)/.exec(url);
      if (!match) return response.writeHead(404).end();
      const asset = await frontend.asset(match[1]!, decodeURIComponent(match[2]!));
      if (!asset) return response.writeHead(404).end();
      const path = decodeURIComponent(match[2]!);
      const body = path === 'devtools_app.html' ? Buffer.from(injectStorageShim(Buffer.from(asset.body).toString('utf8'))) : asset.body;
      response.writeHead(200, frontendHeaders(path)).end(body);
    })();
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, (ws) => {
      // Held until the relay is open (and `onRelay` ran), so no frontend message is lost.
      const held: string[] = [];
      let live: DevToolsRelay | null = null;
      ws.on('message', (data) => {
        if (live) live.handleClientText(String(data));
        else held.push(String(data));
      });
      void (async () => {
        const opened = await openDevToolsRelay({
          page: target,
          send: (text) => {
            const method = (JSON.parse(text) as { method?: string }).method;
            if (method) relayed.push(method);
            ws.send(text);
          },
          onClosed: () => ws.close(4410),
        });
        if ('unsupported' in opened) return ws.close(4501);
        relays.push(opened);
        ws.on('close', () => void opened.close());
        await options.onRelay?.(opened, target);
        live = opened;
        for (const text of held.splice(0)) opened.handleClientText(text);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    // Upgraded sockets are not HTTP connections: server.close would wait for them.
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as NodeNet.AddressInfo).port;
  await target.goto(`http://127.0.0.1:${port}/target`);

  const entry = await frontend.ensureEntry();
  if (!('revision' in entry)) throw new Error('the engine has no bundled DevTools frontend');
  const result = { frontendPath: `/api/browser/devtools/${entry.revision}/devtools_app.html`, socketPath: '/ws/browser-devtools?tabId=t' };
  // Built like the dock's devToolsFrameUrl.
  const src = `${result.frontendPath}?ws=${encodeURIComponent(`127.0.0.1:${port}${result.socketPath}`)}`;
  const host = await (await browser.newContext()).newPage();
  await host.goto(`http://127.0.0.1:${port}/target?host`);
  await host.evaluate(
    ({ src, sandbox }) => {
      localStorage.setItem('conv-draft:a', 'draft');
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', sandbox);
      frame.style.width = '1000px';
      frame.style.height = '700px';
      frame.src = src;
      document.body.append(frame);
    },
    { src, sandbox: DOCK_SANDBOX },
  );
  const frame = () => {
    const found = host.frames().find((candidate) => candidate.url().includes('devtools_app.html'));
    if (!found) throw new Error('DevTools frame not found');
    return found;
  };
  await until(async () => host.frames().some((candidate) => candidate.url().includes('devtools_app.html')), Boolean, 10_000);
  return { port, target, host, frame, relayed, relays };
}

describe('docked DevTools against real Chromium (PAN-6049)', () => {
  it("finds Playwright's in-process session for the relay on this playwright-core", async () => {
    const directory = tempDir('overdeck-devtools-raw-');
    const context = await chromium.launchPersistentContext(NodePath.join(directory, 'profile'), {
      headless: true,
      channel: 'chromium',
      chromiumSandbox: false,
    });
    cleanups.push(() => context.close());
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    expect(resolveRawSession(context, cdp)).not.toBeNull();
    await cdp.detach();
  }, 60_000);

  it('reads the entry page and a script through a JavaScript-disabled scratch page', async () => {
    const pool = new ServerBrowserContexts({
      profilesDir: tempDir('overdeck-devtools-profiles-'),
      executable: async () => chromium.executablePath(),
      env: process.env,
      sandbox: false,
      chrome: { version: '', platform: process.platform },
    });
    cleanups.push(() => pool.close());
    const frontend = createDevToolsFrontend({ cacheDir: tempDir('overdeck-devtools-cache-'), readerPage: () => pool.scratchPage({ javaScriptEnabled: false }) });
    const entry = await frontend.ensureEntry();
    if (!('revision' in entry)) throw new Error('no bundled frontend');
    expect(entry.revision).toMatch(/^[0-9a-f]{7,64}$/);
    const html = Buffer.from((await frontend.asset(entry.revision, 'devtools_app.html'))!.body).toString('utf8');
    const script = /src="([^"]+\.js)"/.exec(html)?.[1];
    expect(script).toBeDefined();
    const js = await frontend.asset(entry.revision, script!.replace(/^\.\//, ''));
    expect(js?.contentType).toBe('text/javascript; charset=utf-8');
    expect(js!.body.byteLength).toBeGreaterThan(0);
  }, 60_000);

  it('renders the target in the dock-equivalent frame, keeps dashboard storage and constructs module workers', async () => {
    const { host, frame } = await composite({ targetHtml: '<!doctype html><h1>Target heading</h1>' });
    const text = await until(() => frameText(frame()), (value) => value.includes('Target heading'), 15_000);
    expect(text).toContain('Target heading');
    await frame().evaluate(() => {
      localStorage.clear();
    });
    expect(await host.evaluate(() => localStorage.getItem('conv-draft:a'))).toBe('draft');
    await expect(
      frame().evaluate(() => {
        new Worker(new URL('entrypoints/formatter_worker/formatter_worker.js', location.href), { type: 'module' });
        return true;
      }),
    ).resolves.toBe(true);
  }, 60_000);

  it('lets a cross-site iframe added after DevTools attached run', async () => {
    const { port, target, frame, relayed } = await composite({ targetHtml: '<!doctype html><h1>Target heading</h1>' });
    await until(() => frameText(frame()), (value) => value.includes('Target heading'), 15_000);
    await target.evaluate((src) => {
      const child = document.createElement('iframe');
      child.src = src;
      document.body.append(child);
    }, `http://localhost:${port}/child`);
    const child = await until(async () => target.frames().find((candidate) => candidate.url().includes('/child')) ?? null, Boolean, 5_000);
    expect(child).not.toBeNull();
    const started = Date.now();
    expect(await child!.evaluate(() => 1 + 1)).toBe(2);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(relayed).toContain('Target.attachedToTarget');
  }, 60_000);

  it('resumes a page paused at debugger; when the frontend closes', async () => {
    const { host, target, frame, relayed } = await composite({
      targetHtml: '<!doctype html><h1>Target heading</h1><script>window.work = () => { debugger; return 42 }</script>',
    });
    await until(() => frameText(frame()), (value) => value.includes('Target heading'), 15_000);
    let settled = false;
    const pending = target.evaluate(() => (window as unknown as { work(): number }).work()).finally(() => {
      settled = true;
    });
    await until(async () => relayed.includes('Debugger.paused'), Boolean, 10_000);
    expect(relayed).toContain('Debugger.paused');
    expect(settled).toBe(false);
    const closedAt = Date.now();
    await host.close();
    expect(await pending).toBe(42);
    expect(Date.now() - closedAt).toBeLessThan(5_000);
  }, 60_000);

  it('selects the button for an Inspect requested before readiness at 150 % zoom', async () => {
    const { frame } = await composite({
      targetHtml:
        '<!doctype html><body style="margin:0"><p style="height:300px">spacer</p><button id="inspect-me" style="width:120px;height:40px">Press</button></body>',
      onRelay: async (relay, target) => {
        const cdp = await target.context().newCDPSession(target);
        await applyZoom({ page: target, cdp, zoomFactor: 1 } as unknown as Parameters<typeof applyZoom>[0], 150);
        const point = await target.evaluate(() => {
          const rect = document.getElementById('inspect-me')!.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        });
        const { backendNodeId } = (await cdp.send('DOM.getNodeForLocation', { ...point, includeUserAgentShadowDOM: false, ignorePointerEventsNone: true })) as {
          backendNodeId: number;
        };
        relay.inspect(backendNodeId);
      },
    });
    const selected = await until(() => selectedTreeItems(frame()), (items) => items.some((item) => item.includes('inspect-me')), 10_000);
    expect(selected.some((item) => item.includes('inspect-me'))).toBe(true);
  }, 60_000);
});
