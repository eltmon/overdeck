import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import {
  CodexAuthCheckError,
  checkCodexAuthStatus,
  getNativeCodexAuthPath,
  type CheckCodexAuthOptions,
} from '../../../lib/codex-auth.js';
import { scanCodexAuthFailures } from '../../../lib/codex/auth-failure-scan.js';
import { FsError } from '../../../lib/errors.js';
import { bridgeCodexAuthToCliproxy, getCliproxyAuthDir } from '../../../lib/cliproxy.js';
import { dashboardTerminalExists, listDashboardTerminals, openDashboardTerminal } from '../../../lib/terminal-backends/dashboard-terminal.js';
import { getDashboardApiUrl } from '../../../lib/config.js';
import { resolveExecutable } from '../../../lib/harness-binary.js';
import { claudeProgramEnv } from '../../../lib/windows/git-bash.js';
import { validateOrigin } from './origin-validation.js';

// ─── Re-auth session registry ──────────────────────────────────────────────────

interface ReauthSession {
  terminalToken: string;
  statusToken: string;
  createdAt: number;
  /** PAN-6058: a plan-usage sign-in terminal; the Codex re-auth route never adopts one. */
  purpose: 'codex-reauth' | 'plan-usage-sign-in';
}

const reauthSessions = new Map<string, ReauthSession>();
const SESSION_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  return text ? JSON.parse(text) as Record<string, unknown> : {};
});

function rejectInvalidOrigin(request: HttpServerRequest.HttpServerRequest): ReturnType<typeof jsonResponse> | null {
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) {
    return jsonResponse({ error: originCheck.error }, { status: 403 });
  }
  return null;
}

// macOS and Windows always have a GUI browser — DISPLAY/WAYLAND_DISPLAY are
// X11/Wayland variables that never exist there, so checking them alone
// misclassified every Mac as headless and forced the manual device-code flow.
function isHeadlessHost(): boolean {
  return process.platform !== 'darwin' && process.platform !== 'win32' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

function generateReauthSession(
  purpose: ReauthSession['purpose'] = 'codex-reauth',
  prefix = 'reauth-',
): { sessionName: string; terminalToken: string; statusToken: string } {
  const sessionName = `${prefix}${randomUUID()}`;
  const terminalToken = randomUUID();
  const statusToken = randomUUID();
  reauthSessions.set(sessionName, { terminalToken, statusToken, createdAt: Date.now(), purpose });
  return { sessionName, terminalToken, statusToken };
}

function getLiveReauthSession(sessionName: string): ReauthSession | undefined {
  const session = reauthSessions.get(sessionName);
  if (!session) return undefined;
  if (Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
    reauthSessions.delete(sessionName);
    return undefined;
  }
  return session;
}

function validateReauthStatusToken(sessionName: string, token: string): boolean {
  const session = getLiveReauthSession(sessionName);
  return !!session && session.statusToken === token;
}

function cleanupExpiredReauthSessions(): void {
  const now = Date.now();
  for (const [name, session] of reauthSessions.entries()) {
    if (now - session.createdAt > SESSION_MAX_AGE_MS) {
      reauthSessions.delete(name);
    }
  }
}

export function consumeReauthTerminalToken(sessionName: string, token: string | undefined): boolean {
  const session = getLiveReauthSession(sessionName);
  return !!session && !!token && session.terminalToken === token;
}

function buildTerminalCookie(sessionName: string, terminalToken: string): string {
  const value = encodeURIComponent(`${sessionName}:${terminalToken}`);
  const secure = getDashboardApiUrl().startsWith('https://') ? '; Secure' : '';
  return `pan_codex_reauth=${value}; HttpOnly; SameSite=Strict; Path=/ws/terminal; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}${secure}`;
}

async function readBridgedCodexCredential(): Promise<{ accessToken: string | null; mtimeMs: number | null }> {
  const path = join(getCliproxyAuthDir(), 'codex-primary.json');
  try {
    const [raw, fileStat] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    const parsed = JSON.parse(raw) as { access_token?: unknown };
    return {
      accessToken: typeof parsed.access_token === 'string' ? parsed.access_token : null,
      mtimeMs: fileStat.mtimeMs,
    };
  } catch {
    return { accessToken: null, mtimeMs: null };
  }
}

// ─── Route: GET /api/settings/codex-auth ───────────────────────────────────────

async function mtimeMsOrNull(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Re-bridge ~/.codex/auth.json into CLIProxy's codex-primary.json when the native
 * store was written after the bridged copy (or the copy is missing). A `codex
 * login` run in the operator's own terminal heals only the native store; without
 * this the stale bridged copy keeps the banner red until a dashboard restart.
 * Two stats per poll; best effort, never fails the status read.
 */
async function rebridgeCodexAuthIfNativeNewer(): Promise<void> {
  const [nativeMtimeMs, bridgedMtimeMs] = await Promise.all([
    mtimeMsOrNull(getNativeCodexAuthPath()),
    mtimeMsOrNull(join(getCliproxyAuthDir(), 'codex-primary.json')),
  ]);
  if (nativeMtimeMs === null) return;
  if (bridgedMtimeMs !== null && bridgedMtimeMs >= nativeMtimeMs) return;
  try {
    await bridgeCodexAuthToCliproxy();
  } catch {
    // Best effort: the status read below still reports what is on disk.
  }
}

/** Bridge checkCodexAuthStatus into a route, keeping its message in a 500 body. */
const checkCodexAuth = (options: CheckCodexAuthOptions) =>
  Effect.tryPromise({
    try: () => checkCodexAuthStatus(options),
    catch: (cause) => new CodexAuthCheckError({
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    }),
  });

/** The body of `GET /api/settings/codex-auth`; `page-status.ts` watches it too (PAN-7177). */
export const codexAuthStatus = Effect.gen(function* () {
  // PAN-5633: the burned signal is a failed turn in a live Codex session's rollout.
  yield* Effect.promise(() => rebridgeCodexAuthIfNativeNewer());
  // A failed scan (a database error) degrades to the static status instead of a 500.
  const authFailures = yield* Effect.promise(() => scanCodexAuthFailures().catch(() => []));
  return yield* checkCodexAuth({ authFailures });
});

const getCodexAuthRoute = HttpRouter.add(
  'GET',
  '/api/settings/codex-auth',
  httpHandler(codexAuthStatus.pipe(Effect.map((status) => jsonResponse(status)))),
);

// ─── Route: POST /api/settings/codex-reauth ────────────────────────────────────

async function getExistingLiveReauthSession(): Promise<{ sessionName: string; session: ReauthSession } | null> {
  cleanupExpiredReauthSessions();
  const sessions = await listDashboardTerminals('reauth-');
  for (const [sessionName, session] of reauthSessions.entries()) {
    if (session.purpose === 'codex-reauth' && sessions.includes(sessionName)) return { sessionName, session };
  }
  return null;
}

/** On Windows npm installs into folders that no PATH holds, so the folders of the found `codex.exe` and `claude.exe` go first. */
async function signInPath(): Promise<string> {
  const path = process.env.PATH || '';
  if (process.platform !== 'win32') return path;
  const programs = await Promise.all(['codex', 'claude'].map((binary) => resolveExecutable(binary)));
  return [...programs.flatMap((program) => (program ? [win32.dirname(program)] : [])), path].join(';');
}

/** With `reauth-` at its start `/ws/terminal` wants the one-time cookie for it too. */
export const HIDDEN_AUTH_TERMINAL_PREFIX = 'reauth-hidden-';

/** Without these a program finds no browser. The tmux server can be older than the desktop session, so it may not have them. */
function screenEnv(): Record<string, string> {
  const names = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'BROWSER'];
  return Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
}

/**
 * No page opens on the screen of the server: nobody sits there (PAN-8447). The tmux server has variables of its own, so
 * leaving them out is not enough.
 */
const NO_SCREEN_ENV = { DISPLAY: '', WAYLAND_DISPLAY: '', BROWSER: 'true' };

/**
 * PAN-6058: open a dashboard terminal running a fixed sign-in command (the
 * CLI's own login writes its credentials; Overdeck never does). The session
 * keeps the `reauth-` prefix, so `/ws/terminal` admits it only with the
 * one-time cookie this returns. `command` must be built on the server from a
 * fixed table; no request text may reach it. `hidden`: nobody looks at it, and the
 * command opens the page in the browser itself (PAN-8317), or with `screen: false` opens none.
 */
export async function startAuthTerminal(
  command: string,
  { hidden = false, screen = true }: { hidden?: boolean; screen?: boolean } = {},
): Promise<{ sessionName: string; cookie: string }> {
  cleanupExpiredReauthSessions();
  const { sessionName, terminalToken } = generateReauthSession('plan-usage-sign-in', hidden ? HIDDEN_AUTH_TERMINAL_PREFIX : undefined);
  try {
    const env = { PATH: await signInPath(), ...(await claudeProgramEnv()), ...(!screen ? NO_SCREEN_ENV : hidden ? screenEnv() : {}) };
    await openDashboardTerminal({ name: sessionName, cwd: homedir(), command, env });
  } catch (err) {
    reauthSessions.delete(sessionName);
    throw err;
  }
  return { sessionName, cookie: buildTerminalCookie(sessionName, terminalToken) };
}

/** The cookie that opens the terminal of `startAuthTerminal` in a window later, or null when it is too old. */
export function authTerminalCookie(sessionName: string): string | null {
  const session = getLiveReauthSession(sessionName);
  return session ? buildTerminalCookie(sessionName, session.terminalToken) : null;
}

/** The same headless test the Codex re-auth route uses (PAN-6058 sign-in commands). */
export function isHeadlessAuthHost(): boolean {
  return isHeadlessHost();
}

const postCodexReauthRoute = HttpRouter.add(
  'POST',
  '/api/settings/codex-reauth',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originError = rejectInvalidOrigin(request);
      if (originError) return originError;

      const existing = yield* Effect.promise(() => getExistingLiveReauthSession());
      if (existing) {
        const headless = isHeadlessHost();
        existing.session.terminalToken = randomUUID();
        return jsonResponse(
          { sessionName: existing.sessionName, statusToken: existing.session.statusToken, headless, existing: true },
          { headers: { 'Set-Cookie': buildTerminalCookie(existing.sessionName, existing.session.terminalToken) } },
        );
      }

      const { sessionName, terminalToken, statusToken } = generateReauthSession();

      const headless = isHeadlessHost();
      const command = headless ? 'codex login --device-auth' : 'codex login';

      const env = { PATH: yield* Effect.promise(() => signInPath()) };
      yield* Effect.promise(() => openDashboardTerminal({ name: sessionName, cwd: homedir(), command, env }));

      return jsonResponse(
        { sessionName, statusToken, headless },
        { headers: { 'Set-Cookie': buildTerminalCookie(sessionName, terminalToken) } },
      );
    }),
  ),
);

// ─── Route: POST /api/settings/codex-reauth/status ─────────────────────────────

const postCodexReauthStatusRoute = HttpRouter.add(
  'POST',
  '/api/settings/codex-reauth/status',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originError = rejectInvalidOrigin(request);
      if (originError) return originError;

      const body = yield* readJsonBody;
      const sessionName = typeof body.session === 'string' ? body.session : '';
      const token = typeof body.token === 'string' ? body.token : '';
      const session = getLiveReauthSession(sessionName);

      if (!validateReauthStatusToken(sessionName, token) || !session) {
        return jsonResponse({ completed: true, success: false, error: 'Re-auth session expired or invalid' });
      }

      // Not an agent check (PAN-5652): the re-auth login runs in its own terminal.
      const exists = yield* Effect.promise(() => dashboardTerminalExists(sessionName));
      if (exists) {
        return jsonResponse({ completed: false });
      }

      const beforeCredential = yield* Effect.promise(() => readBridgedCodexCredential());
      const bridged = yield* Effect.tryPromise({
        try: () => bridgeCodexAuthToCliproxy(),
        catch: (cause) => new FsError({ path: getCliproxyAuthDir(), operation: 'bridgeCodexAuthToCliproxy', cause }),
      });
      const afterCredential = yield* Effect.promise(() => readBridgedCodexCredential());
      const refreshedCredential = bridged && (
        (beforeCredential.accessToken !== null && afterCredential.accessToken !== beforeCredential.accessToken) ||
        (afterCredential.mtimeMs !== null && afterCredential.mtimeMs >= session.createdAt)
      );
      const authFailures = yield* Effect.promise(() => scanCodexAuthFailures().catch(() => []));
      const authStatus = yield* checkCodexAuth({
        ...(refreshedCredential ? { ignoreBurnBefore: session.createdAt } : {}),
        authFailures,
      });
      if (!refreshedCredential || authStatus.status !== 'valid') {
        return jsonResponse({
          completed: true,
          success: false,
          authStatus,
          error: !bridged ? 'Codex credentials were not bridged' : ((authStatus as { message?: string }).message || `Codex authentication is ${authStatus.status}`),
        });
      }

      reauthSessions.delete(sessionName);
      return jsonResponse({ completed: true, success: true, authStatus });
    }),
  ),
);

export const codexAuthRouteLayer = Layer.mergeAll(
  getCodexAuthRoute,
  postCodexReauthRoute,
  postCodexReauthStatusRoute,
);
