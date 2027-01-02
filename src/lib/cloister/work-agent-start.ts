import type { SpawnGuardrailWarningKind } from '../agents/spawn-guardrail-kinds.js';
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';

export interface SpawnWorkAgentResult {
  spawned: boolean;
  queued?: boolean;
  agentId?: string;
  skippedReason?: string;
  error?: string;
}

/** Where this process reaches the dashboard's own routes. */
export function internalDashboardOrigin(): string {
  const port = Number.parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  return process.env['OVERDECK_INTERNAL_DASHBOARD_URL'] ?? `http://127.0.0.1:${port}`;
}

/**
 * PAN-6320: what the start gate refused (the 409 that `POST /api/agents`
 * answers with `lifecycle` when `canStartFresh` is false; no other 409 carries
 * it). `already-running`: the record says starting or running AND the pane is
 * live, so the start the caller wanted exists. `live-pane`: a live pane with
 * no running record, which can clear by waiting. `blocked`: anything else —
 * a saved resumable session, or a crash (record says running, pane dead) —
 * which waiting does not clear and which must stay visible, never a
 * stand-down. Null for any other answer.
 */
export type StartGateRefusal = 'already-running' | 'live-pane' | 'blocked';

export function classifyStartGateRefusal(status: number, body: Record<string, unknown>): StartGateRefusal | null {
  const lifecycle = body['lifecycle'];
  if (status !== 409 || !lifecycle || typeof lifecycle !== 'object') return null;
  const { agentStatus, hasLivePane } = lifecycle as { agentStatus?: unknown; hasLivePane?: unknown };
  if (hasLivePane !== true) return 'blocked';
  return agentStatus === 'starting' || agentStatus === 'running' ? 'already-running' : 'live-pane';
}

function classifySpawnSkip(status: number, body: Record<string, unknown>): string {
  const error = typeof body['error'] === 'string' ? body['error'] : '';
  if (body['diskLow'] === true) return 'guardrails'; // PAN-4961: retryable once space returns
  if (status === 401 || status === 403) return 'unauthorized';
  if (body['stackHealth'] || /workspace docker stack/i.test(error)) return 'stack-unhealthy';
  if (body['paused'] === true) return 'paused';
  if (body['troubled'] === true) return 'troubled';
  // PAN-5983: another start holds the route's in-flight claim. It may still fail
  // (a remote start that times out), so this is retried, never a stand-down.
  if (body['code'] === 'AGENT_START_IN_FLIGHT') return 'start-in-flight';
  if (body['code'] === 'budget-paused') return 'budget-paused'; // PAN-6517: an operator must resume it
  // PAN-6320: deacon-lite stands down on this instead of retrying a live agent's 409 for 2 hours.
  if (classifyStartGateRefusal(status, body) === 'already-running') return 'already-running';
  if (body['guardrails'] || body['requiresAcknowledgement'] === true || status === 409) return 'guardrails';
  if (body['providerHealth']) return 'provider-down';
  if (status === 422 && /already closed|closed issue|cannot start an agent for a closed issue/i.test(error)) return 'closed-issue';
  return 'spawn-failed';
}

/**
 * POST /api/agents for a work agent, as an unattended caller. By default it
 * sends no guardrail acknowledgement, so every guardrail warning refuses it.
 * A caller that may waive some warnings passes the scoped
 * `guardrailAcknowledgedWarnings` (the deferred planning hand-off retry sends
 * `AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT`, PAN-4710), never the
 * operator's blanket `guardrailAcknowledged: true`.
 */
export async function spawnWorkAgentThroughAgentsEndpoint(
  issueId: string,
  dashboardOrigin = internalDashboardOrigin(),
  autoSpawnConsentRequired = false,
  startedBy = 'orphan-proposed-reconciler',
  guardrailAcknowledgedWarnings?: readonly SpawnGuardrailWarningKind[],
): Promise<SpawnWorkAgentResult> {
  const internalToken = getInternalToken();
  const response = await fetch(new URL('/api/agents', dashboardOrigin), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: dashboardOrigin,
      ...(internalToken ? { [INTERNAL_TOKEN_HEADER]: internalToken } : {}),
    },
    body: JSON.stringify({
      issueId,
      role: 'work',
      startedBy,
      autoSpawnConsentRequired,
      ...(guardrailAcknowledgedWarnings ? { guardrailAcknowledgedWarnings } : {}),
    }),
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  const agentId = typeof body['agentId'] === 'string' ? body['agentId'] : `agent-${issueId.toLowerCase()}`;

  if (response.ok && body['success'] !== false) {
    return { spawned: true, ...(body['startingContainers'] === true ? { queued: true } : {}), agentId };
  }

  return {
    spawned: false,
    skippedReason: classifySpawnSkip(response.status, body),
    error: typeof body['error'] === 'string'
      ? body['error']
      : typeof body['message'] === 'string'
        ? body['message']
        : `Work agent spawn returned HTTP ${response.status}`,
  };
}
