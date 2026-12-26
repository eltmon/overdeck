import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';

import { readUploadFiles } from '../../../../lib/browser/agent-upload.js';
import type { AgentBrowserCaller } from '../../../../lib/browser/agent-caller.js';
import type { BridgeRequest } from '../../../../lib/browser/bridge/bridge-protocol.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import { TunnelOpenError } from '../../../../lib/browser/network/linked-socks.js';
import type { AgentRuntime } from '../../routes/browser-agent.js';
import { BRIDGE_OPEN_TIMEOUT_MS, BrowserBridgeClient, defaultBridgedRunDeps, runBridgedRequest, type BridgedRunDeps, type BridgeLink } from '../browser-bridge-client.js';

let fixedDir: string | null = null;
vi.mock('../../../../lib/browser/upload-staging.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../lib/browser/upload-staging.js')>();
  return { ...real, newStagingDirPath: (prefix: string, root?: string) => fixedDir ?? real.newStagingDirPath(prefix, root) };
});

// PAN-6047 WI-20 (§5.9 "On home", D-20, D-25): home opens bridges and runs bridged calls.

const ENV = 'env-fly-abc-123';
let stagingRoot: string;
let seen: Array<{ path: string; mode: number; bytes: string }>;

const request = (path: string, body: unknown, extra: Partial<BridgeRequest> = {}): BridgeRequest => ({
  v: 1,
  id: 'r-1',
  method: 'POST',
  path,
  query: '',
  body,
  caller: { agentId: 'conv-abc', conversation: 'abc', issueId: null, label: 'Fix login' },
  uploads: [],
  ...extra,
});

function runDeps(overrides: Partial<BridgedRunDeps> = {}) {
  const act = vi.fn(async (_caller: unknown, input: { paths?: string[] }) => {
    for (const file of input.paths ?? []) seen.push({ path: file, mode: statSync(file).mode & 0o777, bytes: readFileSync(file, 'utf8') });
    return { effects: {} };
  });
  const runtime = { pages: { act }, browser: { tabs: vi.fn(async () => ({ tabs: [] })), navigate: vi.fn(async () => ({ status: {}, effects: {} })) } } as unknown as AgentRuntime;
  const activity = vi.fn();
  const deps: BridgedRunDeps = {
    network: () => ({ linkedRouting: 'linked', linkedRoutingExceptions: [] }),
    callerDeps: {
      linkedConversation: (environmentId, name) => (environmentId === ENV && name === 'abc' ? { title: 'Fix login', issueId: null, projectKey: null, releasedTo: null } : null),
      remoteAgents: () => [{ issueId: 'PAN-1', linked: true, environmentId: ENV, conversationName: 'abc' }],
      projectForIssue: () => null,
    },
    access: { config: () => DEFAULT_NORMALIZED_BROWSER.agentAccess, readPolicy: async () => null },
    runtime: () => runtime,
    stagingRoot: () => stagingRoot,
    activity,
    ...overrides,
  };
  return { deps, act, activity, runtime };
}

beforeEach(() => {
  stagingRoot = mkdtempSync(join(tmpdir(), 'pan-6047-bridge-home-'));
  seen = [];
});
afterEach(() => {
  fixedDir = null;
  rmSync(stagingRoot, { recursive: true, force: true });
});

describe('runBridgedRequest', () => {
  it('stages upload bytes in a 0600 file under the staging root and deletes the directory after the call', async () => {
    const { deps, act } = runDeps();
    const answer = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/act', { action: 'upload', paths: [] }, {
      uploads: [{ index: 0, name: '../evil/shot.png', base64: Buffer.from('PNGDATA').toString('base64') }],
    }), deps);
    expect(answer.status).toBe(200);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![0]).toMatchObject({ label: 'Fix login on fly-abc', requiredHost: { environmentId: ENV } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path.startsWith(stagingRoot)).toBe(true);
    expect(seen[0]!.path.endsWith('/0-shot.png')).toBe(true);
    expect(seen[0]!.mode).toBe(0o600);
    expect(seen[0]!.bytes).toBe('PNGDATA');
    expect(basename(dirname(seen[0]!.path))).toMatch(/^bridge-/);
    expect(existsSync(join(seen[0]!.path, '..'))).toBe(false);
  });

  it("the real upload reader accepts staged files and refuses a home path the frame names without bytes", async () => {
    const { deps, act } = runDeps();
    act.mockImplementation(async (caller: unknown, input: { paths?: string[] }) => {
      const files = await readUploadFiles(caller as AgentBrowserCaller, input.paths ?? []);
      return { effects: {}, names: files.map((file) => file.name) };
    });
    const staged = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/act', { action: 'upload', paths: [] }, {
      uploads: [{ index: 0, name: 'shot.png', base64: Buffer.from('PNGDATA').toString('base64') }],
    }), deps);
    expect(staged).toMatchObject({ status: 200, body: { names: ['0-shot.png'] } });
    const homeFile = join(stagingRoot, 'home-secret.txt');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(homeFile, 'secret');
    const named = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/act', { action: 'upload', paths: [homeFile] }), deps);
    expect(named).toMatchObject({ status: 403, body: { error: 'browser_upload_path_denied' } });
  });

  it('with linked_routing local answers 403 browser_bridge_routing_local before any operation runs', async () => {
    const { deps, act, runtime } = runDeps({ network: () => ({ linkedRouting: 'local', linkedRoutingExceptions: [] }) });
    for (const path of ['/api/browser/agent/act', '/api/browser/agent/navigate']) {
      const answer = await runBridgedRequest(ENV, 'fly-abc', request(path, { action: 'click' }), deps);
      expect(answer).toMatchObject({ status: 403, body: { error: 'browser_bridge_routing_local' } });
    }
    const tabs = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/tabs', null, { method: 'GET' }), deps);
    expect(tabs.status).toBe(403);
    expect(act).not.toHaveBeenCalled();
    expect((runtime.browser as unknown as { tabs: ReturnType<typeof vi.fn> }).tabs).not.toHaveBeenCalled();
  });

  it('refuses an unknown conversation with browser_no_scope and an unlisted path with 501', async () => {
    const { deps } = runDeps();
    const unknown = request('/api/browser/agent/act', { action: 'click' }, { caller: { agentId: 'conv-x', conversation: 'x', issueId: 'PAN-1', label: 'X' } });
    expect(await runBridgedRequest(ENV, 'fly-abc', unknown, deps)).toMatchObject({ status: 403, body: { error: 'browser_no_scope' } });
    expect(await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/download', {}), deps)).toMatchObject({ status: 501, body: { error: 'browser_bridge_unsupported' } });
  });

  it('emits one activity entry per POST with the origin, path and status, and no page URL', async () => {
    const { deps, activity } = runDeps();
    await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/navigate', { action: 'goto', url: 'https://secret.example/private' }), deps);
    await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/tabs', null, { method: 'GET' }), deps);
    expect(activity).toHaveBeenCalledTimes(1);
    const entry = activity.mock.calls[0]![0] as { message: string; level: string; source: string; issueId?: string };
    expect(entry).toMatchObject({ source: 'dashboard', level: 'info', issueId: 'PAN-1' });
    expect(entry.message).toBe('Browser: agent on fly-abc /api/browser/agent/navigate → 200');
    expect(JSON.stringify(entry)).not.toContain('secret.example');
  });

  it('answers 500 for duplicate index+name uploads and leaves the staging root empty', async () => {
    const { deps, act, activity } = runDeps();
    const answer = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/act', { action: 'upload', paths: [] }, {
      uploads: [
        { index: 0, name: 'shot.png', base64: Buffer.from('A').toString('base64') },
        { index: 0, name: 'shot.png', base64: Buffer.from('B').toString('base64') },
      ],
    }), deps);
    expect(answer).toMatchObject({ status: 500, body: { error: 'browser_operation_failed' } });
    expect(act).not.toHaveBeenCalled();
    expect(activity).toHaveBeenCalledTimes(1);
    expect(readdirSync(stagingRoot)).toEqual([]);
  });

  it('answers 500 and keeps an existing staging folder when the chosen path is already taken', async () => {
    fixedDir = join(stagingRoot, 'bridge-taken');
    mkdirSync(fixedDir);
    writeFileSync(join(fixedDir, 'keep.txt'), 'do not touch');
    const { deps, act } = runDeps();
    const answer = await runBridgedRequest(ENV, 'fly-abc', request('/api/browser/agent/act', { action: 'upload', paths: [] }, {
      uploads: [{ index: 0, name: 'shot.png', base64: Buffer.from('PNGDATA').toString('base64') }],
    }), deps);
    expect(answer).toMatchObject({ status: 500, body: { error: 'browser_operation_failed' } });
    expect(act).not.toHaveBeenCalled();
    expect(readFileSync(join(fixedDir, 'keep.txt'), 'utf8')).toBe('do not touch');
  });
});

describe('defaultBridgedRunDeps.stagingRoot', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-6257-bridge-default-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('defaults to <home>/browser/staging', () => {
    expect(defaultBridgedRunDeps.stagingRoot()).toBe(join(home, 'browser', 'staging'));
  });
});

class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[] = [];
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  terminate() {
    this.close();
  }
}

const LINK: BridgeLink = { environmentId: ENV, label: 'fly-abc', access: 'operator', revokedAt: null };

describe('BrowserBridgeClient', () => {
  const client = (overrides: { remoteAgents?: boolean; exceptions?: string[]; open?: () => Promise<WebSocket> } = {}) => {
    const socket = new FakeSocket();
    const open = vi.fn(overrides.open ?? (async () => socket as unknown as WebSocket));
    const run = vi.fn(async () => ({ status: 200, body: { ok: true } }));
    const bridge = new BrowserBridgeClient({
      network: () => ({ remoteAgents: overrides.remoteAgents ?? true, remoteAgentsExceptions: overrides.exceptions ?? [] }),
      open,
      run,
      warn: () => undefined,
    });
    return { bridge, open, run, socket };
  };

  it('opens one bridge per eligible link and answers its frames', async () => {
    const { bridge, open, run, socket } = client();
    await bridge.ensure(LINK, { descriptor: true });
    await bridge.ensure(LINK, { descriptor: false });
    expect(open).toHaveBeenCalledTimes(1);
    socket.emit('message', Buffer.from(JSON.stringify(request('/api/browser/agent/act', { action: 'click' }))), false);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(run).toHaveBeenCalledWith(ENV, 'fly-abc', expect.objectContaining({ id: 'r-1' }));
    expect(JSON.parse(socket.sent[0]!)).toEqual({ v: 1, id: 'r-1', status: 200, body: { ok: true } });
  });

  it('opens no bridge with remote_agents false, for an excepted machine, or a link without operator access', async () => {
    for (const setup of [{ remoteAgents: false }, { exceptions: [ENV] }]) {
      const { bridge, open } = client(setup);
      await bridge.ensure(LINK, { descriptor: true });
      expect(open).not.toHaveBeenCalled();
    }
    const { bridge, open } = client();
    await bridge.ensure({ ...LINK, access: 'read' }, { descriptor: true });
    expect(open).not.toHaveBeenCalled();
  });

  it('does not retry a 404 peer until its next descriptor', async () => {
    const { bridge, open } = client({ open: async () => Promise.reject(new TunnelOpenError('peer-unsupported', 'old Overdeck')) });
    await bridge.ensure(LINK, { descriptor: true });
    await bridge.ensure(LINK, { descriptor: false });
    expect(open).toHaveBeenCalledTimes(1);
    await bridge.ensure(LINK, { descriptor: true });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('gives up on an upgrade that never answers, so the next heartbeat tries again', async () => {
    vi.useFakeTimers();
    try {
      const late = new FakeSocket();
      let answer: ((ws: WebSocket) => void) | undefined;
      const { bridge, open } = client({ open: () => new Promise<WebSocket>((resolve) => (answer = resolve)) });
      const first = bridge.ensure(LINK, { descriptor: true });
      await vi.advanceTimersByTimeAsync(BRIDGE_OPEN_TIMEOUT_MS);
      await first;
      expect(bridge.has(ENV)).toBe(false);
      answer!(late as unknown as WebSocket);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.readyState).toBe(3);
      void bridge.ensure(LINK, { descriptor: false });
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens a dropped bridge on the next heartbeat', async () => {
    const { bridge, open, socket } = client();
    await bridge.ensure(LINK, { descriptor: true });
    socket.close();
    expect(bridge.has(ENV)).toBe(false);
    await bridge.ensure(LINK, { descriptor: false });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('answers a frame over 32 MiB with 413 browser_bridge_too_large', async () => {
    const { bridge, run, socket } = client();
    await bridge.ensure(LINK, { descriptor: true });
    const big = request('/api/browser/agent/act', { action: 'fill', value: 'x'.repeat(33 * 1024 * 1024) });
    socket.emit('message', Buffer.from(JSON.stringify(big)), false);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({ id: 'r-1', status: 413, body: { error: 'browser_bridge_too_large' } });
    expect(run).not.toHaveBeenCalled();
  });
});
