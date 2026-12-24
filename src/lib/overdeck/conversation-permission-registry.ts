/**
 * PAN-4278: in-memory record of Claude Code PermissionRequest hooks, per
 * conversation and per agent key (`agent_id ?? 'main'`).
 *
 * The pane is the authority on whether a permission prompt is up
 * (`agents/permission-prompt.ts`); this registry only enriches it with what the
 * pane cannot say — which subagent asked, and when. It is fed by a best-effort
 * `curl --max-time 1` hook, so an entry can go stale when a clearing post is
 * lost; callers never block delivery on a registry entry alone. Nothing is
 * persisted: after a dashboard restart the next pane read that shows a prompt
 * rebuilds its entry from the transcript (PAN-7057).
 *
 * PAN-7057: an entry whose prompt left the pane is kept as `released` until a
 * hook says what happened to the call, and an answer Overdeck gave is kept
 * until the call finishes, so the finished call can be told how long it waited
 * and a terminal answer is never confused with Overdeck's own.
 */

export interface ConversationPermissionEntry {
  readonly agentKey: string;                 // agent_id ?? 'main'
  readonly agentId: string | null;
  readonly agentType: string | null;
  readonly agentDescription: string | null;
  readonly toolName: string;
  readonly toolInputPreview: string;
  readonly requestedAt: string;
}

export interface ReleasedPermission {
  readonly entry: ConversationPermissionEntry;
  /** When a pane read first no longer showed the prompt. */
  readonly releasedAt: string;
}

/** An allow Overdeck is delivering or has delivered. */
export interface OverdeckAllow {
  readonly toolName: string | null;
  /** The allowed call's input preview; null when no hook or transcript named the call. */
  readonly inputPreview: string | null;
  readonly since: string;
  readonly answeredAt: string;
}

const entriesByConversation = new Map<string, Map<string, ConversationPermissionEntry>>();
const startByConversation = new Map<string, { signature: string; at: string }>();
/** conversation → agent key → signature of the prompt the pane showed for that entry. */
const seenOnPaneByConversation = new Map<string, Map<string, string>>();
const releasedByConversation = new Map<string, Map<string, ReleasedPermission>>();
const allowsByConversation = new Map<string, Map<string, OverdeckAllow>>();

function put<V>(store: Map<string, Map<string, V>>, conversationName: string, key: string, value: V): void {
  const inner = store.get(conversationName) ?? new Map<string, V>();
  inner.set(key, value);
  store.set(conversationName, inner);
}

function take<V>(store: Map<string, Map<string, V>>, conversationName: string, key: string): V | null {
  const inner = store.get(conversationName);
  const value = inner?.get(key) ?? null;
  inner?.delete(key);
  if (inner?.size === 0) store.delete(conversationName);
  return value;
}

export function recordPermissionRequest(conversationName: string, entry: ConversationPermissionEntry): void {
  put(entriesByConversation, conversationName, entry.agentKey, entry);
  // A new request from this agent has not been seen on the pane yet.
  seenOnPaneByConversation.get(conversationName)?.delete(entry.agentKey);
  // The same command asked again is a new wait.
  startByConversation.delete(conversationName);
}

export function clearPermissionRequest(conversationName: string, agentKey: string): void {
  take(seenOnPaneByConversation, conversationName, agentKey);
  take(entriesByConversation, conversationName, agentKey);
}

/** The pane showed this entry's prompt (with `signature`). */
export function markPermissionSeenOnPane(conversationName: string, agentKey: string, signature: string): void {
  if (!entriesByConversation.get(conversationName)?.has(agentKey)) return;
  put(seenOnPaneByConversation, conversationName, agentKey, signature);
}

/** Whether a pane read has shown this entry's prompt. */
export function permissionSeenOnPane(conversationName: string, agentKey: string): boolean {
  return seenOnPaneByConversation.get(conversationName)?.has(agentKey) ?? false;
}

/**
 * Release entries whose prompt the pane showed and no longer shows: they were
 * answered. No hook reliably clears them — a user Deny fires neither
 * PostToolUse nor Stop, and PermissionDenied is the auto-mode classifier's
 * event — so the pane is the evidence. `onScreenSignature` is the prompt on
 * screen now, or null when the pane was read and shows none. Entries never
 * seen on the pane are kept: the prompt may not have drawn yet.
 */
export function pruneAnsweredPermissions(conversationName: string, onScreenSignature: string | null, now: string): void {
  if (startByConversation.get(conversationName)?.signature !== onScreenSignature) startByConversation.delete(conversationName);
  for (const [agentKey, signature] of [...seenOnPaneByConversation.get(conversationName) ?? []]) {
    if (signature === onScreenSignature) continue;
    const entry = entriesByConversation.get(conversationName)?.get(agentKey);
    if (entry) put(releasedByConversation, conversationName, agentKey, { entry, releasedAt: now });
    clearPermissionRequest(conversationName, agentKey);
  }
}

/** The answered prompt of `agentKey` whose outcome no hook has reported yet; removed by the read. */
export function takeReleasedPermission(conversationName: string, agentKey: string): ReleasedPermission | null {
  return take(releasedByConversation, conversationName, agentKey);
}

export function peekReleasedPermission(conversationName: string, agentKey: string): ReleasedPermission | null {
  return releasedByConversation.get(conversationName)?.get(agentKey) ?? null;
}

/** Noted before the keys are sent: a fast tool can finish before the answer is confirmed. */
export function noteOverdeckAllow(conversationName: string, agentKey: string, allow: OverdeckAllow): void {
  put(allowsByConversation, conversationName, agentKey, allow);
}

export function peekOverdeckAllow(conversationName: string, agentKey: string): OverdeckAllow | null {
  return allowsByConversation.get(conversationName)?.get(agentKey) ?? null;
}

export function forgetOverdeckAllow(conversationName: string, agentKey: string): void {
  take(allowsByConversation, conversationName, agentKey);
}

/** Entries for one conversation, oldest request first. */
export function listPermissionRequests(conversationName: string): ConversationPermissionEntry[] {
  const entries = entriesByConversation.get(conversationName);
  if (!entries) return [];
  return [...entries.values()].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** When the prompt with `signature` began waiting, if a read has already worked it out. */
export function knownPromptStart(conversationName: string, signature: string): string | null {
  const known = startByConversation.get(conversationName);
  return known?.signature === signature ? known.at : null;
}

/**
 * Hold the start of the prompt on screen, so its age and a confirmation that
 * names it stay the same across polls. A different prompt, or a read that
 * shows none, restarts the clock.
 */
export function rememberPromptStart(conversationName: string, signature: string, at: string): void {
  startByConversation.set(conversationName, { signature, at });
}

export function resetPermissionRegistryForTests(): void {
  for (const store of [entriesByConversation, startByConversation, seenOnPaneByConversation, releasedByConversation, allowsByConversation]) {
    store.clear();
  }
}
