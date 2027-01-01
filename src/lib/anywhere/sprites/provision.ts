/**
 * Sprite provisioning (PAN-5838 WI-6, FR-3).
 *
 * `provisionSprite()` turns a new Fly Sprite into a linked-ready Overdeck
 * server and returns once `pan serve` answers and has issued a pairing code.
 * Home then links to it over the Sprite URL (WI-7).
 *
 * Steps, in order: create the Sprite with a public URL (D-4); check Node ≥ 22;
 * install `tmux` and `gh` when missing (`sudo -n apt-get`); create `/workspace`
 * (D-10); make `pan --version` equal home's (D-2); write the identity and
 * install-kind files in the Sprite's Overdeck home; sync credentials and
 * configure Claude Code through the shared VM setup (D-11); register `pan serve`
 * as the `pan-serve` Service on port 3011 (D-3) and wait for /api/health; read
 * a pairing code; build the route `wss://<url host>/ws/link`.
 *
 * The WI-1 spike (`.pan/notes/pan-5838-sprites-spike.md`) decided three things
 * here: the stock image has Node 24, tmux and gh; `sudo -n` works but root's
 * PATH has no npm, and the default npm prefix's `bin` is not on PATH, so pan is
 * installed with `npm install -g --prefix "$HOME/.local"` (first on PATH for
 * exec and Services alike); a detached child survives its exec, so long steps
 * run through `detached()` and are polled.
 *
 * No heartbeat file and no watchdog (D-7): a Sprite stops billing compute by
 * itself when nothing runs. A failure after the Sprite exists deletes it
 * before rethrowing. Every dependency is injectable so tests run against a
 * fake API.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { loadConfig, type RemoteConfig } from '../../config.js';
import type { NetworkLane } from '../../network/network-call.js';
import { askNpm, type NpmAnswer } from '../../npm-versions.js';
import { packageRoot } from '../../paths.js';
import type { ExecResult } from '../../remote/interface.js';
import { shellQuote } from '../../remote/remote-tmux.js';
import { createSpritesApiClient, isSpritesAuthError, type SpriteExecResult, type SpritesApiClient } from '../../remote/sprites-api.js';
import { SpriteTokenError } from '../../remote/sprites-token.js';
import { configureClaudeCode, syncAllCredentials, type VmRun } from '../../remote/vm-setup.js';
import { INSTALL_KIND_FILENAME } from '../../telemetry/install-kind.js';
import { detached, INSTALL_POLL, notOnNpmRefusal, parsePairingCredential, pollUntil } from '../fly/provision-shared.js';
import { parseVersionOutput } from '../ssh/target.js';

export type SpriteMachineErrorCode =
  | 'bad-request'
  | 'remote-disabled'
  | 'no-sprite-token'
  | 'sprite-token-rejected'
  | 'cap-reached'
  | 'harness-unsupported'
  | 'version-mismatch'
  | 'node-too-old'
  | 'packages-failed'
  | 'credentials-failed'
  | 'server-not-ready'
  | 'pairing-failed'
  | 'unreachable'
  | 'conversation-failed';

/** HTTP status of each Sprite machine error: shared codes match `FLY_MACHINE_ERROR_STATUS`. */
export const SPRITE_MACHINE_ERROR_STATUS: Record<SpriteMachineErrorCode, number> = {
  'bad-request': 400,
  'remote-disabled': 409,
  'no-sprite-token': 424,
  'sprite-token-rejected': 424,
  'cap-reached': 409,
  'harness-unsupported': 400,
  'version-mismatch': 409,
  'node-too-old': 409,
  'packages-failed': 502,
  'credentials-failed': 424,
  'server-not-ready': 502,
  'pairing-failed': 502,
  'unreachable': 502,
  'conversation-failed': 502,
};

export class SpriteMachineError extends Error {
  constructor(
    readonly code: SpriteMachineErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SpriteMachineError';
  }
}

/** Port `pan serve` listens on inside the Sprite; the Sprite URL routes to it (D-3). */
export const SPRITE_SERVE_PORT = 3011;
export const SPRITE_SERVICE_NAME = 'pan-serve';
const EXEC_TIMEOUT_SECONDS = 60;
const MIN_NODE_MAJOR = 22;
const REQUIRED_PACKAGES = ['tmux', 'gh'] as const;
const OVERDECK_HOME_PROBE = 'printf %s "${OVERDECK_HOME:-$HOME/.overdeck}"';
const HEALTH_POLL = { intervalMs: 2_000, limitMs: 120_000 };

export type SpriteMachineApi = Pick<SpritesApiClient, 'createSprite' | 'deleteSprite' | 'exec' | 'putService'>;

export interface SpriteProvisionDeps {
  api: SpriteMachineApi;
  config: RemoteConfig | undefined;
  syncAllCredentials: (run: VmRun) => Promise<{ claude: boolean; github: boolean }>;
  configureClaudeCode: (run: VmRun) => Promise<void>;
  localVersion: () => Promise<string>;
  /** What npm has; only `missing` refuses (PAN-8413). */
  askNpm: (version: string, lane: NetworkLane) => Promise<NpmAnswer>;
  /** Milliseconds since the epoch. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
  /** The 8 hex characters of `overdeck-sprite-<hex>`. */
  nameSuffix: () => string;
  log: (message: string) => void;
}

/** The Sprite as soon as it exists, before it is prepared. */
export interface SpriteCreated {
  spriteName: string;
  spriteId: string;
  org: string;
  url: string;
}

export interface SpriteProvisionResult extends SpriteCreated {
  /** `sprite-<8 hex>`. */
  label: string;
  environmentId: string;
  pairingCode: string;
  routeUrl: `wss://${string}`;
}

async function readHomeVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof manifest.version !== 'string' || !manifest.version) throw new Error('package.json has no version');
  return manifest.version;
}

/** A token problem as the typed error the route answers with. */
function asSpriteMachineError(error: unknown): unknown {
  if (error instanceof SpriteTokenError) return new SpriteMachineError(error.code, error.message);
  if (isSpritesAuthError(error)) {
    return new SpriteMachineError('sprite-token-rejected', `The Sprites API rejected the token (${error.statusCode}). ${error.message}`, { status: error.statusCode });
  }
  return error;
}

/** Fill in every dependency the caller did not pass, loading config only when needed. */
async function resolveDeps(overrides: Partial<SpriteProvisionDeps>): Promise<SpriteProvisionDeps> {
  const config = overrides.config !== undefined || overrides.api ? overrides.config : (await loadConfig()).remote;
  let api = overrides.api;
  if (!api) {
    try {
      api = await createSpritesApiClient(config);
    } catch (error) {
      throw asSpriteMachineError(error);
    }
  }
  return {
    api,
    config,
    syncAllCredentials: overrides.syncAllCredentials ?? syncAllCredentials,
    configureClaudeCode: overrides.configureClaudeCode ?? configureClaudeCode,
    localVersion: overrides.localVersion ?? readHomeVersion,
    askNpm: overrides.askNpm ?? askNpm,
    now: overrides.now ?? Date.now,
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    newId: overrides.newId ?? randomUUID,
    nameSuffix: overrides.nameSuffix ?? (() => randomBytes(4).toString('hex')),
    log: overrides.log ?? ((message) => console.warn(`[sprite-machines] ${message}`)),
  };
}

/** Delete a Sprite. A 404 means it is already gone (the client resolves it). */
export async function destroySprite(
  name: string,
  deps: { api?: Pick<SpritesApiClient, 'deleteSprite'>; ref?: { org?: string; spriteId?: string } } = {},
): Promise<void> {
  const api = deps.api ?? await createSpritesApiClient((await loadConfig()).remote);
  await api.deleteSprite(name, deps.ref);
}

export async function provisionSprite(
  _input: { projectKey?: string } = {},
  overrides: Partial<SpriteProvisionDeps> = {},
  hooks: {
    /** Called once the Sprite exists, so the caller can record it before any later step can fail. */
    onCreated?: (sprite: SpriteCreated) => Promise<void>;
  } = {},
): Promise<SpriteProvisionResult> {
  const deps = await resolveDeps(overrides);
  const suffix = deps.nameSuffix();
  const spriteName = `overdeck-sprite-${suffix}`;

  // Before anything is created: the Sprite installs this machine's version from npm (PAN-8413).
  const want = await deps.localVersion();
  const answer = await deps.askNpm(want, 'foreground');
  if (answer.state === 'missing') {
    throw new SpriteMachineError('version-mismatch', notOnNpmRefusal(want, 'Sprite', deps.now() - answer.answeredAt), { home: want });
  }

  // 1. Create with a public URL (D-4).
  let created: SpriteCreated;
  try {
    const info = await deps.api.createSprite(spriteName, { publicUrl: true });
    created = { spriteName, spriteId: info.id, org: info.organization || deps.config?.sprites?.org || 'personal', url: info.url };
  } catch (error) {
    throw asSpriteMachineError(error);
  }

  try {
    await hooks.onCreated?.(created);
    return await prepareSprite(deps, created, `sprite-${suffix}`);
  } catch (error) {
    await destroySprite(spriteName, { api: deps.api, ref: { org: created.org, spriteId: created.spriteId } }).catch((destroyError: unknown) => {
      deps.log(`Could not delete Sprite ${spriteName} after a failed provision: ${(destroyError as Error).message}`);
    });
    throw asSpriteMachineError(error);
  }
}

async function prepareSprite(deps: SpriteProvisionDeps, sprite: SpriteCreated, label: string): Promise<SpriteProvisionResult> {
  const { spriteName } = sprite;
  const exec = (command: string): Promise<SpriteExecResult> =>
    deps.api.exec(spriteName, ['/bin/sh', '-c', command], EXEC_TIMEOUT_SECONDS);
  const run = async (command: string, step: string): Promise<string> => {
    const result = await exec(command);
    if (result.exit_code !== 0) {
      throw new Error(`${step} failed on Sprite ${spriteName} (exit ${result.exit_code}): ${(result.stderr || result.stdout).trim()}`);
    }
    return result.stdout;
  };
  const succeeds = async (command: string): Promise<boolean> => (await exec(command)).exit_code === 0;
  const fatal = (error: unknown): Error | null => {
    const mapped = asSpriteMachineError(error);
    return mapped instanceof SpriteMachineError ? mapped : null;
  };
  const vmRun: VmRun = async (command): Promise<ExecResult> => {
    const result = await exec(command);
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exit_code };
  };
  const writeFile = (path: string, content: string): Promise<string> =>
    run(`printf %s ${shellQuote(Buffer.from(content).toString('base64'))} | base64 -d > ${shellQuote(path)}`, `Writing ${path}`);

  // 2. Node ≥ 22.
  const nodeResult = await exec('node --version');
  const nodeVersion = nodeResult.exit_code === 0 ? nodeResult.stdout.trim() : '';
  const nodeMajor = Number(/^v?(\d+)\./.exec(nodeVersion)?.[1] ?? 0);
  if (nodeMajor < MIN_NODE_MAJOR) {
    throw new SpriteMachineError('node-too-old', `Sprite ${spriteName} runs Node ${nodeVersion || '(none)'}; Overdeck needs Node ${MIN_NODE_MAJOR} or newer.`, { node: nodeVersion || null });
  }

  // 3. tmux and gh. `command -v` gets one name per call: dash stops at the first missing one.
  const missingCheck = REQUIRED_PACKAGES.map((pkg) => `command -v ${pkg} > /dev/null 2>&1 || printf '%s ' ${pkg}`).join('; ');
  const missing = (await run(missingCheck, 'Checking for tmux and gh')).trim().split(/\s+/).filter(Boolean);
  if (missing.length > 0) {
    const packages = missing.map((pkg) => shellQuote(pkg)).join(' ');
    await run(
      `rm -f /tmp/apt-install.exit && ${detached(`sudo -n apt-get update > /tmp/apt-install.log 2>&1 && sudo -n apt-get install -y ${packages} >> /tmp/apt-install.log 2>&1; echo $? > /tmp/apt-install.exit`)}`,
      'Starting the package install',
    );
    const finished = await pollUntil(deps, INSTALL_POLL, async () => (await exec('cat /tmp/apt-install.exit')).stdout.trim() !== '', fatal);
    const exitCode = finished ? (await exec('cat /tmp/apt-install.exit')).stdout.trim() : '';
    if (exitCode !== '0') {
      const tail = await exec('tail -n 20 /tmp/apt-install.log').then((result) => result.stdout, () => '');
      throw new SpriteMachineError(
        'packages-failed',
        `Installing ${missing.join(' ')} on Sprite ${spriteName} ${finished ? `exited ${exitCode}` : 'did not finish within 5 min'}. Last lines of /tmp/apt-install.log:\n${tail}`,
        { missing, log: tail },
      );
    }
  }

  // 4. The workspace root (D-10).
  await run('sudo -n mkdir -p /workspace && sudo -n chown "$(id -un)":"$(id -gn)" /workspace', 'Creating /workspace');

  // 5. Version equality by install (D-2), into $HOME/.local (WI-1 run 4).
  const want = await deps.localVersion();
  const spriteVersion = async (): Promise<string | null> => {
    const result = await exec('pan --version');
    return result.exit_code === 0 ? parseVersionOutput(result.stdout) : null;
  };
  let have = await spriteVersion();
  if (have !== want) {
    const install = `npm install -g --prefix "$HOME/.local" ${shellQuote(`@overdeck/core@${want}`)}`;
    await run(`rm -f /tmp/pan-install.exit && ${detached(`${install} > /tmp/pan-install.log 2>&1; echo $? > /tmp/pan-install.exit`)}`, 'Starting the pan install');
    await pollUntil(deps, INSTALL_POLL, async () => (await exec('cat /tmp/pan-install.exit')).stdout.trim() !== '', fatal);
    have = await spriteVersion();
    if (have !== want) {
      throw new SpriteMachineError(
        'version-mismatch',
        `The Sprite runs pan ${have ?? '(none)'}, but this machine runs ${want}; npm install -g --prefix "$HOME/.local" @overdeck/core@${want} did not fix it (see /tmp/pan-install.log on the Sprite).`,
        { home: want, vm: have },
      );
    }
  }

  // 6. Identity before the server first starts, in the home that server will use.
  const home = (await run('printf %s "$HOME"', 'Reading HOME')).trim();
  const overdeckHome = (await run(OVERDECK_HOME_PROBE, 'Reading the Overdeck home')).trim().replace(/\/+/g, '/');
  if (!home.startsWith('/') || !overdeckHome.startsWith('/')) {
    throw new Error(`Sprite ${spriteName} reported no absolute home (HOME "${home}", Overdeck home "${overdeckHome}")`);
  }
  const identityPath = `${overdeckHome}/environment-id.json`;
  const serveLog = `${overdeckHome}/sprite-serve.log`;
  const environmentId = deps.newId();
  const identity = { v: 1, environmentId, label, createdAt: new Date(deps.now()).toISOString() };
  await run(`mkdir -p ${shellQuote(overdeckHome)}`, `Creating ${overdeckHome}`);
  await writeFile(identityPath, `${JSON.stringify(identity, null, 2)}\n`);
  await run(`chmod 600 ${shellQuote(identityPath)}`, 'Protecting the identity file');
  // PAN-5084: mark this install as a throwaway remote VM for telemetry.
  await writeFile(`${overdeckHome}/${INSTALL_KIND_FILENAME}`, 'remote_vm\n');

  // 7. Credentials and Claude Code settings. A Sprite runs Claude Code only (D-8),
  // so missing Claude credentials fail here; a missing GitHub token fails only a later clone.
  const synced = await deps.syncAllCredentials(vmRun);
  if (!synced.claude) {
    throw new SpriteMachineError('credentials-failed', `Could not copy Claude Code credentials to Sprite ${spriteName}: this machine has no ~/.claude/.credentials.json, or the copy failed. Log in to Claude Code here, then try again.`);
  }
  if (!synced.github) deps.log(`Could not copy GitHub auth to Sprite ${spriteName}; cloning a private repository there will fail`);
  await deps.configureClaudeCode(vmRun);

  // 8. pan serve as a Service (D-3), so it survives a pause and restarts after a cold wake.
  const env = [
    `HOME=${shellQuote(home)}`,
    `OVERDECK_HOME=${shellQuote(overdeckHome)}`,
    'OVERDECK_TERMINAL_BACKEND=tmux',
    'IS_SANDBOX=1',
    'OVERDECK_PUBLIC_LINK_ONLY=1',
    `PORT=${SPRITE_SERVE_PORT}`,
  ].join(' ');
  const script = `exec env ${env} pan serve --port ${SPRITE_SERVE_PORT} --no-open >> ${shellQuote(serveLog)} 2>&1`;
  await deps.api.putService(spriteName, SPRITE_SERVICE_NAME, { cmd: '/bin/sh', args: ['-c', script], needs: [], http_port: SPRITE_SERVE_PORT });
  const healthy = await pollUntil(deps, HEALTH_POLL, () => succeeds(`curl -fsS http://127.0.0.1:${SPRITE_SERVE_PORT}/api/health`), fatal);
  if (!healthy) {
    const tail = await exec(`tail -n 40 ${shellQuote(serveLog)}`).then((result) => result.stdout, () => '');
    throw new SpriteMachineError('server-not-ready', `pan serve on Sprite ${spriteName} did not answer /api/health within 120 s. Last lines of ${serveLog}:\n${tail}`, { log: tail });
  }

  // 9. Pairing code, issued by the Sprite's own server.
  const pairingCode = parsePairingCredential(await exec('pan pair --json'));
  if (pairingCode === null) {
    throw new SpriteMachineError('pairing-failed', `pan pair --json on Sprite ${spriteName} did not print a pairing credential.`);
  }

  // 10. Route through the Sprite URL (D-4; the spike showed WebSockets pass).
  const routeUrl = `wss://${new URL(sprite.url).host}/ws/link` as const;
  return { ...sprite, label, environmentId, pairingCode, routeUrl };
}
