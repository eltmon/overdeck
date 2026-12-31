/**
 * Embedded dashboard server management.
 *
 * Spawns dist/dashboard/server.js (or the packaged equivalent) as a child
 * process, passing config via environment variables. Supports exponential-
 * backoff restart on crash. Graceful shutdown on app quit.
 *
 * Bootstrap config passed via env vars:
 *   OVERDECK_PORT        — TCP port for HTTP + WS
 *   OVERDECK_AUTH_TOKEN  — random hex token (future: auth middleware)
 *   OVERDECK_MODE        — "desktop" (enables desktop-specific behaviours)
 *   OVERDECK_NO_BROWSER  — "1" (suppresses auto browser open)
 *   HOST — never set here: with OVERDECK_MODE=desktop the server binds 127.0.0.1 (PAN-5758);
 *   HOST in ~/.overdeck.env (or the launching environment) overrides it.
 *   OVERDECK_DESKTOP_BROWSER_EVENTS_FD / _COMMANDS_FD — "3" / "4": the desktop channel
 *   (PAN-6050 D-3). The child inherits two extra pipes: the desktop writes browser events
 *   on fd 3 and reads the server's commands from fd 4, one JSON object per line.
 */

import * as ChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { encodeDesktopBrowserLine } from "@overdeck/contracts";

import type { DesktopBrowserHost } from "./browser/desktop-browser-host.js";
import { resolveServerEntry, resolveServerStaticDir } from "./main.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const BASE_PORT = 7825;
const MAX_RESTART_DELAY_MS = 30_000;
const MAX_RESTART_ATTEMPTS = 8;
const SIGTERM_GRACE_MS = 3_000;
// PAN-8277: a first start on a slow computer takes longer than the usual one.
const SLOW_START_NOTICE_MS = 10_000;
const START_LIMIT_MS = 90_000;

// ─── State ────────────────────────────────────────────────────────────────────

let serverProcess: ChildProcess.ChildProcess | null = null;
let restartAttempt = 0;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let waitInterval: ReturnType<typeof setInterval> | null = null;
let quitting = false;

// Callbacks so main.ts can react to server-ready / URL changes
let onReadyCallback: ((port: number, wsUrl: string) => void) | null = null;
/** Cleared once called: one notice for each startServer call. */
let onSlowCallback: (() => void) | null = null;

/** PAN-6050: the native browser host each server child talks to over fds 3 and 4. */
let browserHost: DesktopBrowserHost | null = null;

export function setDesktopBrowserHost(host: DesktopBrowserHost | null): void {
  browserHost = host;
}

/** fd 3 (events, desktop → server) and fd 4 (commands, server → desktop) of the child. */
export const DESKTOP_BROWSER_STDIO = ["ignore", "pipe", "pipe", "pipe", "pipe"] as const;

/** Connects the host to one server child; the returned function disconnects it. */
function connectBrowserHost(child: ChildProcess.ChildProcess): () => void {
  const host = browserHost;
  const events = child.stdio?.[3] as Writable | null | undefined;
  const commands = child.stdio?.[4] as Readable | null | undefined;
  if (!host || !events || !commands) return () => {};
  // A child that dies mid-write leaves EPIPE here; the exit handler cleans up.
  events.on("error", () => {});
  const lines = Readline.createInterface({ input: commands, crlfDelay: Infinity });
  lines.on("line", (line) => host.handleCommandLine(line));
  host.connect((event) => {
    if (!events.destroyed && events.writable) events.write(encodeDesktopBrowserLine(event));
  });
  return () => {
    lines.close();
    host.disconnect();
    // D-4: the server's tabs restore afresh, so every native guest closes.
    host.closeAll("renderer-gone");
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function randomHex(bytes: number): string {
  return Crypto.randomBytes(bytes).toString("hex");
}

function resolvePort(): number {
  // Each restart attempt increments the port to avoid EADDRINUSE during quick restarts
  return BASE_PORT + (restartAttempt % 10);
}

// ─── Start / Stop ─────────────────────────────────────────────────────────────

export function startServer(onReady: (port: number, wsUrl: string) => void, onSlow?: () => void): void {
  // Reset quit flag so manual restarts (after stopServer) can re-spawn.
  // The app-quit path sets isQuitting in main.ts before stopServer, so this
  // only un-latches the flag when the caller intends a real restart.
  quitting = false;
  // A deliberate (re)start gets a fresh crash budget.
  restartAttempt = 0;
  onReadyCallback = onReady;
  onSlowCallback = onSlow ?? null;
  spawnServer();
}

function spawnServer(): void {
  if (quitting) return;

  const entry = resolveServerEntry();
  if (!FS.existsSync(entry)) {
    console.error(`[desktop/server] Server entry not found: ${entry}`);
    console.error("[desktop/server] Run 'npm run build' to build the dashboard server first.");
    return;
  }

  const port = resolvePort();
  const authToken = randomHex(32);

  const child = ChildProcess.spawn(
    process.execPath,        // Node.js binary (same version Electron bundles)
    [entry],
    {
      env: {
        ...process.env,
        // The server's config reads API_PORT || PORT (src/dashboard/server/config.ts)
        API_PORT: String(port),
        OVERDECK_PORT: String(port),
        // PAN-5756: the exact origin the window loads, so the server's own absolute links
        // (and child processes' dashboard calls) use it, never a localhost alias.
        DASHBOARD_URL: `http://127.0.0.1:${port}`,
        // Packaged layout puts the frontend at resources/server/public, which
        // the server cannot derive from its own bundle path (it assumes a
        // repo-root dist/dashboard/public layout).
        OVERDECK_FRONTEND_DIR: resolveServerStaticDir() ?? undefined,
        OVERDECK_AUTH_TOKEN: authToken,
        OVERDECK_MODE: "desktop",
        OVERDECK_NO_BROWSER: "1",
        // Terminal settings for Claude Code / tmux rendering
        TERM: process.env.TERM || "xterm-256color",
        COLORTERM: process.env.COLORTERM || "truecolor",
        LANG: process.env.LANG || "en_US.UTF-8",
        // process.execPath is the Electron binary; without this flag a
        // packaged app ignores [entry] and boots the full desktop app again,
        // fork-bombing the machine (PAN-2559).
        ELECTRON_RUN_AS_NODE: "1",
        OVERDECK_DESKTOP_BROWSER_EVENTS_FD: "3",
        OVERDECK_DESKTOP_BROWSER_COMMANDS_FD: "4",
      } as NodeJS.ProcessEnv,
      stdio: [...DESKTOP_BROWSER_STDIO],
    },
  );

  serverProcess = child;
  let stopWaiting: (() => void) | undefined;
  const disconnectBrowserHost = connectBrowserHost(child);

  child.stdout?.on("data", (chunk: Buffer) => {
    process.stdout.write(`[server] ${chunk}`);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(`[server] ${chunk}`);
  });

  child.on("spawn", () => {
    console.log(`[desktop/server] spawned pid=${child.pid} port=${port}`);
    // Wait for server to be listening before signalling ready
    stopWaiting = waitForServer(`http://127.0.0.1:${port}`, (healthy) => {
      console.log(`[desktop/server] ready on port ${port} (healthy=${String(healthy)})`);
      if (healthy) {
        // A confirmed-healthy boot resets the crash budget so the cap only
        // counts consecutive failures.
        restartAttempt = 0;
      }
      onReadyCallback?.(port, `ws://127.0.0.1:${port}`);
    });
  });

  child.on("exit", (code, signal) => {
    serverProcess = null;
    stopWaiting?.();
    disconnectBrowserHost();
    console.warn(`[desktop/server] exited code=${String(code)} signal=${String(signal)}`);
    if (!quitting) {
      scheduleRestart();
    }
  });

  child.on("error", (err) => {
    console.error("[desktop/server] spawn error:", err);
    serverProcess = null;
    disconnectBrowserHost();
    if (!quitting) scheduleRestart();
  });
}

/**
 * Asks the server for its health until it answers. `callback(false)` comes once when the
 * limit passed, so that the window opens; the asking goes on, and the first healthy answer
 * brings `callback(true)`. The caller stops it with the returned function when its child ends.
 */
function waitForServer(url: string, callback: (healthy: boolean) => void): () => void {
  // Only one poller may be live: a crash-restart spawns a new child on a new
  // port, and a stale poller's late callback would clobber serverUrl with the
  // dead port (and, pre-PAN-2570, open another window).
  if (waitInterval) clearInterval(waitInterval);
  const start = Date.now();
  let limitReported = false;
  const stop = (): void => {
    clearInterval(interval);
    if (waitInterval === interval) waitInterval = null;
  };
  const interval = setInterval(() => {
    const waited = Date.now() - start;
    if (waited >= SLOW_START_NOTICE_MS && onSlowCallback) {
      const notify = onSlowCallback;
      onSlowCallback = null;
      notify();
    }
    if (waited >= START_LIMIT_MS && !limitReported) {
      limitReported = true;
      callback(false); // call anyway — server might still come up
    }
    fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })
      .then((r) => {
        // An answer that arrives after the poller was stopped or replaced counts for nothing.
        if (r.ok && waitInterval === interval) {
          stop();
          callback(true);
        }
      })
      .catch(() => {
        /* not ready yet */
      });
  }, 500);
  waitInterval = interval;
  return stop;
}

function scheduleRestart(): void {
  if (quitting) return;
  restartAttempt++;
  if (restartAttempt > MAX_RESTART_ATTEMPTS) {
    console.error(
      `[desktop/server] server failed ${MAX_RESTART_ATTEMPTS} consecutive times — giving up. ` +
        "Use the app menu's dashboard restart to retry.",
    );
    return;
  }
  const delay = Math.min(1_000 * Math.pow(2, restartAttempt - 1), MAX_RESTART_DELAY_MS);
  console.log(`[desktop/server] restarting in ${delay}ms (attempt ${restartAttempt})`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    spawnServer();
  }, delay);
}

// ─── Graceful Shutdown ────────────────────────────────────────────────────────

export function stopServer(): void {
  quitting = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  if (waitInterval) {
    clearInterval(waitInterval);
    waitInterval = null;
  }

  const child = serverProcess;
  if (!child) return;

  serverProcess = null;
  child.kill("SIGTERM");

  // Force-kill if it doesn't exit within grace period
  const forceKill = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already dead */
    }
  }, SIGTERM_GRACE_MS);
  forceKill.unref();
}
