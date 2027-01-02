import type { ClaudeChannelPermissionBehavior } from '@overdeck/contracts';
import { postPermissionAnswer } from '../lib/latePermission';
import { isTeammateRefusal, TeammateRefusedError } from '../lib/teammateRefusal';
import type { ConversationPaletteOpenRequest } from '../components/palette-conversation-hits';

export interface TrackerStatusItem {
  type: string;
  name: string;
  hasKey: boolean;
  envVar: string;
  isPrimary: boolean;
  /** Jira only (PAN-6924): one row per site the projects use. */
  jiraSites?: JiraSiteStatus[];
}

/** Mirrors `JiraSiteStatus` in src/dashboard/server/routes/misc/trackers.ts. */
export interface JiraSiteStatus {
  /** Null for Jira projects without a site anywhere. */
  site: string | null;
  /** The configured address of `site`, with its path; the token form starts with it. */
  address: string | null;
  state: 'connected' | 'needs_reconnect' | 'no_permission' | 'unavailable' | 'signed_out' | 'disconnected' | 'token' | 'missing';
  message: string;
  /** The step in Settings that works now; null when there is none (PAN-8217). */
  repair: 'sign_in' | 'token' | 'account' | null;
}

export interface TrackerStatus {
  primary: string;
  secondary?: string;
  configured: TrackerStatusItem[];
}

interface ConversationMessageLocator {
  messageId: string;
  messageIndex?: number;
  sequence: number;
  byteOffset: number;
}

/** PAN-2649: the conversation opens, but it does not show the message. */
interface ConversationMessageNotShown {
  messageId: null;
  reason: 'other-transcript' | 'not-shown';
}

export interface CliproxyStatus {
  running: boolean;
  /** A model goes through it, somebody has an account in it, and its first download is over (PAN-8132, PAN-8159). */
  needed: boolean;
  pid: number | null;
  checkedAt: string;
}

/** Frontend copy of the server's PoolSnapshot (src/lib/cliproxy-pool.ts, PAN-5278). */
export interface CliproxyPoolWindow {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  windowSeconds: number | null;
}

export interface CliproxyPoolAccount {
  name: string;
  authIndex: string;
  provider: string;
  email: string | null;
  plan: string | null;
  disabled: boolean;
  priority: number | null;
  windows: CliproxyPoolWindow[];
  weeklyResetsAt: string | null;
  exhausted: boolean;
  error: string | null;
  usageRead: boolean;
}

export interface CliproxyPoolSnapshot {
  checkedAt: string;
  managementAvailable: boolean;
  accounts: CliproxyPoolAccount[];
}

// Cached supervisor URL — populated by successful /api/version polls.
// Used as a final fallback for Force Restart when the dashboard is dead.
let cachedSupervisorUrl: string | null = null;

export function getCachedSupervisorUrl(): string | null {
  return cachedSupervisorUrl;
}

/** `newerVersion` (PAN-7787) is missing on an older server. */
export async function fetchBackendHealth(): Promise<{ version: string; isDev?: boolean; newerVersion?: string | null }> {
  const res = await fetch('/api/version');
  if (res.status === 403 && isTeammateRefusal(res.status, await res.json().catch(() => null))) throw new TeammateRefusedError();
  if (!res.ok) throw new Error(`Backend returned ${res.status}`);
  const data = await res.json();
  if (data.supervisorUrl) cachedSupervisorUrl = data.supervisorUrl;
  return data;
}

/** `sessionId` is the hit's own transcript: a conversation can have more than the one it shows. */
export async function fetchConversationMessageLocator(
  name: string,
  { byteOffset, sessionId, subagentId }: { byteOffset: number; sessionId: string; subagentId?: string | null },
): Promise<ConversationMessageLocator | ConversationMessageNotShown> {
  // A subagent hit's byte offset points into the subagent transcript (PAN-3982).
  const params = new URLSearchParams({ byteOffset: String(byteOffset), session: sessionId, ...(subagentId ? { agentId: subagentId } : {}) });
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/message-locator?${params}`);
  if (!res.ok) throw new Error(`Unable to locate matching message (${res.status})`);
  return res.json();
}

/** A title-only hit (PAN-4358) has no byte offset to resolve into a message locator. */
export function conversationHitNeedsLocator(
  hit: Pick<ConversationPaletteOpenRequest, 'byteOffset'>,
): hit is ConversationPaletteOpenRequest & { byteOffset: number } {
  return hit.byteOffset !== null;
}

export function describeConversationHitOpenFailure(hit: ConversationPaletteOpenRequest, err: unknown): string {
  const reason = err instanceof Error ? err.message : 'Unable to open conversation hit';
  const details = [
    hit.sourceLabel,
    hit.conversationId === hit.sessionId ? 'no dashboard conversation row' : null,
    hit.subagentId ? `subagent ${hit.subagentId}` : null,
    hit.projectId ? `project ${hit.projectId}` : null,
  ].filter(Boolean).join(' · ');
  return details ? `${reason}. ${details}` : reason;
}

export async function fetchTrackerStatus(): Promise<TrackerStatus> {
  const res = await fetch('/api/tracker-status');
  if (!res.ok) throw new Error('Failed to fetch tracker status');
  return res.json();
}

export async function respondToChannelPermission(
  agentId: string,
  requestId: string,
  behavior: ClaudeChannelPermissionBehavior,
): Promise<void> {
  const res = await postPermissionAnswer(`/api/agents/${encodeURIComponent(agentId)}/permissions/${encodeURIComponent(requestId)}/respond`, { behavior });
  if (res.ok) return;
  let message = `Failed to respond to permission request (${res.status})`;
  try {
    const body = await res.json() as { error?: string };
    if (body?.error) message = body.error;
  } catch {
    // Ignore invalid JSON bodies and fall back to the generic message.
  }
  throw new Error(message);
}

export async function fetchCliproxyStatus(): Promise<CliproxyStatus> {
  const res = await fetch('/api/cliproxy/status');
  if (!res.ok) throw new Error('Failed to fetch CLIProxy status');
  return res.json();
}

/** The CLIProxy account pool; `refresh` asks the server for a fresh usage read. */
export async function fetchCliproxyAccounts(refresh = false): Promise<CliproxyPoolSnapshot> {
  const res = await fetch(`/api/cliproxy/accounts${refresh ? '?refresh=1' : ''}`);
  if (!res.ok) throw new Error('Failed to fetch CLIProxy accounts');
  return res.json();
}

export async function restartCliproxy(): Promise<void> {
  const res = await fetch('/api/cliproxy/restart', { method: 'POST' });
  if (!res.ok) throw new Error('Failed to restart CLIProxy');
}
