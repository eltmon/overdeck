/**
 * A Herdr server of its own for a browser test (PAN-7454).
 *
 * The other fixtures run on tmux, where an agent's name, pane id and terminal
 * handle are all the same text. Only on Herdr do they differ, so only a real
 * Herdr shows a handle that was sent to the page as a name.
 *
 * Isolation, because a mistake here would reach the operator's live agents:
 *
 *   - the session name belongs to the throwaway `OVERDECK_HOME` and the fixture
 *     refuses `overdeck`, the name of the operator's session;
 *   - `isolateHerdrEnv()` deletes every `HERDR_*` variable of this process. Inside
 *     an agent's pane `HERDR_SOCKET_PATH` points at the operator's server, and
 *     the dashboard fixture passes this process's environment on;
 *   - the config directory is a short temp folder: a Unix socket path of 108
 *     bytes or more cannot be bound, and Herdr then does not start;
 *   - `PATH` holds herdr, node and the system folders only, so the dashboard
 *     finds none of the operator's coding agents and starts no probe of them.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_INSTANCE_NAME, managedInstanceName } from '../../../../lib/instance-name.js';

const execFileAsync = promisify(execFile);
const INSTALL_URL = 'https://herdr.dev/install.sh';
const MAX_SOCKET_PATH_BYTES = 107;

export interface HerdrPaneSpec {
  /** The Overdeck agent id: the `agentId` token. */
  agentId: string;
  role: string;
  issue?: string;
  model?: string;
  state?: 'working' | 'idle' | 'blocked';
  /** Printed every second, so a terminal that opens late still shows it. */
  marker: string;
}

export interface HerdrPane { paneId: string; terminalId: string }

export interface IsolatedHerdr {
  /** For `startIsolatedDashboard({ home, env })`. */
  env: Record<string, string>;
  openPane: (spec: HerdrPaneSpec) => Promise<HerdrPane>;
  setState: (paneId: string, state: NonNullable<HerdrPaneSpec['state']>) => Promise<void>;
  closePane: (paneId: string) => Promise<void>;
  stop: () => Promise<void>;
}

/** Delete the caller's `HERDR_*` variables from this process and from every child it starts. */
export function isolateHerdrEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) if (key.startsWith('HERDR_')) delete env[key];
}

/** The session name of this home; throws for the operator's own. */
export function isolatedSessionName(home: string): string {
  const name = managedInstanceName(home);
  if (name === DEFAULT_INSTANCE_NAME) throw new Error(`isolated-herdr: ${home} owns the live Herdr session "${name}"; use a temp home`);
  return name;
}

/** The installed `herdr`, or the vendor's build in `root` as scripts/bare-host-smoke.sh installs it. */
async function herdrBinDir(root: string): Promise<string> {
  const dirs = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local/bin')];
  const installed = dirs.find((dir) => dir && existsSync(join(dir, 'herdr')));
  if (installed) return installed;
  const dir = join(root, 'bin');
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await execFileAsync('sh', ['-c', `curl -fsSL ${INSTALL_URL} | HERDR_INSTALL_DIR="$1" sh`, 'sh', dir], { env: { ...process.env, HOME: root }, timeout: 180_000 });
      if (existsSync(join(dir, 'herdr'))) return dir;
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(`isolated-herdr: herdr is not installed and its installer failed: ${String(failure)}`);
}

export async function startIsolatedHerdr(home: string): Promise<IsolatedHerdr> {
  isolateHerdrEnv();
  const session = isolatedSessionName(home);
  const root = mkdtempSync(join(tmpdir(), 'od-'));
  let server: ChildProcess | undefined;
  const killServer = () => { server?.kill('SIGKILL'); };
  process.once('exit', killServer);

  const stop = async (): Promise<void> => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const closed = new Promise<void>((resolve) => server!.once('close', () => resolve()));
      await herdr('server', 'stop').catch(() => {});
      const timer = setTimeout(killServer, 5_000);
      await closed;
      clearTimeout(timer);
    }
    process.removeListener('exit', killServer);
    rmSync(root, { recursive: true, force: true });
  };

  let env: Record<string, string> = {};
  const herdr = async (...args: string[]): Promise<Record<string, unknown>> => {
    const { stdout } = await execFileAsync('herdr', ['--session', session, ...args], { env, timeout: 15_000 });
    return stdout.trim() ? (JSON.parse(stdout) as { result?: Record<string, unknown> }).result ?? {} : {};
  };

  try {
    const socket = join(root, 'herdr/sessions', session, 'herdr-client.sock');
    if (Buffer.byteLength(socket) > MAX_SOCKET_PATH_BYTES) throw new Error(`isolated-herdr: socket path too long: ${socket}`);
    const tools = join(root, 'tools');
    mkdirSync(tools);
    symlinkSync(join(await herdrBinDir(root), 'herdr'), join(tools, 'herdr'));
    symlinkSync(process.execPath, join(tools, 'node'));
    env = { HOME: root, XDG_CONFIG_HOME: root, PATH: [tools, '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter), SHELL: '/bin/sh', TERM: 'xterm-256color' };
    const output: string[] = [];
    server = spawn('herdr', ['--session', session, 'server'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.on('error', (error) => output.push(String(error)));
    server.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    server.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    const deadline = Date.now() + 20_000;
    for (;;) {
      const up = await herdr('pane', 'list').then(() => true, () => false);
      if (up) break;
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(`isolated-herdr: the server did not answer.\n${output.join('')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await stop();
    throw error;
  }

  const setState: IsolatedHerdr['setState'] = async (paneId, state) => {
    await herdr('pane', 'report-agent', paneId, '--source', 'overdeck', '--agent', 'claude', '--state', state);
  };

  return {
    env: { OVERDECK_TERMINAL_BACKEND: 'herdr', HOME: root, XDG_CONFIG_HOME: root, PATH: env.PATH! },
    openPane: async ({ agentId, role, issue, model = 'claude-opus-5-6', state = 'working', marker }) => {
      const { root_pane: pane } = await herdr('workspace', 'create', '--cwd', root, '--label', agentId, '--no-focus') as {
        root_pane: { pane_id: string; terminal_id: string };
      };
      // The marker loop is the pane's foreground process: Overdeck reads a bare shell prompt as an ended agent.
      await herdr('pane', 'run', pane.pane_id, `sh -c 'while :; do echo ${marker}; sleep 1; done'`);
      const tokens = { agentId, role, harness: 'claude-code', model, ...(issue ? { issue } : {}) };
      await herdr('pane', 'report-metadata', pane.pane_id, '--source', 'overdeck', ...Object.entries(tokens).flatMap(([key, value]) => ['--token', `${key}=${value}`]));
      await setState(pane.pane_id, state);
      return { paneId: pane.pane_id, terminalId: pane.terminal_id };
    },
    setState,
    closePane: async (paneId) => { await herdr('pane', 'close', paneId); },
    stop,
  };
}
