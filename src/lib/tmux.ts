/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `capturePaneSync` (async: `capturePane`): src/lib/agents/termination.ts:170.
 * - `getAgentSessionsSync` (async: `getAgentSessions`): src/cli/commands/doctor.ts:511.
 * - `killSessionSync` (async: `killSession`): src/lib/agents/termination.ts:180,
 *   src/lib/runtimes/claude-code.ts:332.
 * - `listPaneValuesSync` (async: `listPaneValues`): src/lib/agents/liveness.ts:161,326.
 * - `listSessionNamesSync` (async: `listSessionNames`): 9 sites in cli/commands/doctor.ts, cli/commands/pause.ts,
 *   cli/commands/swarm-status.ts, cli/commands/swarm.ts.
 * - `listSessionsSync` (async: `listSessions`): src/cli/commands/resources.ts:153, src/lib/agents/queries.ts:36,
 *   src/lib/hygiene.ts:51, src/lib/runtimes/ohmypi.ts:210, src/lib/tmux.ts:322,509.
 * - `sessionExistsSync` (async: `sessionExists`): 7 sites in cli/commands/answer.ts, lib/agents/liveness.ts,
 *   lib/agents/termination.ts, lib/runtimes/claude-code.ts.
 * Each of these blocks on a child process: never call one from src/dashboard/** or src/lib/cloister/** (FR-8).
 * Long lists name files under src/; `node scripts/audit-effect-boundary.mjs --json --usage` has the lines.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */

import { execFileSync, execFile } from 'child_process';
import { promisify } from 'util';
import { writeFileSync, appendFileSync, mkdirSync, existsSync } from 'fs';
import { writeFile, mkdir, unlink } from 'fs/promises';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { createHash, randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { getOverdeckHome } from './paths.js';
import { loadConfigSync, type TmuxConfigMode } from './config-yaml.js';
import { buildPaneServerEnv, redactEnvValues } from './child-env.js';
import { MessageDeliveryFailed, TmuxError } from './errors.js';
import { execFileRead, type ReadOptions } from './spawn-helper/client.js';

export { MessageDeliveryFailed } from './errors.js';
import { resolveTerminalBackground } from './color-themes/terminal-background.js';
import { paneTreeHasHarnessProcess, readProcessTable } from './tmux-process-tree.js';
import { classifyHasSessionFailure } from './tmux-session-answer.js';
import { parsePermissionPrompt } from './agents/permission-prompt.js';
import { paneHasBlockingChoiceMenu } from './pane-choice-menu.js';
import { deliveryVerifyLine, type PaneViewport } from './pane-composer.js';
import { tmuxSubmitKeys, type SubmitMode } from './terminal-backends/steer-keys.js';
import { sanitizePanePasteText } from './terminal-backends/pane-paste-text.js';
import { invalidateLiveAgentInventoryCache } from './terminal-backends/inventory-cache.js';

export { paneTreeHasHarnessProcess } from './tmux-process-tree.js';
// PAN-6441: the managed-server preflight lives in its own module; callers keep importing it from here.
import {
  BOUNDED_TMUX_CHILD,
  ensureOverdeckTmuxServerAsync,
  ensureOverdeckTmuxServerSync,
  getManagedTmuxConfigPath,
  getManagedTmuxSocketName,
} from './tmux-managed-server.js';
export {
  _resetWarnedManagedServerDirtyForTest,
  ensureOverdeckTmuxServerAsync,
  ensureOverdeckTmuxServerSync,
  findManagedServerPid,
  getManagedTmuxConfigPath,
  getManagedTmuxSocketName,
  MANAGED_TMUX_SERVER_UNIT,
  sanitizeManagedServerGlobalEnv,
} from './tmux-managed-server.js';
export { deliveryVerifyLine, type PaneViewport } from './pane-composer.js';

const execFileAsync = promisify(execFile);

const VALID_SESSION_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const DEFAULT_TMUX_WINDOW_COLS = 200;
const DEFAULT_TMUX_WINDOW_ROWS = 50;

export function validateSessionName(name: string): void {
  if (!VALID_SESSION_NAME_RE.test(name)) {
    throw new Error(`Invalid tmux session name: ${name}`);
  }
}

const MANAGED_TMUX_CONFIG_CONTENT = [
  '# Overdeck-managed tmux config',
  '# Keep this minimal and include only behavior Overdeck intentionally depends on.',
  '# PAN-1798: keep the server alive at zero sessions so a dedicated, cleanly-named',
  '# server process can be founded ahead of any agent spawn and persist between them.',
  'set -g exit-empty off',
  'set -g mouse on',
  '# Overdeck owns the browser-facing context menu. Prevent tmux defaults',
  '# from opening a competing right-click menu inside managed sessions.',
  'unbind-key -T root MouseDown3Pane',
  'unbind-key -T root M-MouseDown3Pane',
  'bind-key -T root MouseDown3Pane select-pane -t =',
  'bind-key -T root M-MouseDown3Pane select-pane -t =',
  '',
].join('\n');

// One-shot guard: the managed tmux context (config file + loaded server) only needs
// to be prepared once per process. Every tmux subprocess invocation already passes
// `-L overdeck -f <configPath>`, so after the first source-file the config is live
// on the shared server for every subsequent command. Re-writing the file and
// re-sourcing it per call was the root of PAN-785's terminal lag.
let tmuxContextPrepared = false;

/**
 * Log file for tmux sendKeys operations.
 * This helps debug mysterious messages appearing in agent prompts.
 */
function getSendKeysLogFile(): string {
  return join(getOverdeckHome(), 'logs', 'sendkeys.jsonl');
}

function getTmuxDir(): string {
  return join(getOverdeckHome(), 'tmux');
}

function ensureLogDir(): void {
  const logDir = join(getOverdeckHome(), 'logs');
  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true });
  }
}

function ensureManagedTmuxDirSync(): void {
  const tmuxDir = getTmuxDir();
  if (!existsSync(tmuxDir)) {
    mkdirSync(tmuxDir, { recursive: true });
  }
}

async function ensureManagedTmuxDirAsync(): Promise<void> {
  await mkdir(getTmuxDir(), { recursive: true });
}

function reloadManagedTmuxConfigSync(): void {
  try {
    // Strip provider env vars (ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, etc.) so
    // the tmux server doesn't inherit stale provider config. Without this,
    // every session spawned by the server inherits the parent's env — and tmux
    // -e can only override, not unset, so stale vars leak through.
    const cleanEnv = buildPaneServerEnv();
    ensureOverdeckTmuxServerSync(cleanEnv);
    execFileSync('tmux', ['-L', getManagedTmuxSocketName(), 'start-server'], { stdio: 'ignore', env: cleanEnv });
    execFileSync('tmux', ['-L', getManagedTmuxSocketName(), 'source-file', getManagedTmuxConfigPath()], { stdio: 'ignore' });
  } catch {
    // If tmux isn't available or the server can't be started yet, callers will
    // still write the managed config file and retry on the next tmux interaction.
  }
}

async function reloadManagedTmuxConfigAsync(): Promise<void> {
  try {
    const cleanEnv = buildPaneServerEnv();
    await ensureOverdeckTmuxServerAsync(cleanEnv);
    await execFileAsync('tmux', ['-L', getManagedTmuxSocketName(), 'start-server'], { encoding: 'utf-8', env: cleanEnv, ...BOUNDED_TMUX_CHILD });
    await execFileAsync('tmux', ['-L', getManagedTmuxSocketName(), 'source-file', getManagedTmuxConfigPath()], { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD });
  } catch {
    // If tmux isn't available or the server can't be started yet, callers will
    // still write the managed config file and retry on the next tmux interaction.
    // PAN-6476: a timed-out preflight child lands here too; the caller's own command still runs.
  }
}

function ensureManagedTmuxConfigSync(): void {
  if (tmuxContextPrepared) return;
  ensureManagedTmuxDirSync();
  writeFileSync(getManagedTmuxConfigPath(), MANAGED_TMUX_CONFIG_CONTENT, 'utf-8');
  reloadManagedTmuxConfigSync();
  tmuxContextPrepared = true;
}

async function ensureManagedTmuxConfigAsync(): Promise<void> {
  if (tmuxContextPrepared) return;
  await ensureManagedTmuxDirAsync();
  await writeFile(getManagedTmuxConfigPath(), MANAGED_TMUX_CONFIG_CONTENT, 'utf-8');
  await reloadManagedTmuxConfigAsync();
  tmuxContextPrepared = true;
}

export function getTmuxConfigMode(): TmuxConfigMode {
  const { config } = loadConfigSync();
  return config.tmux.configMode;
}

function getTmuxContextArgsForMode(mode: TmuxConfigMode): string[] {
  if (mode === 'inherit-user') {
    return [];
  }

  return ['-L', getManagedTmuxSocketName(), '-f', getManagedTmuxConfigPath()];
}

function ensureTmuxContextPreparedSync(mode: TmuxConfigMode): void {
  if (mode === 'managed') {
    ensureManagedTmuxConfigSync();
  }
}

async function ensureTmuxContextPreparedAsync(mode: TmuxConfigMode): Promise<void> {
  if (mode === 'managed') {
    await ensureManagedTmuxConfigAsync();
  }
}

/**
 * Pure: returns the tmux socket/config args for the active mode.
 *
 * Callers that build a tmux command line directly (e.g., `pty.spawn('tmux',
 * buildTmuxArgs(...))`) MUST have run a tmux command through the helpers below
 * earlier in the process lifetime: `tmuxExecAsync` / `tmuxExecSync` call
 * `ensureTmuxContextPrepared*` themselves (cheap after the first call), which
 * prepares the managed context on first use. There is no boot-time hook (see
 * the PAN-3958 note in the dashboard's main.ts).
 */
function getTmuxBaseArgs(): string[] {
  return getTmuxContextArgsForMode(getTmuxConfigMode());
}

export function buildTmuxArgs(args: string[]): string[] {
  return [...getTmuxBaseArgs(), ...args];
}

export function getTmuxCommand(args: string[]): { command: string; args: string[] } {
  return { command: 'tmux', args: buildTmuxArgs(args) };
}

/** The subcommands that only read: they start in the spawn helper (PAN-7253). */
const TMUX_READS = new Set(['capture-pane', 'display-message', 'has-session', 'list-panes', 'list-sessions', 'show-option', 'show-options']);

export async function tmuxExecAsync(args: string[], options?: ReadOptions) {
  const mode = getTmuxConfigMode();
  await ensureTmuxContextPreparedAsync(mode);
  const reads = TMUX_READS.has(args.find((arg) => !arg.startsWith('-')) ?? '');
  return (reads ? execFileRead : execFileAsync)('tmux', [...getTmuxContextArgsForMode(mode), ...args], options);
}

function tmuxExecSync(args: string[], options?: Parameters<typeof execFileSync>[2]) {
  const mode = getTmuxConfigMode();
  ensureTmuxContextPreparedSync(mode);
  return execFileSync('tmux', [...getTmuxContextArgsForMode(mode), ...args], options);
}

function buildNewSessionArgs(
  name: string,
  cwd: string,
  initialCommand?: string,
  options?: { env?: Record<string, string>; width?: number; height?: number }
): string[] {
  const width = options?.width ?? DEFAULT_TMUX_WINDOW_COLS;
  const height = options?.height ?? DEFAULT_TMUX_WINDOW_ROWS;
  const args = ['new-session', '-d', '-s', name, '-c', cwd, '-x', String(width), '-y', String(height)];
  // PAN-3673: pin HOME/OVERDECK_HOME on the session itself. The PAN-1798 global-env
  // sanitizer runs as a separate tmux call before new-session, so a second stack
  // sharing the socket can re-poison the global env in between and win. `-e` flags
  // are applied atomically at session creation and override the global env, so the
  // pane always lands this process's resolved home. Caller-provided env still wins.
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? homedir(),
    OVERDECK_HOME: getOverdeckHome(),
    ...options?.env,
  };
  for (const [key, value] of Object.entries(env)) {
    args.push('-e', `${key}=${value}`);
  }
  if (initialCommand) {
    args.push(initialCommand);
  }

  return args;
}

/**
 * Log a sendKeys operation for debugging.
 */
function logSendKeys(sessionName: string, keys: string, caller?: string): void {
  try {
    ensureLogDir();

    const stack = new Error().stack || '';
    const stackLines = stack.split('\n').slice(3, 6);
    const callerInfo = caller || stackLines.map(l => l.trim()).join(' <- ');

    const entry = {
      timestamp: new Date().toISOString(),
      sessionName,
      keysLength: keys.length,
      caller: callerInfo,
      pid: process.pid,
      tmuxConfigMode: getTmuxConfigMode(),
    };

    appendFileSync(getSendKeysLogFile(), JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Silently fail - logging should never break functionality
  }
}

export interface TmuxSession {
  name: string;
  created: Date;
  attached: boolean;
  windows: number;
}

export interface TmuxPaneRecord {
  sessionName: string;
  panePid: number;
  paneDead: boolean;
  paneDeadStatus: number | null;
}

export function listSessionsSync(): TmuxSession[] {
  try {
    const output = tmuxExecSync(
      ['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_attached}|#{session_windows}'],
      { encoding: 'utf8' }
    ) as string;

    return output.trim().split('\n').filter(Boolean).map(line => {
      const [name, created, attached, windows] = line.split('|');
      return {
        name,
        created: new Date(parseInt(created) * 1000),
        attached: attached === '1',
        windows: parseInt(windows),
      };
    });
  } catch {
    return [];
  }
}


export function listSessionNamesSync(): string[] {
  return listSessionsSync().map((session) => session.name);
}



/**
 * tmux target-session syntax: a bare name is matched as a *prefix* against
 * existing session names. That means `has-session -t agent-pan-977` returns
 * true when only `agent-pan-977-review` exists, `kill-session -t agent-pan-977`
 * kills `agent-pan-977-review`, and `capture-pane -t agent-pan-977` captures the
 * wrong pane. Prefixing the name with `=` forces an exact-name match. Every
 * call site that targets a *whole session by its exact name* must route through
 * this helper. (PAN-977 fallout: recoverAgent saw the lingering review session
 * as the work agent and silently no-op'd.)
 */
export function exactSession(name: string): string {
  return name.startsWith('=') ? name : `=${name}`;
}

/**
 * Exact-match target for *pane*-scoped commands (`capture-pane`, `list-panes`).
 *
 * The `=name` session-exact form that works for `has-session`/`kill-session`
 * is NOT a valid pane target — `capture-pane -t '=name'` fails outright with
 * "can't find pane". A pane target needs a window/pane component, so the
 * correct exact form is `=name:` (session named exactly <name>, active window,
 * active pane).
 *
 * Regression history: PAN-977's exact-match commit routed capture-pane and
 * list-panes through exactSession() (`=name`), which silently broke every
 * pane capture — calls started returning '' — taking down dialog dismissal,
 * waitForClaudeReady, paste verification, and health checks.
 */
export function exactPaneTarget(name: string): string {
  if (name.startsWith('=')) return name.endsWith(':') ? name : `${name}:`;
  return `=${name}:`;
}

export type SessionQueryResult =
  | { status: 'exists' }
  | { status: 'missing'; detail: string }
  | { status: 'error'; detail: string };

/** Classify a failed `has-session`; the exit code is `status` (execFileSync) or a numeric `code` (promisified execFile). */
export function sessionQueryFailure(cause: unknown): Exclude<SessionQueryResult, { status: 'exists' }> {
  const error = cause as Omit<NodeJS.ErrnoException, 'code'> & { code?: string | number; stderr?: string | Buffer; status?: number };
  const exitCode = typeof error.status === 'number' ? error.status : typeof error.code === 'number' ? error.code : undefined;
  const stderr = String(error.stderr ?? '').trim();
  const detail = [
    `exit=${exitCode ?? 'unknown'}`,
    typeof error.code === 'string' ? `code=${error.code}` : '',
    stderr ? `stderr=${stderr}` : '',
    error.message ? `message=${error.message}` : '',
  ].filter(Boolean).join(' ');
  return exitCode === 1 && /can't find session:/i.test(stderr)
    ? { status: 'missing', detail }
    : { status: 'error', detail };
}

export function querySession(name: string): SessionQueryResult {
  try {
    // Explicit stdio — without it execFileSync echoes the routine "can't find session" stderr of dead-session probes into the server log.
    tmuxExecSync(['has-session', '-t', exactSession(name)], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 'exists' };
  } catch (cause) {
    return sessionQueryFailure(cause);
  }
}

export function sessionExistsSync(name: string): boolean {
  return querySession(name).status === 'exists';
}

export function killSessionSync(name: string): void {
  // Exact-match target — a bare name prefix-matches and would kill e.g.
  // `agent-pan-977-review` when asked to kill `agent-pan-977`.
  // Explicit stdio — killing a maybe-dead session is routine; see querySessionSync.
  try {
    tmuxExecSync(['kill-session', '-t', exactSession(name)], { stdio: ['ignore', 'pipe', 'pipe'] });
  } finally {
    invalidateLiveAgentInventoryCache(); // PAN-6441
  }
}

export function capturePaneSync(sessionName: string, lines: number = 50): string {
  try {
    return tmuxExecSync(['capture-pane', '-t', exactPaneTarget(sessionName), '-p', '-S', `-${lines}`], {
      encoding: 'utf8',
    }) as string;
  } catch {
    return '';
  }
}

/** Capture the last `lines` lines of a pane; empty string on any tmux failure. */
export async function capturePane(
  sessionName: string,
  lines: number = 50,
  options?: { escapeSequences?: boolean }
): Promise<string> {
  try {
    const args = ['capture-pane', '-t', exactPaneTarget(sessionName), '-p'];
    if (options?.escapeSequences) {
      args.push('-e');
    }
    args.push('-S', `-${lines}`);
    const { stdout } = await tmuxExecAsync(args, { encoding: 'utf-8' });
    return String(stdout);
  } catch {
    return '';
  }
}

/**
 * Capture the visible pane plus its cursor row as a PaneViewport for
 * cursor-anchored composer detection (pane-composer.ts). Returns null when
 * the pane or cursor position is unreadable.
 */
export async function capturePaneViewport(sessionName: string): Promise<PaneViewport | null> {
  try {
    const target = exactPaneTarget(sessionName);
    const [pane, cursor] = await Promise.all([
      tmuxExecAsync(['capture-pane', '-t', target, '-p'], { encoding: 'utf-8' }),
      tmuxExecAsync(['display-message', '-p', '-t', target, '#{cursor_y}'], { encoding: 'utf-8' }),
    ]);
    const cursorY = Number.parseInt(String(cursor.stdout).trim(), 10);
    if (!Number.isInteger(cursorY)) return null;
    return { text: String(pane.stdout), cursorY };
  } catch {
    return null;
  }
}

export function listPaneValuesSync(target: string, format: string): string[] {
  try {
    const output = tmuxExecSync(['-u', 'list-panes', '-t', exactPaneTarget(target), '-F', format], { encoding: 'utf8' }) as string;
    return output.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** List one `#{format}` value per pane of a target (UTF-8 client, PAN-4739); empty on any tmux failure. */
export async function listPaneValues(target: string, format: string): Promise<string[]> {
  try {
    const { stdout } = await tmuxExecAsync(['-u', 'list-panes', '-t', exactPaneTarget(target), '-F', format], { encoding: 'utf-8' });
    return String(stdout).split('\n').map((line: string) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Honest liveness signal for a launcher-managed session: true only when the
 * session exists AND a real harness process is running in it — not the post-exit
 * keep-alive loop. `sessionExists` alone cannot tell a live session from a
 * corpse because the keep-alive loop outlives the harness. PAN-1637/PAN-1638.
 *
 * The check must walk the pane's process TREE, not read
 * `#{pane_current_command}`: launcher scripts run the harness without job
 * control, so the pane's foreground process group stays the launcher shell and
 * tmux reports `bash` for a pane whose live tree is
 * bash → node (pty-supervisor) → claude. Trusting pane_current_command marked
 * every live supervisor-wrapped conversation as a corpse ~37s after spawn
 * (PAN-1769, conv 2701/2707 false-"ended").
 *
 * No answer reads as alive (PAN-8358): a probe hiccup must never end a live
 * session. False means that tmux says there is no such session or no server
 * (or is not installed), or that the pane holds only shells and `sleep`.
 */
export async function isHarnessProcessAlive(sessionName: string): Promise<boolean> {
  let paneList: string;
  try {
    const { stdout } = await tmuxExecAsync(
      ['-u', 'list-panes', '-t', exactPaneTarget(sessionName), '-F', '#{pane_pid}'],
      { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD },
    );
    paneList = String(stdout);
  } catch (error) {
    return classifyHasSessionFailure(error) === 'error';
  }
  const panePids = paneList.split('\n')
    .map((value) => Number.parseInt(value, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  // A session always has a pane, so an answer without a pane pid says nothing.
  if (panePids.length === 0) return true;
  let psTable: string;
  try {
    psTable = await readProcessTable();
  } catch {
    return true;
  }
  // `ps` always lists itself, so a blank table is no answer either.
  if (!psTable.trim()) return true;
  return paneTreeHasHarnessProcess(panePids, psTable);
}


// waitForClaudePromptPromise / waitForClaudePrompt removed in PAN-1596.
// Readiness is hook-driven now: ready.json (waitForReadySignal) for post-launch
// readiness and the runtime mirror 'idle' (waitForAgentIdle) for live idleness,
// both in agents.ts. The old `❯` pane-scrape was non-deterministic and is no
// longer used by any caller.

export function getAgentSessionsSync(): TmuxSession[] {
  return listSessionsSync().filter(s => s.name.startsWith('agent-'));
}


// ─── Effect API ───────────────────────────────────────────────────────────────

const toTmuxError = (op: string, cause: unknown): TmuxError =>
  new TmuxError({
    command: op,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/**
 * Every session on the socket; any failure reads as no sessions. PAN-6476: with
 * `bounded`, the read is killed after 10 s and that kill fails the Effect instead
 * (the inventory's tmux probe must tell "no answer" from "no sessions").
 */
export const listSessions = (options?: { bounded?: boolean }): Effect.Effect<readonly TmuxSession[], TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const { stdout } = await tmuxExecAsync(
          ['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_attached}|#{session_windows}'],
          options?.bounded ? { encoding: 'utf8', ...BOUNDED_TMUX_CHILD } : { encoding: 'utf8' },
        );
        return String(stdout).trim().split('\n').filter(Boolean).map((line: string) => {
          const [name, created, attached, windows] = line.split('|');
          return {
            name,
            created: new Date(parseInt(created) * 1000),
            attached: attached === '1',
            windows: parseInt(windows),
          };
        });
      } catch (error) {
        if (options?.bounded && (error as { killed?: unknown } | null)?.killed === true) throw error;
        return [];
      }
    },
    catch: (cause) => toTmuxError('list-sessions', cause),
  });

export const listSessionNames = (): Effect.Effect<readonly string[], TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const { stdout } = await tmuxExecAsync(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf-8' });
        return String(stdout).split('\n').map((line: string) => line.trim()).filter(Boolean);
      } catch {
        return [];
      }
    },
    catch: (cause) => toTmuxError('list-session-names', cause),
  });

export function parseTmuxPaneRecords(output: string): TmuxPaneRecord[] {
  return output.split('\n').flatMap((line) => {
    if (!line) return [];
    const [sessionName = '', panePidRaw = '', paneDeadRaw = '', paneDeadStatusRaw = ''] = line.split('\t');
    const panePid = Number.parseInt(panePidRaw, 10);
    if (!sessionName || !Number.isInteger(panePid) || panePid <= 0) return [];
    const paneDeadStatus = Number.parseInt(paneDeadStatusRaw, 10);
    return [{
      sessionName,
      panePid,
      paneDead: paneDeadRaw === '1',
      paneDeadStatus: Number.isInteger(paneDeadStatus) ? paneDeadStatus : null,
    }];
  });
}

export const listAllPaneRecords = (): Effect.Effect<readonly TmuxPaneRecord[], TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      const { stdout } = await tmuxExecAsync([
        '-u', 'list-panes', // PAN-4739: -u keeps -F tabs when the server has no UTF-8 locale (Fly)
        '-a',
        '-F',
        '#{session_name}\t#{pane_pid}\t#{pane_dead}\t#{pane_dead_status}',
      ], { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD });
      return parseTmuxPaneRecords(String(stdout));
    },
    catch: (cause) => toTmuxError('list-all-pane-records', cause),
  });

export const getWindowDimensions = (
  sessionName: string,
): Effect.Effect<{ cols: number; rows: number } | null, TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const { stdout } = await tmuxExecAsync(
          ['display-message', '-p', '-t', sessionName, '#{window_width},#{window_height}'],
          { encoding: 'utf-8' },
        );
        const parts = String(stdout).trim().split(',');
        if (parts.length !== 2) return null;
        const cols = parseInt(parts[0]!, 10);
        const rows = parseInt(parts[1]!, 10);
        if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return null;
        return { cols, rows };
      } catch {
        return null;
      }
    },
    catch: (cause) => toTmuxError('window-dimensions', cause),
  });

export const sessionExists = (
  name: string,
): Effect.Effect<boolean, TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        await tmuxExecAsync(['has-session', '-t', exactSession(name)], { encoding: 'utf-8' });
        return true;
      } catch {
        return false;
      }
    },
    catch: (cause) => toTmuxError('session-exists', cause),
  });

export const createSession = (
  name: string,
  cwd: string,
  initialCommand?: string,
  options?: { env?: Record<string, string>; width?: number; height?: number },
): Effect.Effect<void, TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      // PAN-1798: every spawn path must ensure the shared server lives in its
      // dedicated unit before creating a session, so no client becomes the founder.
      await ensureOverdeckTmuxServerAsync(buildPaneServerEnv());
      await tmuxExecAsync(buildNewSessionArgs(name, cwd, initialCommand, options), { encoding: 'utf-8' });
      invalidateLiveAgentInventoryCache(); // PAN-6441: the next inventory read sees this session
      // Stamp the initial window's background with the dashboard theme so tmux
      // answers OSC 11 background queries even with no client attached. Claude
      // Code's `theme: auto` queries once at startup; without this, headless
      // agents get no answer and fall back to dark regardless of the
      // dashboard theme (conv 2547).
      try {
        const background = await resolveTerminalBackground();
        // window-style is a window option: the trailing ':' targets the
        // session's (only) window — a bare '=name' fails with "no such window".
        await tmuxExecAsync(
          ['set-option', '-t', `${exactSession(name)}:`, 'window-style', `bg=${background}`],
          { encoding: 'utf-8' },
        );
      } catch {
        // Best-effort: a failed theme stamp must not fail session creation.
      }
    },
    catch: (cause) => toTmuxError('create-session', redactEnvValues(cause instanceof Error ? cause.message : String(cause), Object.values(options?.env ?? {}))), // PAN-5720: Node repeats the argv, -e provider keys included
  });

export const killSession = (name: string): Effect.Effect<void, TmuxError> =>
  Effect.tryPromise({
    try: () => tmuxExecAsync(['kill-session', '-t', exactSession(name)], { encoding: 'utf-8' })
      .then(() => undefined)
      .finally(invalidateLiveAgentInventoryCache), // PAN-6441: the next inventory read misses this session
    catch: (cause) => toTmuxError('kill-session', cause),
  });

export const setOption = (
  target: string,
  option: string,
  value: string,
): Effect.Effect<void, TmuxError> =>
  Effect.tryPromise({
    try: () => tmuxExecAsync(['set-option', '-t', target, option, value], { encoding: 'utf-8' }).then(() => undefined),
    catch: (cause) => toTmuxError('set-option', cause),
  });

export const resizeWindow = (
  target: string,
  cols: number,
  rows: number,
): Effect.Effect<void, TmuxError> =>
  Effect.tryPromise({
    try: () => tmuxExecAsync(['resize-window', '-t', target, '-x', String(cols), '-y', String(rows)], { encoding: 'utf-8' }).then(() => undefined),
    catch: (cause) => toTmuxError('resize-window', cause),
  });

export const sendRawKeystroke = (
  sessionName: string,
  key: string,
  caller?: string,
): Effect.Effect<void, TmuxError> =>
  Effect.tryPromise({
    try: async () => {
      validateSessionName(sessionName);
      logSendKeys(sessionName, key, caller ?? 'raw-keystroke');
      await tmuxExecAsync(['send-keys', '-t', exactPaneTarget(sessionName), key], { encoding: 'utf-8' });
    },
    catch: (cause) => toTmuxError('send-raw-key', cause),
  });

export async function sendEscapeKeyAsync(sessionName: string, times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Effect.runPromise(sendRawKeystroke(sessionName, 'Escape', 'escape-key'));
    if (i < times - 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export const sendKeys = (
  sessionName: string,
  rawKeys: string,
  caller?: string,
  options?: { readonly submit?: SubmitMode },
): Effect.Effect<void, TmuxError | MessageDeliveryFailed> =>
  Effect.tryPromise({
    try: async () => {
      validateSessionName(sessionName);
      // PAN-7970: a bare name matches by prefix; the paste and the submit must miss rather than reach a sibling.
      const target = exactPaneTarget(sessionName);
      // PAN-4292: a steer submits (and resubmits) with the send-now chord, never Enter.
      const submitKeys = tmuxSubmitKeys(options?.submit);
      const submitLabel = options?.submit === 'steer' ? 'Steer' : 'Enter';
      const keys = sanitizePanePasteText(rawKeys); // PAN-6231: the pane and the checks below get the sanitized text.
      logSendKeys(sessionName, keys, caller);
      const sendId = randomUUID();
      const tmpFile = join(tmpdir(), `pan-sendkeys-${sendId}.txt`);
      const bufferName = `pan-${sendId}`;

      try {
        await writeFile(tmpFile, keys, 'utf-8');
        await tmuxExecAsync(['load-buffer', '-b', bufferName, tmpFile], { encoding: 'utf-8' });

        const verifyLine = deliveryVerifyLine(keys);
        // PAN-3261: look for a menu BEFORE our own paste lands. Pasted text
        // renders below a menu, so a later snapshot can report a live one as
        // absent. PAN-7057: refuse here, for every text: a pasted digit can
        // pick a row, and an earlier copy of the text on screen makes the paste
        // look verified, which would lead straight to Enter.
        const before = await capturePane(sessionName, 90).catch(() => '');
        if (paneHasBlockingChoiceMenu(before)) {
          throw new MessageDeliveryFailed(
            `Delivery to ${sessionName} aborted: a menu or permission prompt is on screen, and the message or its Enter would answer it. Nothing was typed`,
            sessionName,
            before,
          );
        }

        await tmuxExecAsync(['paste-buffer', '-b', bufferName, '-p', '-t', target], { encoding: 'utf-8' });
        // 1.5s per attempt × 2 attempts = 3s worst case. The previous 8s × 2 = 16s
        // caused user-visible "Enter not sent" lag whenever the 10-line tail check
        // missed the verify line (e.g. tall Claude input box or wrapped paste).
        const VERIFY_TIMEOUT_MS = 1_500;
        const VERIFY_INTERVAL_MS = 50;
        const PASTE_MAX_ATTEMPTS = 2;
        let pasteVerified = false;

        if (verifyLine.length >= 3) {
          attemptLoop: for (let attempt = 1; attempt <= PASTE_MAX_ATTEMPTS; attempt++) {
            const verifyStart = Date.now();
            const deadline = verifyStart + VERIFY_TIMEOUT_MS;
            while (Date.now() < deadline) {
              const pane = await capturePane(sessionName, 10);
              if (pane.includes(verifyLine.slice(0, 40))) {
                pasteVerified = true;
                const elapsed = Date.now() - verifyStart;
                const minDelay = 600;
                if (elapsed < minDelay) {
                  await new Promise(r => setTimeout(r, minDelay - elapsed));
                }
                break attemptLoop;
              }
              await new Promise(r => setTimeout(r, VERIFY_INTERVAL_MS));
            }

            // Wide-window fallback on every attempt (including the last) so we
            // catch pastes that landed off-screen of the 10-line tail before
            // giving up and stranding Enter.
            const wideCheck = await capturePane(sessionName, 200);
            if (wideCheck.includes(verifyLine.slice(0, 40))) {
              pasteVerified = true;
              break attemptLoop;
            }

            if (attempt < PASTE_MAX_ATTEMPTS) {
              console.warn(`[tmux] Paste not visible on ${sessionName} after ${VERIFY_TIMEOUT_MS}ms (attempt ${attempt}/${PASTE_MAX_ATTEMPTS}) — re-pasting buffer.`);
              await tmuxExecAsync(['paste-buffer', '-b', bufferName, '-p', '-t', target], { encoding: 'utf-8' });
            }
          }
        } else {
          const delayMs = Math.max(600, Math.min(3000, keys.split('\n').length * 15 + Math.floor(keys.length / 1000) * 50));
          await new Promise(r => setTimeout(r, delayMs));
          pasteVerified = true;
        }

        if (!pasteVerified) {
          const snapshot = await capturePane(sessionName, 90);
          // A blocking menu swallowed the paste, and Enter would confirm ITS
          // highlighted row — at the resume gate, "Resume from summary" over
          // the operator's "as-is" (PAN-3212). Never answer a menu we did not
          // open; see the delivery-cascade section in CLAUDE.md. This one came
          // up after the pre-paste look.
          if (paneHasBlockingChoiceMenu(snapshot)) {
            throw new MessageDeliveryFailed(
              `Delivery to ${sessionName} aborted: the pane is blocked on a choice menu, so the paste never reached the composer and Enter would answer that menu`,
              sessionName,
              snapshot,
            );
          }
          console.warn(`[tmux] Paste verification failed for ${sessionName} after ${PASTE_MAX_ATTEMPTS} attempts × ${VERIFY_TIMEOUT_MS}ms. Sending Enter anyway to avoid orphaned input. Snapshot:\n${snapshot.slice(0, 500)}`);
        }

        // PAN-7057: a working agent can ask for permission while the paste settles.
        const beforeSubmit = await capturePane(sessionName, 90).catch(() => '');
        if (parsePermissionPrompt(beforeSubmit)) {
          throw new MessageDeliveryFailed(
            `Delivery to ${sessionName} aborted: a permission prompt came up after the paste, and ${submitLabel} would answer it`,
            sessionName,
            beforeSubmit,
          );
        }
        await tmuxExecAsync(['send-keys', '-t', target, ...submitKeys], { encoding: 'utf-8' });
        logSendKeys(sessionName, pasteVerified ? `[${submitLabel} sent]` : `[${submitLabel} sent (unverified paste)]`, caller);

        if (verifyLine.length >= 3) {
          const SUBMIT_TIMEOUT_MS = 2_000;
          const submitDeadline = Date.now() + SUBMIT_TIMEOUT_MS;
          let stillPendingSubmit = true;
          while (Date.now() < submitDeadline) {
            const pane = await capturePane(sessionName, 5);
            if (!pane.includes(verifyLine.slice(0, 40))) {
              stillPendingSubmit = false;
              break;
            }
            await new Promise(r => setTimeout(r, VERIFY_INTERVAL_MS));
          }
          if (stillPendingSubmit && parsePermissionPrompt(await capturePane(sessionName, 90).catch(() => ''))) {
            console.warn(`[tmux] A permission prompt is on ${sessionName}; not sending ${submitLabel} again.`);
          } else if (stillPendingSubmit) {
            console.warn(`[tmux] Submitted text still visible on ${sessionName} after ${SUBMIT_TIMEOUT_MS}ms; sending ${submitLabel} once more.`);
            await tmuxExecAsync(['send-keys', '-t', target, ...submitKeys], { encoding: 'utf-8' });
            logSendKeys(sessionName, `[${submitLabel} resent after submit verification timeout]`, caller);
          }
        }
      } finally {
        await unlink(tmpFile).catch(() => {});
        await tmuxExecAsync(['delete-buffer', '-b', bufferName], { encoding: 'utf-8' }).catch(() => {});
      }
    },
    catch: (cause) => cause instanceof MessageDeliveryFailed ? cause : toTmuxError('send-keys', cause),
  });

/**
 * Pastes a secret, such as a sign-in code, and presses Enter (PAN-8447). It goes to tmux through standard input, so no
 * argument, file or log holds it, and no error does. Every other text goes through `sendKeys`, which checks the pane.
 */
export async function pasteSecretAsync(sessionName: string, secret: string): Promise<void> {
  const target = exactPaneTarget(sessionName);
  const bufferName = `pan-${randomUUID()}`;
  const mode = getTmuxConfigMode();
  await ensureTmuxContextPreparedAsync(mode);
  try {
    const loading = execFileAsync('tmux', [...getTmuxContextArgsForMode(mode), 'load-buffer', '-b', bufferName, '-'], BOUNDED_TMUX_CHILD);
    // A tmux that ends before it reads breaks the pipe; its exit code says so below.
    loading.child.stdin?.on('error', () => undefined);
    loading.child.stdin?.end(secret);
    await loading;
    await tmuxExecAsync(['paste-buffer', '-d', '-p', '-b', bufferName, '-t', target], BOUNDED_TMUX_CHILD);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tmuxExecAsync(['send-keys', '-t', target, 'Enter'], BOUNDED_TMUX_CHILD);
  } catch {
    await tmuxExecAsync(['delete-buffer', '-b', bufferName], BOUNDED_TMUX_CHILD).catch(() => undefined);
    throw new Error(`The secret could not be typed into ${sessionName}`);
  }
}

export const isPaneDead = (
  sessionName: string,
): Effect.Effect<boolean, TmuxError> =>
  Effect.gen(function* () {
    const values = yield* Effect.promise(() => listPaneValues(sessionName, '#{pane_dead}'));
    return values.some(v => v === '1');
  }).pipe(Effect.catch(() => Effect.succeed(false)));

export const getAgentSessions = (): Effect.Effect<readonly TmuxSession[], TmuxError> =>
  listSessions().pipe(
    Effect.map((sessions) => sessions.filter(s => s.name.startsWith('agent-'))),
  );
