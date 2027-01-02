/**
 * Requests behind the new-conversation options dialog (PAN-4486): the default
 * effort with its source, the create payload, and the create POST. PAN-4651:
 * a conversation on another machine (or Auto) goes through the fleet route.
 */
import type { EffortSource } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export interface EffortDefault {
  effort: string;
  source: EffortSource;
  requested: string;
  clamped: boolean;
  warning?: string;
}

export async function fetchEffortDefault(input: { model: string; harness: string; issueId?: string | null }): Promise<EffortDefault> {
  const params = new URLSearchParams({ model: input.model, harness: input.harness });
  if (input.issueId) params.set('issue', input.issueId);
  const res = await fetch(`/api/effort/default?${params.toString()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<EffortDefault>;
}

export interface NewConversationFormState {
  projectKey: string | null;
  /** The selected project's path; the cwd is sent only when it differs. */
  projectPath: string | null;
  cwd: string;
  model: string;
  harness: string;
  /** Null when the model supports no effort (D5). */
  effort: string | null;
  bareContext: boolean;
  skipClaudeMd: boolean;
  skillOverrides: Record<string, boolean>;
  issueId: string | null;
  message: string;
  /** PAN-7493: the first message's uploaded files and the draft folder they are in. */
  attachments?: string[];
  draftId?: string;
}

/** The POST /api/conversations body for the dialog's choices (FR-4, D5). */
export function buildNewConversationPayload(state: NewConversationFormState): Record<string, unknown> {
  const payload: Record<string, unknown> = { model: state.model, harness: state.harness };
  if (state.projectKey) payload.projectKey = state.projectKey;
  const cwd = state.cwd.trim();
  if (state.projectKey && cwd && cwd !== state.projectPath) payload.cwd = cwd;
  if (state.effort) payload.effort = state.effort;
  if (state.bareContext) payload.bareContext = true;
  if (state.skipClaudeMd && state.harness === 'claude-code') payload.skipClaudeMd = true;
  if (Object.keys(state.skillOverrides).length > 0) payload.skillOverrides = state.skillOverrides;
  if (state.issueId) payload.issueId = state.issueId;
  const message = state.message.trim();
  if (message) payload.message = message;
  if (state.attachments?.length) {
    payload.attachments = state.attachments;
    payload.draftId = state.draftId;
  }
  return payload;
}

export interface CreatedConversation {
  id: number;
  name: string;
  createdAt?: string;
  /** The attachments' paths after the create moved them. */
  attachments?: string[];
}

export async function createConversationWithOptions(payload: Record<string, unknown>): Promise<CreatedConversation> {
  const res = await fetch('/api/conversations', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({})) as Partial<CreatedConversation> & { error?: string };
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body as CreatedConversation;
}

export interface FleetConversationResult {
  /** `<name>` on this machine, `@<env>/<name>` on a linked one. */
  conversation: string;
  machine: { environmentId: string; label: string; self: boolean };
  /** The Auto line (`Auto → desk (CPU pressure 3%, …)`); null for an explicit machine. */
  reason: string | null;
}

/** The fleet route's fields of a dialog payload: the options a linked machine accepts. */
const FLEET_FIELDS = ['projectKey', 'model', 'harness', 'effort', 'issueId'] as const;

/** PAN-4651 D-4651-23: POST /api/fleet/conversations for a machine choice other than this machine. */
export async function createFleetConversation(payload: Record<string, unknown>, machine: string, needs: readonly string[]): Promise<FleetConversationResult> {
  const body: Record<string, unknown> = { machine, message: typeof payload.message === 'string' ? payload.message : '' };
  for (const key of FLEET_FIELDS) if (payload[key] !== undefined) body[key] = payload[key];
  if (needs.length > 0) body.needs = needs;
  const res = await fetch('/api/fleet/conversations', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  });
  const answer = await res.json().catch(() => ({})) as Partial<FleetConversationResult> & { error?: string; message?: string };
  if (!res.ok) throw new Error(answer.error || `HTTP ${res.status}`);
  // PAN-7886: the machine belongs to somebody else, who reads the request first. There is no conversation yet.
  if (!answer.conversation) throw new Error(answer.message || 'The machine did not say which conversation it started.');
  return answer as FleetConversationResult;
}
