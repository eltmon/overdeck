import { jsonResponse } from "../http-helpers.js";
/**
 * Cloister route module — Effect HttpRouter.Layer (PAN-428 B11)
 *
 * Implements all /api/cloister/* endpoints from the Express server:
 *   GET  /api/cloister/status
 *   POST /api/cloister/start
 *   POST /api/cloister/stop
 *   POST /api/cloister/emergency-stop
 *   POST /api/cloister/resume-spawns
 *   GET  /api/cloister/spawn-status
 *   GET  /api/cloister/config   (the Slack webhook only as notifications.slack_webhook_set, PAN-5739)
 *   PUT  /api/cloister/config
 *   GET  /api/cloister/close-out
 *   PUT  /api/cloister/close-out
 *   GET  /api/cloister/close-out/disk
 *   POST /api/cloister/close-out/cleanup
 *   GET  /api/cloister/agents/health
 */

import { Data, Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { getCloisterService } from '../../../lib/cloister/service.js';
import { loadCloisterConfigSync, saveCloisterConfigSync, type CloisterConfig } from '../../../lib/cloister/config.js';
import {
  CloseOutSettingsError,
  readCloseOutSettings,
  writeCloseOutSetting,
} from '../../../lib/cloister/close-out-settings.js';
import { cleanupClosedIssueWorkspaces, collectClosedIssueWorkspaces } from '../../../lib/workspaces/closed-issue-workspaces.js';
import { emergencyBrake } from '../../../lib/cloister/concurrency.js';
import { refreshMergedIssueStates } from '../services/issue-pr-refresh.js';
import { saveAgentStateAndEmitEventProgram } from '../services/agent-projection.js';
import { getAgentState } from '../../../lib/agents.js';
import { httpHandler } from './http-handler.js';
import {
  areDurableSpawnsPaused,
  readDurableCloisterStatus,
  reloadDurableCloisterConfig,
  resumeDurableSpawns,
  startDurableCloister,
  stopDurableCloister,
} from '../services/cloister-control-surface.js';

// Read the request body as unknown JSON
const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
});

/** Tagged catch for the close-out routes (PAN-4283) — httpHandler's catchCause fallback still reads .message. */
class CloseOutRouteError extends Data.TaggedError('CloseOutRouteError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function toCloseOutRouteError(err: unknown): CloseOutRouteError {
  return new CloseOutRouteError({ message: err instanceof Error ? err.message : String(err), cause: err });
}

// ─── Route: GET /api/cloister/status ─────────────────────────────────────────

const getCloisterStatusRoute = HttpRouter.add(
  'GET',
  '/api/cloister/status',
  httpHandler(Effect.tryPromise({
    try: async () => {
      return jsonResponse(await readDurableCloisterStatus());
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: POST /api/cloister/start ─────────────────────────────────────────

const postCloisterStartRoute = HttpRouter.add(
  'POST',
  '/api/cloister/start',
  httpHandler(Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => startDurableCloister(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse({ success: true, message: 'Cloister started' });
  })),
);

// ─── Route: POST /api/cloister/stop ──────────────────────────────────────────

const postCloisterStopRoute = HttpRouter.add(
  'POST',
  '/api/cloister/stop',
  httpHandler(Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: async () => {
        await stopDurableCloister();
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse({ success: true, message: 'Cloister stopped' });
  })),
);

// ─── Route: POST /api/cloister/emergency-stop ────────────────────────────────

const postCloisterEmergencyStopRoute = HttpRouter.add(
  'POST',
  '/api/cloister/emergency-stop',
  httpHandler(Effect.gen(function* () {
    const { killedAgents, unconfirmedAgents } = yield* Effect.tryPromise({
      try: () => getCloisterService().emergencyStop(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    const ts = new Date().toISOString();
    // Both lists had their state written stopped; unconfirmed ones may still hold a live pane.
    for (const agentId of [...killedAgents, ...unconfirmedAgents]) {
      // PAN-1908: write-through projection — agents-row upsert + lifecycle event
      // append in one SQLite transaction. Cloister already stopped the agents,
      // so re-upsert the latest row to make the event atomic.
      const state = getAgentState(agentId);
      if (state) {
        yield* saveAgentStateAndEmitEventProgram(state, {
          type: 'agent.stopped',
          timestamp: ts,
          payload: { agentId, issueId: state.issueId || agentId.replace(/^agent-/, '').toUpperCase() },
        });
      }
    }
    return jsonResponse({ success: true, message: 'Emergency stop executed', killedAgents, unconfirmedAgents });
  })),
);

// ─── Route: POST /api/cloister/brake ─────────────────────────────────────────
// Emergency brake — trim running work agents down to the concurrency cap. Unlike
// emergency-stop (kills ALL agents), this stops only work agents above the cap,
// idle-first, and leaves them resumable so the deacon re-admits them as slots free.

const postCloisterBrakeRoute = HttpRouter.add(
  'POST',
  '/api/cloister/brake',
  httpHandler(Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () => emergencyBrake(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    const ts = new Date().toISOString();
    for (const agentId of result.stopped) {
      // PAN-1908: write-through projection — agents-row upsert + lifecycle event
      // append in one SQLite transaction. emergencyBrake already stopped the
      // agents, so re-upsert the latest row to make the event atomic.
      const state = getAgentState(agentId);
      if (state) {
        yield* saveAgentStateAndEmitEventProgram(state, {
          type: 'agent.stopped',
          timestamp: ts,
          payload: { agentId, issueId: state.issueId || agentId.replace(/^agent-/, '').toUpperCase() },
        });
      }
    }
    return jsonResponse({ success: true, message: `Trimmed ${result.before} → ${result.remaining} work agents`, ...result });
  })),
);

// ─── Route: POST /api/cloister/resume-spawns ─────────────────────────────────

const postCloisterResumeSpawnsRoute = HttpRouter.add(
  'POST',
  '/api/cloister/resume-spawns',
  httpHandler(Effect.try({
    try: () => {
      resumeDurableSpawns();
      return jsonResponse({ success: true, message: 'Agent spawns resumed' });
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/cloister/spawn-status ───────────────────────────────────

const getCloisterSpawnStatusRoute = HttpRouter.add(
  'GET',
  '/api/cloister/spawn-status',
  httpHandler(Effect.try({
    try: () => {
      return jsonResponse({ spawnsPaused: areDurableSpawnsPaused() });
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Cloister config secrets (PAN-5739) ──────────────────────────────────────

/** The config as the routes answer it: the Slack webhook only as set or not set. */
function publicCloisterConfig(config: CloisterConfig): Record<string, unknown> {
  const { slack_webhook: webhook, ...notifications } = config.notifications ?? {};
  return { ...config, notifications: { ...notifications, slack_webhook_set: typeof webhook === 'string' && webhook !== '' } };
}

/**
 * A PUT body made safe to save. The Settings page writes back the whole config it read, which
 * never carries the webhook, so an absent `slack_webhook` keeps the stored one; a string
 * replaces it and `null` or `''` clears it. The `slack_webhook_set` flag is never stored.
 */
function cloisterConfigToSave(updates: unknown, stored: CloisterConfig): CloisterConfig {
  const body = (updates ?? {}) as CloisterConfig & { notifications?: Record<string, unknown> };
  const { slack_webhook_set: _flag, ...notifications } = (body.notifications ?? {}) as Record<string, unknown>;
  const incoming = notifications['slack_webhook'];
  delete notifications['slack_webhook'];
  const webhook = incoming === undefined ? stored.notifications?.slack_webhook : incoming;
  if (typeof webhook === 'string' && webhook !== '') notifications['slack_webhook'] = webhook;
  return { ...body, notifications } as CloisterConfig;
}

// ─── Route: GET /api/cloister/config ─────────────────────────────────────────

const getCloisterConfigRoute = HttpRouter.add(
  'GET',
  '/api/cloister/config',
  httpHandler(Effect.try({
    try: () => jsonResponse(publicCloisterConfig(loadCloisterConfigSync())),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: PUT /api/cloister/config ─────────────────────────────────────────

const putCloisterConfigRoute = HttpRouter.add(
  'PUT',
  '/api/cloister/config',
  httpHandler(Effect.gen(function* () {
    const updates = yield* readJsonBody;
    const saved = yield* Effect.try({
      try: () => {
        const config = cloisterConfigToSave(updates, loadCloisterConfigSync());
        saveCloisterConfigSync(config);
        return config;
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    const reload = yield* Effect.try({
      try: () => reloadDurableCloisterConfig(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse({ success: true, config: publicCloisterConfig(saved), reloaded: reload.accepted });
  })),
);

// ─── Route: GET /api/cloister/close-out ──────────────────────────────────────

const getCloisterCloseOutRoute = HttpRouter.add(
  'GET',
  '/api/cloister/close-out',
  httpHandler(Effect.tryPromise({
    try: async () => jsonResponse(await readCloseOutSettings()),
    catch: toCloseOutRouteError,
  })),
);

// ─── Route: PUT /api/cloister/close-out ──────────────────────────────────────

const putCloisterCloseOutRoute = HttpRouter.add(
  'PUT',
  '/api/cloister/close-out',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { key, value } = (body ?? {}) as { key?: unknown; value?: unknown };
    return yield* Effect.tryPromise({
      try: async () => {
        try {
          const settings = await writeCloseOutSetting(key, value);
          const reload = reloadDurableCloisterConfig();
          if (key === 'auto' || key === 'auto_delay_minutes') refreshMergedIssueStates();
          return jsonResponse({ settings, reloaded: reload.accepted });
        } catch (err) {
          if (err instanceof CloseOutSettingsError) {
            return jsonResponse({ error: err.message }, { status: err.status });
          }
          throw err;
        }
      },
      catch: toCloseOutRouteError,
    });
  })),
);

// ─── Route: GET /api/cloister/close-out/disk ─────────────────────────────────

const getCloisterCloseOutDiskRoute = HttpRouter.add(
  'GET',
  '/api/cloister/close-out/disk',
  httpHandler(Effect.tryPromise({
    try: async () => jsonResponse(await collectClosedIssueWorkspaces()),
    catch: toCloseOutRouteError,
  })),
);

// ─── Route: POST /api/cloister/close-out/cleanup ─────────────────────────────

const postCloisterCloseOutCleanupRoute = HttpRouter.add(
  'POST',
  '/api/cloister/close-out/cleanup',
  httpHandler(Effect.tryPromise({
    try: async () => jsonResponse(await cleanupClosedIssueWorkspaces()),
    catch: toCloseOutRouteError,
  })),
);

// ─── Route: GET /api/cloister/agents/health ──────────────────────────────────

const getCloisterAgentsHealthRoute = HttpRouter.add(
  'GET',
  '/api/cloister/agents/health',
  httpHandler(Effect.tryPromise({
    try: async () => {
      const agentHealths = await getCloisterService().getAllAgentHealth();
      return jsonResponse({ agents: agentHealths });
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Compose all routes into a single Layer ───────────────────────────────────

export const cloisterRouteLayer = Layer.mergeAll(
  getCloisterStatusRoute,
  postCloisterStartRoute,
  postCloisterStopRoute,
  postCloisterEmergencyStopRoute,
  postCloisterBrakeRoute,
  postCloisterResumeSpawnsRoute,
  getCloisterSpawnStatusRoute,
  getCloisterConfigRoute,
  putCloisterConfigRoute,
  getCloisterCloseOutRoute,
  putCloisterCloseOutRoute,
  getCloisterCloseOutDiskRoute,
  postCloisterCloseOutCleanupRoute,
  getCloisterAgentsHealthRoute,
);

export default cloisterRouteLayer;
