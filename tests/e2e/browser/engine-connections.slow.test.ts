/**
 * PAN-8201: the connections the browser pane's Chromium opens by itself.
 *
 * Real Chromium, launched through `ServerBrowserContexts` with the navigation-policy PAC and
 * `--log-net-log`. The net log then names every host the engine asked for. Allowed are the local
 * test server, `ENGINE_OWN_HOSTS` and the encrypted DNS servers that the same log names for the
 * computer's own resolver. A host that is new here needs a line in `ENGINE_OWN_HOSTS` and in
 * configuration/network.mdx.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/engine-connections.slow.test.ts
 */
import { createECDH } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium, type BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createEngineLog, type EngineLog } from '../../../src/lib/browser/engine-log.js';
import { navigationPolicyArgs, type NavigationPolicyInput } from '../../../src/lib/browser/navigation-policy.js';
import { ServerBrowserContexts } from '../../../src/lib/browser/server-browser-contexts.js';

/** Hosts Chromium may contact by itself. Empty: see configuration/network.mdx. */
const ENGINE_OWN_HOSTS: readonly string[] = [];
const LOCAL_HOSTS: readonly string[] = ['127.0.0.1', 'localhost'];
/** Every host seen without the change came within 6 s of the launch. */
const IDLE_MS = 20_000;
/** The push subscription of a page is sent at once. */
const PUSH_SETTLE_MS = 10_000;

const OPEN_POLICY: NavigationPolicyInput = { trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork: 'all' };

interface NetLog {
  readonly constants: { readonly logEventTypes: Readonly<Record<string, number>> };
  readonly events: ReadonlyArray<{
    readonly type: number;
    readonly params?: {
      readonly url?: string;
      readonly host?: unknown;
      readonly doh_config?: { readonly servers?: ReadonlyArray<{ readonly template?: string }> };
    };
  }>;
}

/** The bare name of `https://name`, `name:port` or `name`. */
const hostName = (value: string): string => {
  if (value.includes('://')) return new URL(value).hostname.replace(/^\[|\]$/g, '');
  if (value.startsWith('[')) return value.slice(1, value.indexOf(']'));
  return value.split(':').length === 2 ? value.slice(0, value.indexOf(':')) : value;
};

/** The hosts the engine asked for, and the encrypted DNS servers of the computer's resolver. */
const readNetLog = (file: string) => {
  const log = JSON.parse(readFileSync(file, 'utf8')) as NetLog;
  const { URL_REQUEST_START_JOB, HOST_RESOLVER_MANAGER_JOB, DNS_CONFIG_CHANGED } = log.constants.logEventTypes;
  const hosts = new Set<string>();
  const encryptedDns = new Set<string>();
  for (const { type, params } of log.events) {
    if (type === URL_REQUEST_START_JOB && params?.url && /^(https?|wss?):/.test(params.url)) hosts.add(hostName(params.url));
    if (type === HOST_RESOLVER_MANAGER_JOB && typeof params?.host === 'string') hosts.add(hostName(params.host));
    if (type === DNS_CONFIG_CHANGED) {
      for (const { template } of params?.doh_config?.servers ?? []) {
        if (template) encryptedDns.add(new URL(template.replace(/\{.*$/, '')).hostname);
      }
    }
  }
  const allowed = new Set([...LOCAL_HOSTS, ...ENGINE_OWN_HOSTS, ...encryptedDns]);
  return { hosts: [...hosts], foreign: [...hosts].filter((host) => !allowed.has(host)).sort() };
};

const PAGE = '<!doctype html><title>engine connections</title><p>local</p>';

describe("the engine's own connections (PAN-8201)", () => {
  let home: string;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-8201-connections-'));
    server = createServer((request, response) => {
      const worker = request.url === '/sw.js';
      response.writeHead(200, { 'content-type': worker ? 'text/javascript' : 'text/html' });
      response.end(worker ? "self.addEventListener('install', () => self.skipWaiting());" : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });

  /** One pool for one browser process, so that each process writes its own net log. */
  const engine = (name: string, engineLog?: EngineLog) => {
    const netLog = join(home, `${name}.json`);
    const pool = new ServerBrowserContexts({
      profilesDir: join(home, name),
      executable: async () => chromium.executablePath(),
      sandbox: false,
      chrome: { version: '161.0.0.0', platform: process.platform },
      engineLog,
      policyArgs: async (options) => [...navigationPolicyArgs(OPEN_POLICY, options), `--log-net-log=${netLog}`],
    });
    return { pool, netLog };
  };

  /** A small MV3 extension with the `gcm` permission, whose code asks for no token. */
  const extension = () => {
    const directory = join(home, 'extension');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Probe',
        version: '1.0.0',
        permissions: ['gcm', 'storage'],
        background: { service_worker: 'worker.js' },
      }),
    );
    writeFileSync(join(directory, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => undefined);');
    return directory;
  };

  const loadExtension = async (context: BrowserContext) => {
    const session = await context.browser()!.newBrowserCDPSession();
    const send = session.send.bind(session) as (method: string, params: object) => Promise<{ id?: string }>;
    const loaded = await send('Extensions.loadUnpacked', { path: extension() });
    expect(loaded.id).toMatch(/^[a-p]{32}$/);
  };

  it('a blank tab contacts no host that is not on the list', async () => {
    const partitions = [
      { name: 'default', profileId: 'default' },
      { name: 'extension', profileId: 'p-8201', prepare: loadExtension },
      { name: 'agents', profileId: 'agents' },
      { name: 'shared', profileId: 'incognito' },
    ];
    const results = await Promise.all(
      partitions.map(async ({ name, profileId, prepare }) => {
        const { pool, netLog } = engine(name);
        try {
          const context = await pool.contextFor(profileId);
          await prepare?.(context);
          const page = await context.newPage();
          await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
          await page.goto(`http://127.0.0.1:${port}/`);
        } finally {
          // The net log is complete JSON only after the browser is closed.
          await pool.close();
        }
        return { name, ...readNetLog(netLog) };
      }),
    );
    for (const { name, hosts, foreign } of results) {
      expect(hosts, `${name}: the net log records the page load`).toContain('127.0.0.1');
      expect(foreign, `${name}: hosts that are not on the list`).toEqual([]);
    }
  }, 90_000);

  // D-6: pins the in-process shape of playwright-core that the engine log reads.
  it("writes the engine's own lines to the log file, for a partition and for the shared browser", async () => {
    const file = join(home, 'logs', 'browser-engine.log');
    const { pool } = engine('log', createEngineLog({ file: () => file, warn: () => undefined }));
    try {
      await pool.contextFor('default');
      await pool.contextFor('incognito');
      await vi.waitFor(() => {
        const text = readFileSync(file, 'utf8');
        expect(text).toMatch(/ \[default\] <launched> pid=\d+/);
        expect(text).toMatch(/ \[shared\] <launched> pid=\d+/);
      });
    } finally {
      await pool.close();
    }
  }, 60_000);

  // D-7: pins Playwright's exit lines, which tell a crash from a close that somebody asked for.
  it('prints one crash line when the engine is killed, and none when it is closed', async () => {
    const file = join(home, 'logs', 'crash.log');
    const warnings: string[] = [];
    const engineLog = createEngineLog({ file: () => file, warn: (message) => warnings.push(message) });
    const { pool } = engine('crash', engineLog);
    try {
      await pool.contextFor('default');
      await pool.contextFor('incognito');
      const pid = await vi.waitFor(() => {
        const found = / \[default\] <launched> pid=(\d+)/.exec(readFileSync(file, 'utf8'));
        expect(found).not.toBeNull();
        return Number(found![1]);
      });
      process.kill(pid, 'SIGKILL');
      await vi.waitFor(() => expect(warnings).toHaveLength(1), { timeout: 20_000 });
    } finally {
      await pool.close();
    }
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toMatch(/ \[shared\] \[pid=\d+\] <process did exit: exitCode=0/));
    expect(readFileSync(file, 'utf8')).toMatch(/ \[default\] \[pid=\d+\] <process did exit: exitCode=null, signal=SIGKILL>/);
    expect(warnings).toEqual([
      `[browser] The browser engine (default) stopped unexpectedly: signal SIGKILL. Its own messages are in ${file}.`,
    ]);
  }, 60_000);

  it('a site gets no push manager, keeps Notification, and no push service is contacted', async () => {
    const { pool, netLog } = engine('push');
    const origin = `http://localhost:${port}`;
    const ecdh = createECDH('prime256v1');
    const applicationServerKey = [...ecdh.generateKeys()];
    let seen: { pushManager: boolean; notification: string; permission: string } | undefined;
    try {
      const context = await pool.contextFor('default');
      await context.grantPermissions(['notifications'], { origin });
      const page = await context.newPage();
      await page.goto(`${origin}/`);
      seen = await page.evaluate(async (key) => {
        await navigator.serviceWorker.register('/sw.js');
        const registration = await navigator.serviceWorker.ready;
        const { pushManager } = registration as { pushManager?: PushManager };
        // A site with push would subscribe here, and Chromium would ask Google for it.
        void pushManager?.subscribe({ userVisibleOnly: true, applicationServerKey: new Uint8Array(key) }).catch(() => undefined);
        return { pushManager: pushManager !== undefined, notification: typeof Notification, permission: Notification.permission };
      }, applicationServerKey);
      await new Promise((resolve) => setTimeout(resolve, PUSH_SETTLE_MS));
    } finally {
      await pool.close();
    }
    const { hosts, foreign } = readNetLog(netLog);
    expect(hosts).toContain('localhost');
    expect(foreign).toEqual([]);
    expect(seen).toEqual({ pushManager: false, notification: 'function', permission: 'granted' });
  }, 90_000);
});
