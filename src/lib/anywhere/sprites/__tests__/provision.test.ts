/**
 * PAN-5838 WI-6: provisioning a Sprite against a fake Sprites API — the step
 * order, the pan-serve Service body, the route, the Node/package/version
 * checks, credentials, health and pairing failures, delete-on-failure, and no
 * heartbeat or watchdog. Every poll runs under fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpritesApiError, type SpriteExecResult, type SpriteInfo } from '../../../remote/sprites-api.js';
import { SpriteTokenError } from '../../../remote/sprites-token.js';
import type { VmRun } from '../../../remote/vm-setup.js';
import { provisionSprite, SpriteMachineError, type SpriteMachineApi, type SpriteProvisionDeps } from '../provision.js';

const tokenFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('../../../remote/sprites-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../remote/sprites-api.js')>();
  return {
    ...actual,
    createSpritesApiClient: async () => {
      throw tokenFailure.error ?? new Error('createSpritesApiClient called unexpectedly');
    },
  };
});

const HOME_VERSION = '0.93.0';
const ENV_ID = '3f2c1b7e-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const PAIRING = `odp_${'ab'.repeat(32)}`;
const SPRITE: SpriteInfo = {
  id: 'sprite-5ee4925a',
  name: 'overdeck-sprite-1a2b3c4d',
  organization: 'eltmon-eltmon',
  url: 'https://overdeck-sprite-1a2b3c4d-bo7au.sprites.app',
  status: 'cold',
};

type Responder = (command: string) => Partial<SpriteExecResult> | undefined;

function harness(respond: Responder = () => undefined) {
  const events: string[] = [];
  const execs: string[] = [];
  const services: Array<{ name: string; service: string; body: unknown }> = [];
  const ok = (stdout = ''): SpriteExecResult => ({ stdout, stderr: '', exit_code: 0 });
  const defaults = (command: string): SpriteExecResult => {
    if (command === 'node --version') return ok('v24.22.1\n');
    if (command === 'pan --version') return ok(`${HOME_VERSION}\n`);
    if (command === 'printf %s "$HOME"') return ok('/home/sprite');
    if (command.startsWith('printf %s "${OVERDECK_HOME:-')) return ok('/home/sprite/.overdeck');
    if (command === 'pan pair --json') return ok(`${JSON.stringify({ credential: PAIRING })}\n`);
    return ok();
  };
  const deleteSprite = vi.fn(async (name: string) => { events.push(`delete:${name}`); });
  const api: SpriteMachineApi = {
    createSprite: vi.fn(async (name: string, opts: { publicUrl: boolean }) => {
      events.push(`create:${name}:${opts.publicUrl}`);
      return SPRITE;
    }),
    deleteSprite,
    exec: vi.fn(async (_name: string, argv: string[], timeout: number) => {
      expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
      expect(timeout).toBe(60);
      const script = argv[2]!;
      execs.push(script);
      events.push(`exec:${script}`);
      return { ...defaults(script), ...respond(script) };
    }),
    putService: vi.fn(async (name: string, service: string, body: unknown) => {
      events.push(`service:${service}`);
      services.push({ name, service, body });
    }),
  };
  const credentialRuns: string[] = [];
  const deps: Partial<SpriteProvisionDeps> = {
    api,
    config: { enabled: true },
    syncAllCredentials: vi.fn(async (run: VmRun) => {
      events.push('syncAllCredentials');
      await run('echo credentials');
      credentialRuns.push('sync');
      return { claude: true, github: true };
    }),
    configureClaudeCode: vi.fn(async () => { events.push('configureClaudeCode'); }),
    localVersion: async () => HOME_VERSION,
    askNpm: vi.fn(async () => ({ state: 'published' as const })),
    newId: () => ENV_ID,
    nameSuffix: () => '1a2b3c4d',
    log: () => undefined,
  };
  return { deps, events, execs, services, deleteSprite, credentialRuns };
}

const decodeWrite = (command: string): string => Buffer.from(/^printf %s '([^']+)' \| base64 -d >/.exec(command)![1]!, 'base64').toString('utf8');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a version npm does not have (PAN-8413)', () => {
  it('refuses before a Sprite is created', async () => {
    const h = harness();
    const askNpm = vi.fn(async () => ({ state: 'missing' as const, newest: '0.91.0', answeredAt: Date.now() }));

    const error = await provisionSprite({}, { ...h.deps, askNpm }).catch((e: unknown) => e);

    expect(askNpm).toHaveBeenCalledWith(HOME_VERSION, 'foreground');
    expect(error).toMatchObject({ code: 'version-mismatch', detail: { home: HOME_VERSION } });
    expect((error as Error).message).toContain(`Overdeck ${HOME_VERSION} is not on npm yet; try again after the release. A Sprite needs`);
    expect(h.deps.api!.createSprite).not.toHaveBeenCalled();
  });

  it('goes on when npm does not answer', async () => {
    const h = harness();
    await provisionSprite({}, { ...h.deps, askNpm: async () => ({ state: 'unknown' }) });
    expect(h.deps.api!.createSprite).toHaveBeenCalled();
  });
});

describe('provisionSprite (PAN-5838 WI-6)', () => {
  it('runs every step in order, registers pan-serve on 3011 and returns the Sprite URL route', async () => {
    const h = harness();
    const onCreated = vi.fn(async () => { h.events.push('onCreated'); });

    const result = await provisionSprite({}, h.deps, { onCreated });

    expect(result).toEqual({
      spriteName: 'overdeck-sprite-1a2b3c4d',
      spriteId: 'sprite-5ee4925a',
      org: 'eltmon-eltmon',
      url: SPRITE.url,
      label: 'sprite-1a2b3c4d',
      environmentId: ENV_ID,
      pairingCode: PAIRING,
      routeUrl: 'wss://overdeck-sprite-1a2b3c4d-bo7au.sprites.app/ws/link',
    });
    expect(onCreated).toHaveBeenCalledWith({ spriteName: 'overdeck-sprite-1a2b3c4d', spriteId: 'sprite-5ee4925a', org: 'eltmon-eltmon', url: SPRITE.url });

    expect(h.services).toHaveLength(1);
    const service = h.services[0]!;
    expect(service).toMatchObject({ name: 'overdeck-sprite-1a2b3c4d', service: 'pan-serve', body: { cmd: '/bin/sh', needs: [], http_port: 3011 } });
    expect((service.body as { args: string[] }).args).toEqual([
      '-c',
      "exec env HOME='/home/sprite' OVERDECK_HOME='/home/sprite/.overdeck' OVERDECK_TERMINAL_BACKEND=tmux IS_SANDBOX=1 OVERDECK_PUBLIC_LINK_ONLY=1 PORT=3011 pan serve --port 3011 --no-open >> '/home/sprite/.overdeck/sprite-serve.log' 2>&1",
    ]);

    const order = [
      (e: string) => e === 'create:overdeck-sprite-1a2b3c4d:true',
      (e: string) => e === 'onCreated',
      (e: string) => e === 'exec:node --version',
      (e: string) => e.startsWith('exec:command -v tmux'),
      (e: string) => e.startsWith('exec:sudo -n mkdir -p /workspace'),
      (e: string) => e === 'exec:pan --version',
      (e: string) => e.includes('environment-id.json') && e.startsWith('exec:printf %s '),
      (e: string) => e === 'syncAllCredentials',
      (e: string) => e === 'configureClaudeCode',
      (e: string) => e === 'service:pan-serve',
      (e: string) => e.startsWith('exec:curl -fsS http://127.0.0.1:3011/api/health'),
      (e: string) => e === 'exec:pan pair --json',
    ].map((match) => h.events.findIndex(match));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    const identityWrite = h.execs.find((c) => c.endsWith("> '/home/sprite/.overdeck/environment-id.json'"))!;
    expect(JSON.parse(decodeWrite(identityWrite))).toMatchObject({ v: 1, environmentId: ENV_ID, label: 'sprite-1a2b3c4d' });
    expect(h.execs).toContain("chmod 600 '/home/sprite/.overdeck/environment-id.json'");
    expect(decodeWrite(h.execs.find((c) => c.endsWith("> '/home/sprite/.overdeck/install-kind'"))!)).toBe('remote_vm\n');
    expect(h.execs).toContain('echo credentials');
    expect(h.execs.some((c) => c.includes('apt-get'))).toBe(false);
    expect(h.execs.some((c) => c.includes('npm install'))).toBe(false);
    expect(h.deleteSprite).not.toHaveBeenCalled();
  });

  it('issues no heartbeat or watchdog command', async () => {
    const h = harness();
    await provisionSprite({}, h.deps);
    const everything = [...h.execs, ...h.services.map((s) => JSON.stringify(s.body))];
    expect(everything.some((c) => c.includes('heartbeat'))).toBe(false);
    expect(everything.some((c) => c.includes('fly-machine-watchdog'))).toBe(false);
  });

  it('fails node-too-old for Node 20 and deletes the Sprite', async () => {
    const h = harness((command) => (command === 'node --version' ? { stdout: 'v20.1.0\n' } : undefined));
    const error = await provisionSprite({}, h.deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SpriteMachineError);
    expect(error).toMatchObject({ code: 'node-too-old', detail: { node: 'v20.1.0' } });
    expect((error as Error).message).toContain('v20.1.0');
    expect(h.deleteSprite).toHaveBeenCalledWith('overdeck-sprite-1a2b3c4d', expect.anything());
  });

  it('installs missing packages with sudo apt-get, detached, and fails packages-failed on a non-zero exit', async () => {
    const h = harness((command) => {
      if (command.startsWith('command -v tmux')) return { stdout: 'gh ' };
      if (command === 'cat /tmp/apt-install.exit') return { stdout: '100\n' };
      if (command.startsWith('tail -n 20 /tmp/apt-install.log')) return { stdout: 'E: Unable to locate package gh\n' };
      return undefined;
    });
    const settled = provisionSprite({}, h.deps).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const error = await settled;

    expect(error).toMatchObject({ code: 'packages-failed', detail: { missing: ['gh'] } });
    expect((error as Error).message).toContain('Unable to locate package gh');
    const install = h.execs.find((c) => c.includes('apt-get install'))!;
    expect(install.startsWith('rm -f /tmp/apt-install.exit && setsid nohup sh -c')).toBe(true);
    expect(install).toContain('sudo -n apt-get install -y');
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('continues after a successful package install', async () => {
    const h = harness((command) => {
      if (command.startsWith('command -v tmux')) return { stdout: 'tmux gh ' };
      if (command === 'cat /tmp/apt-install.exit') return { stdout: '0\n' };
      return undefined;
    });
    await expect(provisionSprite({}, h.deps)).resolves.toMatchObject({ pairingCode: PAIRING });
  });

  it('installs pan into $HOME/.local and fails version-mismatch naming both versions when it still differs', async () => {
    const h = harness((command) => {
      if (command === 'pan --version') return { stdout: '0.92.0\n' };
      if (command === 'cat /tmp/pan-install.exit') return { stdout: '1\n' };
      return undefined;
    });
    const settled = provisionSprite({}, h.deps).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const error = await settled;

    expect(error).toMatchObject({ code: 'version-mismatch', detail: { home: HOME_VERSION, vm: '0.92.0' } });
    expect((error as Error).message).toContain('0.92.0');
    expect((error as Error).message).toContain(HOME_VERSION);
    const install = h.execs.find((c) => c.includes('npm install -g'))!;
    expect(install).toContain('npm install -g --prefix "$HOME/.local"');
    expect(install).toContain(`@overdeck/core@${HOME_VERSION}`);
    expect(install).not.toContain('sudo');
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('fails credentials-failed without Claude credentials', async () => {
    const h = harness();
    h.deps.syncAllCredentials = vi.fn(async () => ({ claude: false, github: true }));
    await expect(provisionSprite({}, h.deps)).rejects.toMatchObject({ code: 'credentials-failed' });
    expect(h.services).toHaveLength(0);
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('only logs a missing GitHub token', async () => {
    const h = harness();
    const log = vi.fn();
    h.deps.log = log;
    h.deps.syncAllCredentials = vi.fn(async () => ({ claude: true, github: false }));
    await expect(provisionSprite({}, h.deps)).resolves.toMatchObject({ pairingCode: PAIRING });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('GitHub'));
  });

  it('fails server-not-ready with the log tail when /api/health never answers within 120 s', async () => {
    const h = harness((command) => {
      if (command.startsWith('curl')) return { exit_code: 7, stderr: 'connection refused' };
      if (command.startsWith('tail -n 40')) return { stdout: 'Error: EADDRINUSE\n' };
      return undefined;
    });
    const settled = provisionSprite({}, h.deps).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.deleteSprite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    const error = await settled;

    expect(error).toMatchObject({ code: 'server-not-ready' });
    expect((error as Error).message).toContain('Error: EADDRINUSE');
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('fails pairing-failed when pan pair --json prints no credential', async () => {
    const h = harness((command) => (command === 'pan pair --json' ? { stdout: 'Dashboard not running\n' } : undefined));
    await expect(provisionSprite({}, h.deps)).rejects.toMatchObject({ code: 'pairing-failed' });
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('maps a token rejected during a poll to sprite-token-rejected and deletes the Sprite', async () => {
    const h = harness((command) => {
      if (command.startsWith('curl')) throw new SpritesApiError('exec on Sprite x was refused: 401', 401);
      return undefined;
    });
    const settled = provisionSprite({}, h.deps).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled).toMatchObject({ code: 'sprite-token-rejected' });
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
  });

  it('maps a rejected create to sprite-token-rejected without deleting anything', async () => {
    const h = harness();
    (h.deps.api as SpriteMachineApi).createSprite = vi.fn(async () => { throw new SpritesApiError('POST /v1/sprites was rejected: 403', 403); });
    await expect(provisionSprite({}, h.deps)).rejects.toMatchObject({ code: 'sprite-token-rejected' });
    expect(h.deleteSprite).not.toHaveBeenCalled();
  });

  it('keeps the original error when the delete after a failure fails too', async () => {
    const h = harness((command) => (command === 'node --version' ? { stdout: 'v18.0.0\n' } : undefined));
    const log = vi.fn();
    h.deps.log = log;
    h.deleteSprite.mockRejectedValueOnce(new Error('delete broke'));
    await expect(provisionSprite({}, h.deps)).rejects.toMatchObject({ code: 'node-too-old' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('delete broke'));
  });

  it('fails no-sprite-token before creating anything when no token source works', async () => {
    tokenFailure.error = new SpriteTokenError('no-sprite-token', 'No Sprites token for organization personal.');
    const { api: _api, ...withoutApi } = harness().deps;
    await expect(provisionSprite({}, withoutApi)).rejects.toMatchObject({ code: 'no-sprite-token' });
    tokenFailure.error = null;
  });
});
