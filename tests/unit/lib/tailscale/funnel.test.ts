/** PAN-8471: the public address on port 8443. A fake Tailscale keeps the ServeConfig; no test runs the real one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runTailscale, TAILSCALE_WRITE_TIMEOUT_MS, type TailscaleCli, type TailscaleRunResult } from '../../../../src/lib/tailscale/cli.js';
import { closeFunnel, openFunnel, readFunnelStatus, unpublishFunnel, type FunnelDeps } from '../../../../src/lib/tailscale/funnel.js';
import { TAILSCALE_ADMIN_DNS_URL } from '../../../../src/lib/tailscale/serve.js';
import type { TailscaleState } from '../../../../src/lib/tailscale/state.js';

const HOST = 'desk.tailnet.ts.net';
const KEY = `${HOST}:8443`;
const CLI: TailscaleCli = { bin: '/usr/bin/tailscale', mode: 'system', baseArgs: [] };
const BOTS = ['/mcp', '/.well-known', '/oauth'];
const on = (mount: string) => `funnel --bg --https=8443 --set-path=${mount} http://127.0.0.1:4000${mount}`;
const off = (mount: string) => `funnel --https=8443 --set-path=${mount} off`;
const result = (fields: Partial<TailscaleRunResult> = {}): TailscaleRunResult => ({ ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...fields });
const failed = (stderr: string) => result({ ok: false, code: 1, stderr });

let handlers: Record<string, Record<string, string>>;
let funnel: boolean;
let extra: Record<string, unknown>;
let enabled: boolean;
let relay: boolean;
let state: TailscaleState;
/** Every write, in order: commands, the saved origin and the switch. */
let writes: string[];
/** Commands that answer something else than success. */
let answers: Record<string, TailscaleRunResult>;
let config: () => string;
let deps: FunnelDeps;

beforeEach(() => {
  handlers = {};
  funnel = false;
  extra = {};
  enabled = false;
  relay = false;
  writes = [];
  answers = {};
  state = {
    installed: true, cli: CLI, mode: 'system', version: '1.104.4', daemonRunning: true, statusError: null, backendState: 'Running', authUrl: null,
    magicDnsName: HOST, serveUrl: `https://${HOST}`, hostName: 'desk', ipv4: [], loginName: null, magicDnsEnabled: true, httpsEnabled: true,
    tailnetName: null, operator: 'self', serve: { proxiesDashboard: false, otherHandlerOn443: false, funnelOn443: false }, peers: [], port: 4000,
    requireTokenMint: false, nextStep: 'ready',
  };
  config = () => JSON.stringify({
    TCP: { 443: { HTTPS: true }, ...(Object.keys(handlers).length > 0 ? { 8443: { HTTPS: true } } : {}) },
    Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:4000' } } }, [KEY]: { Handlers: handlers } },
    ...(funnel ? { AllowFunnel: { [KEY]: true } } : {}),
    ...extra,
  });
  deps = {
    readState: async () => state,
    run: async (_cli, args) => {
      const command = args.join(' ');
      if (command === 'serve status --json') return result({ stdout: config() });
      writes.push(command);
      if (answers[command]) return answers[command];
      const mount = args.find((arg) => arg.startsWith('--set-path='))!.slice('--set-path='.length);
      if (args.at(-1) !== 'off') {
        handlers[mount] = { Proxy: args.at(-1)! };
        funnel = true;
      } else if (handlers[mount]) {
        delete handlers[mount];
        funnel = Object.keys(handlers).length > 0;
      } else {
        return failed('error: failed to remove web serve: handler does not exist');
      }
      return result();
    },
    addTrustedOrigin: async (origin) => {
      writes.push(`trust ${origin}`);
      return { ok: true, origin, added: true };
    },
    savePublicMcp: async (next) => {
      writes.push(`switch ${next ? 'on' : 'off'}`);
      enabled = next;
    },
    isPublicMcpEnabled: () => enabled,
    isRelayEnabled: () => relay,
    port: () => 4000,
  };
});
afterEach(() => vi.useRealTimers());

const TRUST = `trust https://${HOST}`;
const surfaces = async () => (await readFunnelStatus(deps)).surfaces;
function publish(...mounts: string[]) {
  for (const mount of mounts) handlers[mount] = { Proxy: `http://127.0.0.1:4000${mount}` };
  funnel = true;
}

describe('openFunnel (PAN-8471)', () => {
  it('opens bots: the address, each path, and the switch last', async () => {
    expect(await openFunnel('bots', deps)).toEqual({
      ok: true, changed: true, status: { host: HOST, surfaces: { bots: 'open', triggers: 'closed' }, foreign: null, problem: null },
    });
    expect(writes).toEqual([TRUST, ...BOTS.map(on), 'switch on']);
  });

  it('opens triggers without the switch, beside bots, and a second time changes nothing', async () => {
    await openFunnel('bots', deps);
    writes.length = 0;
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: true, changed: true, status: { surfaces: { bots: 'open', triggers: 'open' } } });
    expect(writes).toEqual([TRUST, on('/hooks')]);
    writes.length = 0;
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: true, changed: false });
    expect(await openFunnel('bots', deps)).toMatchObject({ ok: true, changed: false });
    expect(writes).toEqual([TRUST, TRUST]);
  });

  it('finishes an address that is open in part', async () => {
    publish('/mcp');
    expect(await surfaces()).toEqual({ bots: 'partly', triggers: 'closed' });
    expect(await openFunnel('bots', deps)).toMatchObject({ ok: true, changed: true });
    expect(writes).toEqual([TRUST, on('/.well-known'), on('/oauth'), 'switch on']);
  });

  it('publishes a path that only the tailnet could reach', async () => {
    publish('/hooks');
    funnel = false;
    expect(await surfaces()).toMatchObject({ triggers: 'partly' });
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: true, changed: true, status: { surfaces: { triggers: 'open' } } });
  });

  it.each<[string, () => void, string]>([
    ['another program', () => { handlers['/files'] = { Path: '/srv/files' }; }, '/srv/files at /files'],
    ['another port behind /hooks', () => { handlers['/hooks'] = { Proxy: 'http://127.0.0.1:5000/hooks' }; }, 'http://127.0.0.1:5000/hooks at /hooks'],
    ['a command that still runs in a terminal', () => {
      extra = { Foreground: { s1: { Web: { [KEY]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } } } };
    }, 'http://127.0.0.1:3000 at /'],
    ['a TCP forward', () => { extra = { TCP: { 8443: { TCPForward: '127.0.0.1:22' } } }; }, 'a TCP forward to 127.0.0.1:22'],
  ])('refuses beside %s and names it, without a command', async (_, arrange, name) => {
    arrange();
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: false, reason: 'foreign-handler', message: expect.stringContaining(`port 8443: ${name}.`) });
    expect(await readFunnelStatus(deps)).toMatchObject({ foreign: name, problem: 'foreign-handler', surfaces: { triggers: 'closed' } });
    expect(writes).toEqual([]);
  });

  it.each<[string, Partial<TailscaleState>, object]>([
    ['not-running', { cli: null }, {}],
    ['not-running', { backendState: 'Stopped' }, {}],
    ['https-disabled', { httpsEnabled: false }, { adminUrl: TAILSCALE_ADMIN_DNS_URL }],
    ['https-disabled', { magicDnsEnabled: false }, { adminUrl: TAILSCALE_ADMIN_DNS_URL }],
    ['old-version', { version: '1.50.1' }, {}],
  ])('refuses when Tailscale is not ready: %s', async (reason, change, more) => {
    state = { ...state, ...change };
    expect(await openFunnel('bots', deps)).toMatchObject({ ok: false, reason, ...more });
    expect((await readFunnelStatus(deps)).problem).toBe(reason);
    expect(writes).toEqual([]);
  });

  it('refuses when the answer of Tailscale is no JSON', async () => {
    config = () => 'not json';
    expect(await openFunnel('bots', deps)).toMatchObject({ ok: false, reason: 'unreadable' });
    expect(writes).toEqual([]);
    config = () => 'null';
    expect(await readFunnelStatus(deps)).toMatchObject({ problem: null, surfaces: { bots: 'closed' } });
  });

  it('takes back its own paths when a later one fails', async () => {
    publish('/mcp', '/hooks');
    answers[on('/oauth')] = failed('error: something broke\nusage: …');
    expect(await openFunnel('bots', deps)).toEqual({ ok: false, reason: 'failed', message: 'Tailscale failed: error: something broke' });
    expect(Object.keys(handlers)).toEqual(['/mcp', '/hooks']);
    expect(writes.at(-1)).toBe(off('/.well-known'));
    expect(enabled).toBe(false);
  });

  it('takes back every path when the switch cannot be saved', async () => {
    deps.savePublicMcp = async () => { throw new Error('read-only file'); };
    expect(await openFunnel('bots', deps)).toEqual({ ok: false, reason: 'failed', message: 'Could not save the setting: read-only file' });
    expect(handlers).toEqual({});
  });

  it('says which paths it could not take back', async () => {
    answers[on('/oauth')] = failed('boom');
    answers[off('/mcp')] = failed('boom');
    expect(await openFunnel('bots', deps)).toMatchObject({ message: 'Tailscale failed: boom. These paths are still published: /mcp.' });
  });

  it('runs no command when the address cannot be trusted', async () => {
    deps.addTrustedOrigin = async () => { throw new Error('trusted-origins.json is invalid'); };
    expect(await openFunnel('bots', deps)).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('trusted-origins.json is invalid') });
    expect(writes).toEqual([]);
  });

  it('is open only when Tailscale says so afterwards', async () => {
    answers[on('/hooks')] = result();
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('does not publish every path') });
  });

  it.each([
    ['access-denied', 'Access denied: serve config denied', {}],
    ['funnel-disabled', 'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n  https://login.tailscale.com/f/funnel?node=abc\n', { adminUrl: 'https://login.tailscale.com/f/funnel?node=abc' }],
    ['funnel-disabled', 'error: Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.', { adminUrl: 'https://tailscale.com/s/no-funnel' }],
  ])('names the cause that Tailscale names: %s', async (reason, stderr, more) => {
    answers[on('/hooks')] = failed(stderr);
    expect(await openFunnel('triggers', deps)).toMatchObject({ ok: false, reason, ...more });
  });

  it('ends a command that hangs, and keeps the link it printed', async () => {
    vi.useFakeTimers();
    const run = deps.run!;
    const execFile = vi.fn((_file: string, _args: string[], { signal }: { signal: AbortSignal }) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { stdout: 'visit https://login.tailscale.com/f/funnel?node=abc', stderr: '' })));
    }));
    deps.run = (cli, args) => (args.includes('--bg') ? runTailscale(cli, args, { timeoutMs: TAILSCALE_WRITE_TIMEOUT_MS, execFile }) : run(cli, args));
    const opening = openFunnel('triggers', deps);
    await vi.advanceTimersByTimeAsync(TAILSCALE_WRITE_TIMEOUT_MS);
    expect(await opening).toMatchObject({ ok: false, reason: 'funnel-disabled', adminUrl: 'https://login.tailscale.com/f/funnel?node=abc' });
  });
});

describe('closeFunnel (PAN-8471)', () => {
  beforeEach(() => {
    publish(...BOTS, '/hooks');
    enabled = true;
  });

  it('closes bots: the switch first, and triggers stay', async () => {
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: true, changed: true, status: { surfaces: { bots: 'closed', triggers: 'open' } } });
    expect(writes).toEqual(['switch off', ...BOTS.map(off)]);
  });

  it('closes triggers, and bots stay', async () => {
    expect(await closeFunnel('triggers', deps)).toMatchObject({ ok: true, changed: true, status: { surfaces: { bots: 'open', triggers: 'closed' } } });
    expect(writes).toEqual([off('/hooks')]);
    expect(await closeFunnel('triggers', deps)).toMatchObject({ ok: true, changed: false });
  });

  it('keeps the switch while the overdeck.ai address needs it', async () => {
    relay = true;
    answers[off('/oauth')] = failed('boom');
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: false, message: 'Tailscale failed: boom' });
    answers = {};
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: true, changed: true });
    expect(enabled).toBe(true);
    expect(writes).not.toContain('switch off');
  });

  it('a path that went away meanwhile is no failure, and a foreign one stays', async () => {
    handlers['/mcp'] = { Proxy: 'http://127.0.0.1:5000/mcp' };
    answers[off('/oauth')] = failed('error: handler does not exist');
    const run = deps.run!;
    deps.run = async (cli, args) => {
      if (args.join(' ') === off('/oauth')) delete handlers['/oauth'];
      return run(cli, args);
    };
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: true, changed: true });
    expect(Object.keys(handlers)).toEqual(['/mcp', '/hooks']);
  });

  it('tries every path, and says that nobody gets an answer when one stays', async () => {
    answers[off('/mcp')] = failed('boom');
    expect(await closeFunnel('bots', deps)).toEqual({
      ok: false, reason: 'failed', message: 'Tailscale failed: boom. The address answers 404 to everybody now.',
    });
    expect(Object.keys(handlers)).toEqual(['/mcp', '/hooks']);
    answers[off('/mcp')] = result();
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: false, message: expect.stringContaining('Tailscale still publishes /mcp.') });
  });

  it('removes nothing when the switch cannot be saved', async () => {
    deps.savePublicMcp = async () => { throw new Error('read-only file'); };
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: false, reason: 'failed' });
    expect(writes).toEqual([]);
  });

  it('has nothing to remove without Tailscale, and only turns the switch off', async () => {
    state = { ...state, cli: null, backendState: null };
    expect(await closeFunnel('bots', deps)).toMatchObject({ ok: true, changed: true });
    expect(writes).toEqual(['switch off']);
  });

  it('a stopped Tailscale that does not answer is a failure', async () => {
    state = { ...state, backendState: 'Stopped' };
    config = () => '';
    expect(await closeFunnel('triggers', deps)).toMatchObject({ ok: false, reason: 'not-running' });
  });

  it('unpublishFunnel leaves the switch alone', async () => {
    expect(await unpublishFunnel('bots', deps)).toMatchObject({ ok: true, changed: true });
    expect(writes).toEqual(BOTS.map(off));
  });

  it('one call waits for the other', async () => {
    const [opened, closed] = await Promise.all([openFunnel('bots', deps), closeFunnel('bots', deps)]);
    expect(opened).toMatchObject({ ok: true, changed: false });
    expect(closed).toMatchObject({ ok: true, changed: true });
    expect(await surfaces()).toMatchObject({ bots: 'closed' });
  });
});
