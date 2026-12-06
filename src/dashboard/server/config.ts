/**
 * ServerConfig — Effect service wrapping dashboard env vars and configuration (PAN-428 B3)
 *
 * Provides typed access to all env vars currently used by the dashboard server.
 * The server obtains config via `yield* ServerConfig` rather than reading process.env directly.
 *
 * Usage (in Effect code):
 *   const config = yield* ServerConfig
 *   const port = config.port
 */

import { homedir } from 'node:os';
import { Effect, Layer, Context } from 'effect';
import { resolveDashboardBindHost } from '../../lib/dashboard-bind-host.js';
import { loadOverdeckEnv } from '../../lib/env-loader.js';
import {
  getDashboardIdentity,
  isNonPrimaryCheckoutRoot,
  readHostDashboardApiPort,
  shouldRefuseHostDashboardPort,
} from './identity.js';

// ─── Config shape ──────────────────────────────────────────────────────────────

export interface ServerConfigShape {
  /** HTTP port for the dashboard API (API_PORT || PORT, default 3011) */
  readonly port: number;
  /** Dashboard host (HOST; default 127.0.0.1 for the desktop app's embedded server, 0.0.0.0 otherwise so overdeck-traefik can reach the host process) */
  readonly host: string;
  /** Optional Linear API key (null if not set) */
  readonly linearApiKey: string | null;
  /** Optional Anthropic API key (null if not set) */
  readonly anthropicApiKey: string | null;
  /** Dashboard base URL for self-referencing links */
  readonly dashboardUrl: string;
  /** Overdeck home directory */
  readonly overdeckHome: string;

  /** Typed error: get Linear API key or fail */
  readonly requireLinearApiKey: Effect.Effect<string, ServerConfigError>;
  /** Typed error: get Anthropic API key or fail */
  readonly requireAnthropicApiKey: Effect.Effect<string, ServerConfigError>;
}

// ─── Error type ───────────────────────────────────────────────────────────────

export class ServerConfigError extends Error {
  readonly _tag = 'ServerConfigError' as const;
  constructor(readonly variable: string, message: string) {
    super(`ServerConfig: ${message}`);
  }
}

// ─── Service tag ──────────────────────────────────────────────────────────────

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  'overdeck/dashboard/ServerConfig',
) {}

// ─── Layer ────────────────────────────────────────────────────────────────────

/**
 * Build the ServerConfig layer by reading env vars.
 * Loads ~/.overdeck.env first (idempotent — won't override existing vars).
 */
export const ServerConfigLayer = Layer.effect(
  ServerConfig,
  Effect.sync((): ServerConfigShape => {
    // Load .overdeck.env (idempotent)
    loadOverdeckEnv();

    const portStr = process.env['API_PORT'] ?? process.env['PORT'] ?? '3011';
    const port = parseInt(portStr, 10);

    if (Number.isNaN(port)) {
      throw new ServerConfigError('API_PORT', `Invalid port value: "${portStr}"`);
    }

    // A host-side peer dashboard or workspace checkout must never bind the host
    // dashboard API port. Workspace-container peers use an isolated network
    // namespace, so the identity guard allows their canonical compose port.
    //
    // The override is an operator-only escape hatch for a deliberately-stopped
    // canonical dashboard. It must never let a workspace checkout seize the host
    // port (PAN-2322: UAT agents used it to hijack :3011 on 2026-07-03 and 2026-07-07).
    // The refusal message deliberately does not name the env var — agents read it.
    const identity = getDashboardIdentity();
    const hostDashboardApiPort = readHostDashboardApiPort();
    const overrideRequested = process.env['OVERDECK_WORKSPACE_DASHBOARD_ALLOW_PRIMARY'] === '1';
    // PAN-2989: the spawned server never carries OVERDECK_AGENT_ID (its record
    // writes would be misattributed to the spawner); the spawner's identity is
    // preserved under OVERDECK_DASHBOARD_SPAWNED_BY for this guard instead.
    const agentId = process.env['OVERDECK_DASHBOARD_SPAWNED_BY'];
    const nonConversationUsingOverride =
      overrideRequested && agentId !== undefined && !agentId.startsWith('conv-');
    if (nonConversationUsingOverride) {
      const msg = (
        `Refusing host dashboard port override for pipeline-role identity ` +
        `OVERDECK_DASHBOARD_SPAWNED_BY=${agentId}. Work, planning, review, and flywheel agents must never bind ` +
        `the host dashboard port; use the workspace container endpoint instead. Only an operator-supervised ` +
        `conversation (conv-*) or a process with no agent identity may use this emergency override.`
      );
      console.error(`[overdeck] ${msg}`);
      throw new ServerConfigError('API_PORT', msg);
    }
    const overrideAllowed = overrideRequested && !isNonPrimaryCheckoutRoot(identity.repoRoot);
    if (
      shouldRefuseHostDashboardPort({
        repoRoot: identity.repoRoot,
        mode: identity.mode,
        port,
        hostDashboardApiPort,
      }) &&
      !overrideAllowed
    ) {
      const msg =
        `Refusing to bind host dashboard port ${port} from repoRoot=${identity.repoRoot} ` +
        `mode=${identity.mode}. Peer/workspace dashboards must set PORT or API_PORT ` +
        `to a non-host port.`;
      console.error(`[overdeck] ${msg}`);
      throw new ServerConfigError('API_PORT', msg);
    }

    // HOST wins. Otherwise the desktop app's embedded server binds 127.0.0.1 (PAN-5758:
    // Traefik and the wake router target dashboard.api_port, never the desktop's port),
    // and every other dashboard binds 0.0.0.0 so the overdeck-traefik container can reach
    // it through the Docker host gateway (a loopback-only listener leaves Traefik
    // returning 502). See src/lib/dashboard-bind-host.ts.
    const host = resolveDashboardBindHost(process.env);
    const linearApiKey = process.env['LINEAR_API_KEY'] || null;
    const anthropicApiKey = process.env['ANTHROPIC_API_KEY'] || null;
    const dashboardUrl = process.env['DASHBOARD_URL'] ?? `http://localhost:${port}`;
    const overdeckHome =
      process.env['OVERDECK_HOME'] ?? `${process.env['HOME'] ?? homedir()}/.overdeck`;

    return {
      port,
      host,
      linearApiKey,
      anthropicApiKey,
      dashboardUrl,
      overdeckHome,

      requireLinearApiKey: linearApiKey
        ? Effect.succeed(linearApiKey)
        : Effect.fail(new ServerConfigError('LINEAR_API_KEY', 'LINEAR_API_KEY is not set')),

      requireAnthropicApiKey: anthropicApiKey
        ? Effect.succeed(anthropicApiKey)
        : Effect.fail(
            new ServerConfigError('ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY is not set'),
          ),
    };
  }),
);
