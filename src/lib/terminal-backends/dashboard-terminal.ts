/**
 * The terminals that a user opens in the dashboard and that hold no agent (PAN-8132): a sign-in, a plain
 * shell and the Run command of a workspace. Windows has no tmux, so there each one is a Herdr pane in its
 * own tab of the `conversations` workspace. Every other system keeps its tmux session.
 *
 * As a companion terminal, such a pane carries no `agentId` or `role` token, only its name in the token
 * `dashboardTerminal`, so nothing lists it as an agent. A command runs as `( <command> ) ; exit`, so the pane
 * closes when it ends. A pane counts as open while Herdr has it: a plain shell runs nothing at its prompt.
 */
import { Effect } from 'effect';

import { createSession, exactPaneTarget, killSession, listSessionNames, pasteSecretAsync, sessionExists, tmuxExecAsync, validateSessionName } from '../tmux.js';
import { openAgentTab, type SizeTerminal } from './herdr-agent-tab.js';
import { getHerdrApiClient, type HerdrApiClient } from './herdr-api.js';
import { herdrBackend, readHerdrPaneText } from './herdr.js';
import { sizeHerdrTerminal } from './herdr-stream.js';
import { CONVERSATIONS_WORKSPACE } from './launch.js';
import { isUnsupported } from './types.js';

export const DASHBOARD_TERMINAL_TOKEN = 'dashboardTerminal';
const LOOKUP_TIMEOUT_MS = 2_000;
const READ_LINES = 200;
/** What tmux says when the session, or the whole server, is not there. */
const NO_SUCH_TERMINAL = /can't find (session|window|pane)|no current target|no server running|error connecting to/i;

export interface DashboardTerminalSpec {
  readonly name: string;
  readonly cwd: string;
  /** Without one the terminal is a plain shell. */
  readonly command?: string;
  readonly env?: Record<string, string>;
}

export interface DashboardTerminalDeps {
  readonly platform: NodeJS.Platform;
  readonly api: HerdrApiClient;
  readonly ensureWorkspace: (cwd: string) => Promise<string>;
  readonly sizeTerminal: SizeTerminal;
}

interface DashboardPane {
  readonly pane_id: string;
  readonly terminal_id: string;
  readonly tokens?: Record<string, string>;
}

async function conversationsWorkspace(cwd: string): Promise<string> {
  const ref = await Effect.runPromise(herdrBackend.workspaceFor(CONVERSATIONS_WORKSPACE, cwd));
  if (isUnsupported(ref)) throw new Error(`herdr cannot host the conversations workspace: ${ref.reason}`);
  return ref.workspaceId;
}

const inHerdr = (deps: Partial<DashboardTerminalDeps>): boolean => (deps.platform ?? process.platform) === 'win32';
const apiOf = (deps: Partial<DashboardTerminalDeps>): HerdrApiClient => deps.api ?? getHerdrApiClient();

async function dashboardPanes(api: HerdrApiClient): Promise<DashboardPane[]> {
  const { snapshot } = await api.call<{ snapshot?: { panes?: DashboardPane[] } }>('session.snapshot', {}, { timeoutMs: LOOKUP_TIMEOUT_MS });
  return (snapshot?.panes ?? []).filter((pane) => pane.tokens?.[DASHBOARD_TERMINAL_TOKEN]);
}

const panesNamed = async (api: HerdrApiClient, name: string): Promise<DashboardPane[]> =>
  (await dashboardPanes(api)).filter((pane) => pane.tokens![DASHBOARD_TERMINAL_TOKEN] === name);

export async function openDashboardTerminal(spec: DashboardTerminalSpec, deps: Partial<DashboardTerminalDeps> = {}): Promise<void> {
  const { name, cwd, command, env = {} } = spec;
  if (!inHerdr(deps)) {
    await Effect.runPromise(createSession(name, cwd, command, { env }));
    return;
  }
  validateSessionName(name);
  const api = apiOf(deps);
  const workspaceId = await (deps.ensureWorkspace ?? conversationsWorkspace)(cwd);
  const pane = await openAgentTab(
    api,
    { workspaceId, cwd, env: { ...env, TERM: 'xterm-256color' }, label: name },
    deps.sizeTerminal ?? sizeHerdrTerminal,
  );
  try {
    await api.call('pane.report_metadata', { pane_id: pane.pane_id, source: 'overdeck', tokens: { [DASHBOARD_TERMINAL_TOKEN]: name }, title: name });
    if (command) await api.call('pane.send_input', { pane_id: pane.pane_id, text: `( ${command} ) ; exit`, keys: ['enter'] });
  } catch (error) {
    await api.call('pane.close', { pane_id: pane.pane_id }).catch(() => {});
    throw error;
  }
}

/** Types one line into a plain shell and presses Enter. A new shell reads it when it has started. */
export async function typeIntoDashboardTerminal(name: string, line: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<void> {
  if (!inHerdr(deps)) {
    await tmuxExecAsync(['send-keys', '-t', exactPaneTarget(name), '-l', line]);
    await tmuxExecAsync(['send-keys', '-t', exactPaneTarget(name), 'Enter']);
    return;
  }
  const api = apiOf(deps);
  const [pane] = await panesNamed(api, name);
  if (!pane) throw new Error(`Terminal ${name} is not open`);
  await api.call('pane.send_input', { pane_id: pane.pane_id, text: line, keys: ['enter'] });
}

/** Types a secret and presses Enter. No argument of a process, no file, no log and no error holds it (PAN-8447). */
export async function typeSecretIntoDashboardTerminal(name: string, secret: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<void> {
  if (!inHerdr(deps)) return pasteSecretAsync(name, secret);
  const api = apiOf(deps);
  const [pane] = await panesNamed(api, name);
  if (!pane) throw new Error(`Terminal ${name} is not open`);
  try {
    await api.call('pane.send_input', { pane_id: pane.pane_id, text: secret, keys: ['enter'] });
  } catch {
    // The error of Herdr can repeat what it was sent.
    throw new Error(`The secret could not be typed into ${name}`);
  }
}

/**
 * The last lines of the terminal, with every wrapped line joined, or null when it is gone. A read that fails
 * for another reason throws: the terminal may still be there.
 */
export async function readDashboardTerminal(name: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<string | null> {
  if (!inHerdr(deps)) {
    try {
      const { stdout } = await tmuxExecAsync(['capture-pane', '-p', '-J', '-S', `-${READ_LINES}`, '-t', exactPaneTarget(name)], { encoding: 'utf-8' });
      return String(stdout);
    } catch (error) {
      if (NO_SUCH_TERMINAL.test(String((error as { stderr?: unknown }).stderr ?? ''))) return null;
      throw error;
    }
  }
  const api = apiOf(deps);
  const [pane] = await panesNamed(api, name);
  if (!pane) return null;
  try {
    return await readHerdrPaneText(pane.pane_id, READ_LINES, 'recent_unwrapped', api);
  } catch (error) {
    if (!(await dashboardTerminalExists(name, deps))) return null;
    throw error;
  }
}

/** Presses Ctrl+C in the terminal. */
export async function interruptDashboardTerminal(name: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<void> {
  if (!inHerdr(deps)) {
    await tmuxExecAsync(['send-keys', '-t', exactPaneTarget(name), 'C-c']);
    return;
  }
  const api = apiOf(deps);
  for (const pane of await panesNamed(api, name)) await api.call('pane.send_keys', { pane_id: pane.pane_id, keys: ['ctrl+c'] });
}

export async function dashboardTerminalExists(name: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<boolean> {
  return inHerdr(deps) ? (await panesNamed(apiOf(deps), name)).length > 0 : Effect.runPromise(sessionExists(name));
}

/** Closes the terminal; false when it was already gone. */
export async function closeDashboardTerminal(name: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<boolean> {
  if (!(await dashboardTerminalExists(name, deps))) return false;
  if (!inHerdr(deps)) {
    await Effect.runPromise(killSession(name));
    return true;
  }
  const api = apiOf(deps);
  try {
    for (const pane of await panesNamed(api, name)) await api.call('pane.close', { pane_id: pane.pane_id });
  } catch (error) {
    // Its command can end between the two calls. Then the pane is gone, which is what was asked for.
    if (await dashboardTerminalExists(name, deps)) throw error;
  }
  return true;
}

/** The names of the open terminals that start with `prefix`. */
export async function listDashboardTerminals(prefix: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<string[]> {
  const names = inHerdr(deps)
    ? (await dashboardPanes(apiOf(deps))).map((pane) => pane.tokens![DASHBOARD_TERMINAL_TOKEN]!)
    : await Effect.runPromise(listSessionNames());
  return names.filter((name) => name.startsWith(prefix));
}

/** The Herdr terminal that `/ws/terminal` attaches to, or null: no such pane, or a system with tmux. */
export async function findDashboardTerminalId(name: string, deps: Partial<DashboardTerminalDeps> = {}): Promise<string | null> {
  return inHerdr(deps) ? (await panesNamed(apiOf(deps), name))[0]?.terminal_id ?? null : null;
}
