import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';
import {
  hasCliproxyAccounts,
  isCliproxyRunning,
  isCliproxyInstalled,
  isCliproxyUpToDate,
  installCliproxy,
  restartCliproxy,
  stopCliproxy,
  startCliproxy,
  readPidFile,
  CliproxyError,
} from '../../../lib/cliproxy.js';
import {
  getPoolSnapshot,
  readPoolSnapshot,
} from '../../../lib/cliproxy-routing.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { heldAtStart, onStartHoldReleased } from '../../../lib/network/start-hold.js';
import { cliproxyNeeded } from '../services/cliproxy-need.js';
import { PLAN_USAGE_FIXTURE_ENV, startPlanUsageService } from '../services/plan-usage-service.js';

/** Run one cliproxy lifecycle step in a route, keeping its message in a 500 body. */
const cliproxyStep = (operation: string, run: () => Promise<void>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new CliproxyError({
      operation,
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    }),
  });

// ─── In-memory status cache (dashboard-server singleton) ──────────────────────

export interface CliproxyStatus {
  running: boolean;
  /** It is a fault that it does not run: a model goes through it (PAN-8132), an account is signed in through it, and its first download is over (PAN-8159). */
  needed: boolean;
  pid: number | null;
  checkedAt: string;
}

let lastStatus: CliproxyStatus | null = null;
/** The watchdog's last download of a missing CLIProxy failed. `startCliproxy` copies a Codex sign-in before it downloads, so an account alone does not say that. */
let downloadFailed = false;
/** The watchdog is getting a missing CLIProxy: its binary is there a moment before it runs. */
let firstStartRuns = false;

export function getCachedCliproxyStatus(): CliproxyStatus | null {
  return lastStatus;
}

/** The body of `GET /api/cliproxy/status`; `page-status.ts` watches it too (PAN-7177). */
export async function refreshStatus(): Promise<CliproxyStatus> {
  const [running, modelNeedsIt] = await Promise.all([isCliproxyRunning(), cliproxyNeeded()]);
  const pid = readPidFile();
  const needed = modelNeedsIt && await hasCliproxyAccounts() && (downloadFailed || (isCliproxyInstalled() && !firstStartRuns));
  lastStatus = { running, needed, pid, checkedAt: new Date().toISOString() };
  return lastStatus;
}

// ─── Watchdog ─────────────────────────────────────────────────────────────────

const INSTALL_RETRY_COOLDOWN_MS = 5 * 60_000;

/** Start a background interval that checks CLIProxy health every 30s and
 *  auto-restarts it if it went down. A missing one is installed only when a model needs it. */
export function startCliproxyWatchdog(): void {
  const intervalMs = 30_000;
  let lastInstallAttemptAt = 0;
  let tickInFlight = false;
  let isDownloadAllowed = false;
  onStartHoldReleased(() => { isDownloadAllowed = true; });

  async function tick(): Promise<void> {
    if (tickInFlight) return;
    tickInFlight = true;
    try {
      await refreshStatus();
      if (!lastStatus?.running) {
        // Not `needed` of the status: that is false until the first download is over.
        if (!isCliproxyInstalled() && !(await cliproxyNeeded())) return;
        const now = Date.now();
        // PAN-7396: a start of a missing or outdated CLIProxy downloads it first.
        if (!isDownloadAllowed && !(await isCliproxyUpToDate())
          && (heldAtStart({ kind: 'download', id: 'cliproxy', label: 'CLIProxy download', issueId: null }) || isLowData())) return;
        if (!isCliproxyInstalled() && now - lastInstallAttemptAt < INSTALL_RETRY_COOLDOWN_MS) {
          return;
        }
        if (!isCliproxyInstalled()) lastInstallAttemptAt = now;
        console.log('[cliproxy-watchdog] CLIProxy is down, attempting auto-restart...');
        firstStartRuns = !isCliproxyInstalled();
        try {
          await restartCliproxy();
          downloadFailed = false;
        } catch (err) {
          downloadFailed = !isCliproxyInstalled();
          throw err;
        } finally {
          firstStartRuns = false;
        }
        await refreshStatus();
        if (lastStatus?.running) {
          console.log('[cliproxy-watchdog] CLIProxy auto-restarted successfully');
        } else {
          console.error('[cliproxy-watchdog] CLIProxy auto-restart failed');
        }
      }
    } catch (err) {
      console.error('[cliproxy-watchdog] Error during health check:', err);
    } finally {
      tickInFlight = false;
    }
  }

  // Fire initial check immediately (non-blocking)
  void tick();
  setInterval(() => void tick(), intervalMs);
}

/**
 * Host dashboards supervise CLIProxy and run the plan-usage service, which
 * reads the pool and applies reset-first routing (PAN-5278, PAN-6054).
 * Read-only peer dashboards do neither, except that a peer started with
 * OVERDECK_PLAN_USAGE_FIXTURE runs the service in fixture mode (no upstream
 * calls, no routing) so UAT can screenshot the usage widget (D-17).
 */
export function startCliproxyWatchdogForDashboard(
  isPeerDashboard: boolean,
  startWatchdog: () => void = startCliproxyWatchdog,
  startRouting: () => void = startPlanUsageService,
): boolean {
  if (isPeerDashboard) {
    if (process.env[PLAN_USAGE_FIXTURE_ENV]) startRouting();
    return false;
  }
  startWatchdog();
  startRouting();
  return true;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

const getCliproxyStatusRoute = HttpRouter.add(
  'GET',
  '/api/cliproxy/status',
  httpHandler(
    Effect.promise(async () => jsonResponse(await refreshStatus())),
  ),
);

/** The accounts route reads upstream usage at most once per this age (PAN-5278). */
export const CLIPROXY_ACCOUNTS_MAX_AGE_MS = 5 * 60_000;

/**
 * GET /api/cliproxy/accounts — the CLIProxy pool snapshot (accounts, usage
 * windows, priorities). Serves the in-memory snapshot while it is younger than
 * 5 minutes; `?refresh=1`, no snapshot yet, or an older one reads a fresh one.
 * Read-only: only the controller tick on a host dashboard writes priorities.
 */
const getCliproxyAccountsRoute = HttpRouter.add(
  'GET',
  '/api/cliproxy/accounts',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const urlOpt = HttpServerRequest.toURL(request);
      const refresh = Option.isSome(urlOpt) && urlOpt.value.searchParams.get('refresh') === '1';
      const cached = getPoolSnapshot();
      const fresh = cached !== null
        && Date.now() - Date.parse(cached.checkedAt) < CLIPROXY_ACCOUNTS_MAX_AGE_MS;
      const snapshot = refresh || !cached || !fresh
        ? yield* Effect.promise(() => readPoolSnapshot())
        : cached;
      return jsonResponse(snapshot);
    }),
  ),
);

const postCliproxyRestartRoute = HttpRouter.add(
  'POST',
  '/api/cliproxy/restart',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const urlOpt = HttpServerRequest.toURL(request);
      const searchParams = Option.isSome(urlOpt)
        ? urlOpt.value.searchParams
        : new URLSearchParams();
      const force = searchParams.get('force') === 'true' || searchParams.get('force') === '1';

      if (force) {
        // Force-reinstall: stop, redownload binary at the pinned version, restart.
        // Required when bumping CLIPROXY_RELEASE_VERSION — otherwise install* skips
        // because the old binary is still on disk.
        yield* cliproxyStep('stopCliproxy', () => stopCliproxy());
        yield* cliproxyStep('installCliproxy', () => installCliproxy(true));
        yield* cliproxyStep('startCliproxy', () => startCliproxy({ download: true }));
      } else {
        yield* cliproxyStep('restartCliproxy', () => restartCliproxy({ download: true }));
      }

      yield* Effect.promise(() => refreshStatus());
      const status = lastStatus ?? {
        running: false,
        needed: false,
        pid: null,
        checkedAt: new Date().toISOString(),
      };
      return jsonResponse({ success: status.running, status, forced: force });
    }),
  ),
);

export const cliproxyRouteLayer = Layer.mergeAll(
  getCliproxyStatusRoute,
  getCliproxyAccountsRoute,
  postCliproxyRestartRoute,
);
