/**
 * The dashboard's agent requests (PAN-4927 W-SEC1, D-1, D-2, D-3, D-6, D-11):
 * questions an agent asks the operator through the dashboard, and the 0600
 * file a delivered secret becomes.
 *
 * One store holds every request kind: `secret` (W-SEC1), `machine-link`
 * (W-LINK1, PAN-4942) and `sign-in` (PAN-7797): an agent asks the operator to
 * sign in, in their own browser at a public address (`url`, PAN-7838) or on its
 * tab in Overdeck's browser (`signIn`). A machine-link request asks the operator to link a
 * machine; it lasts 24 hours and ends `linked` with the new machine's
 * environment id and label. A request that left `pending` is dropped one hour
 * after it ended.
 *
 * Requests are held in memory and, when the store has a persistence port,
 * written through to `overdeck.db` (`agent_requests`, door
 * `src/lib/overdeck/agent-request-records.ts`, PAN-5986). The first method call
 * reloads pending requests that have not expired and requests that ended
 * within the last hour with any status but `expired`. A pending request
 * that expired while the dashboard was down, or one that ended `expired`, is
 * deleted and answers 404. A stored row whose owner directory is not the
 * agent's or a conversation's is deleted, so a tampered row cannot steer where
 * a secret is written. A storage failure is logged by error name and the store
 * keeps working in memory. A stored row holds metadata only, never a value.
 *
 * The owner directory is captured when the request is made and is
 * never part of a view, so no read route can answer it. Expiry is lazy: every
 * method first marks overdue pending requests `expired`, and a wait wakes at
 * the request's expiry, so no background timer runs. Only the request's owner
 * can read or wait on it; another agent's id is treated as unknown.
 *
 * A secret value never enters this store. `writeAgentSecretFile` writes it
 * straight to `<owner dir>/secrets/<name>` and its errors carry no value.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { getAgentDir } from '../../../lib/agents/agent-state-read.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { WAIT_CHUNK_MS } from '../../../lib/mcp/tool.js';
import {
  type AgentRequestPersistence,
  agentRequestRecords,
  type SignInFacts,
  type StoredAgentRequest,
  type StoredAgentRequestKind,
  type StoredAgentRequestStatus,
} from '../../../lib/overdeck/agent-request-records.js';
import { conversationStateDir } from '../../../lib/overdeck/conversation-pane-role.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import type { SelfCaller } from '../self-caller.js';

export type AgentRequestKind = StoredAgentRequestKind;
export type AgentRequestStatus = StoredAgentRequestStatus;

/** What routes may answer: never the owner directory, never a value. */
export interface AgentRequestView {
  /** 32 lowercase hex. */
  id: string;
  kind: AgentRequestKind;
  agentId: string;
  agentKind: 'agent' | 'conversation';
  /** The caller's issue id, or null. */
  issueId: string | null;
  label: string;
  /** The secret's name, or the site of a sign-in. */
  name?: string;
  /** What the secret is for, or why the agent needs the sign-in. */
  prompt?: string;
  /** Machine-link requests only (W-LINK1). */
  hint?: string;
  /** Only for a sign-in on a tab of Overdeck's browser (PAN-7797). */
  signIn?: SignInFacts;
  /** PAN-7838: the page to open in the person's own browser. Every other sign-in has one, a secret may. */
  url?: string;
  /** ISO time. */
  createdAt: string;
  /** ISO time. */
  expiresAt: string;
  status: AgentRequestStatus;
  endedAt: string | null;
  result?: AgentRequestResult;
}

/** What a request ended with: the delivered secret's file, or the linked machine (W-LINK1). */
export interface AgentRequestResult {
  file?: string;
  machine?: { environmentId: string; label: string };
}

export const AGENT_REQUEST_PENDING_LIMIT = 20;
export const SECRET_REQUEST_DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const SECRET_REQUEST_MIN_TIMEOUT_MS = 60_000;
export const SECRET_REQUEST_MAX_TIMEOUT_MS = 60 * 60_000;
/** PAN-7838 D-11: with an address, the person first signs in there and creates the key. */
export const SECRET_REQUEST_PAGE_TIMEOUT_MS = 60 * 60_000;
export const ENDED_REQUEST_TTL_MS = 60 * 60_000;
export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_VALUE_MAX_BYTES = 65_536;
export const MACHINE_LINK_REQUEST_TIMEOUT_MS = 24 * 60 * 60_000;
export const MACHINE_LINK_HINT_MAX_LENGTH = 200;
export const SIGN_IN_REQUEST_TIMEOUT_MS = 24 * 60 * 60_000;

export interface AgentRequests {
  /** D-6: an existing pending request of the same agent and name is answered with created: false. */
  createSecret(
    caller: SelfCaller,
    input: { name: string; prompt: string; timeoutMs: number; label: string; url?: string },
  ): { ok: true; created: boolean; request: AgentRequestView } | { ok: false; code: 'too-many-requests' };
  /** W-LINK1 D-2: an existing pending machine-link request of the same owner and hint (trimmed, case-insensitive) is answered with created: false. */
  createMachineLink(
    caller: SelfCaller,
    input: { hint: string; label: string },
  ): { ok: true; created: boolean; request: AgentRequestView } | { ok: false; code: 'too-many-requests' };
  /** PAN-7797: an existing pending sign-in of the same owner on the same tab is answered with created: false. */
  createSignIn(
    caller: SelfCaller,
    input: { site: string; reason: string; label: string } & SignInFacts,
  ): { ok: true; created: boolean; request: AgentRequestView } | { ok: false; code: 'too-many-requests' };
  /** PAN-7838: a sign-in in the person's own browser. An existing pending one of the same owner and address is answered with created: false. */
  createOwnSignIn(
    caller: SelfCaller,
    input: { site: string; reason: string; label: string; url: string },
  ): { ok: true; created: boolean; request: AgentRequestView } | { ok: false; code: 'too-many-requests' };
  /** The caller's own request, or null (unknown, not the caller's). */
  getForCaller(id: string, caller: SelfCaller): AgentRequestView | null;
  /** Resolves when the request leaves pending, timeoutMs (clamped 1..WAIT_CHUNK_MS) or expiry passes, or signal aborts. Null when unknown or not the caller's. */
  wait(id: string, caller: SelfCaller, timeoutMs: number, signal?: AbortSignal): Promise<AgentRequestView | null>;
  /** Pending requests, oldest first. */
  listPending(): AgentRequestView[];
  /** For the answer routes: the held request with its owner directory, or null. */
  getForAnswer(id: string): { view: AgentRequestView; ownerDir: string } | null;
  /** pending → status; resolves waiters. False when the request is unknown or no longer pending. */
  settle(id: string, status: Exclude<AgentRequestStatus, 'pending'>, result?: AgentRequestResult): boolean;
  /** PAN-7797: a pending sign-in goes on in another tab, because its own is gone. */
  moveSignIn(id: string, tabId: string): void;
}

interface HeldRequest {
  view: AgentRequestView;
  ownerKey: string;
  ownerDir: string;
  expiresAtMs: number;
  endedAtMs: number | null;
  settled: Promise<void>;
  settle: () => void;
}

/** The private directory of the agent or conversation a self caller names (D-2). */
export function agentRequestOwnerDir(caller: SelfCaller): string {
  return caller.agentKind === 'agent'
    ? getAgentDir(caller.agentId)
    : conversationStateDir(caller.tmuxSession ?? `conv-${caller.agentId}`);
}

function ownerKeyOf(caller: Pick<SelfCaller, 'agentId' | 'agentKind'>): string {
  return `${caller.agentKind}:${caller.agentId}`;
}

/**
 * PAN-5986 D-8: a stored owner directory is trusted only when it is the
 * directory the agent id derives, or a directory directly under
 * `<overdeck home>/conversations/` (the tmux session name is not stored).
 */
function isTrustedOwnerDir(row: Pick<StoredAgentRequest, 'agentId' | 'agentKind' | 'ownerDir'>): boolean {
  if (row.agentKind === 'agent') {
    try {
      return row.ownerDir === getAgentDir(row.agentId);
    } catch {
      return false;
    }
  }
  const name = basename(row.ownerDir);
  return dirname(row.ownerDir) === join(getOverdeckHome(), 'conversations') && name !== '' && name !== '.' && name !== '..';
}

/** PAN-5986: a stored row is reloaded when it is pending and not expired, or ended (not `expired`) within the last hour. */
function isReloadable(row: StoredAgentRequest, at: number): boolean {
  if (!isTrustedOwnerDir(row)) return false;
  if (row.kind === 'sign-in' && row.signIn === null && row.url === null) return false;
  if (row.status === 'pending') return row.expiresAtMs > at;
  if (row.status === 'expired' || row.endedAtMs === null) return false;
  return at - row.endedAtMs <= ENDED_REQUEST_TTL_MS;
}

function settledSignal(): { settled: Promise<void>; settle: () => void } {
  let settle: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { settled, settle };
}

function copyView(view: AgentRequestView): AgentRequestView {
  return {
    ...view,
    ...(view.signIn ? { signIn: { ...view.signIn } } : {}),
    ...(view.result ? { result: { ...view.result, ...(view.result.machine ? { machine: { ...view.result.machine } } : {}) } } : {}),
  };
}

export function createAgentRequests(
  deps: { now?: () => number; newId?: () => string; persistence?: AgentRequestPersistence } = {},
): AgentRequests {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => randomBytes(16).toString('hex'));
  const persistence = deps.persistence;
  const records = new Map<string, HeldRequest>();
  let hydrated = !persistence;

  /** PAN-5986 D-9: a write failure is logged by error name only and never fails the request. */
  function store(id: string, op: (port: AgentRequestPersistence) => void): void {
    if (!persistence) return;
    try {
      op(persistence);
    } catch (error) {
      console.warn(`[agent-requests] could not store request ${id}: ${(error as Error).name}`);
    }
  }

  function heldFromRow(row: StoredAgentRequest): HeldRequest {
    const result: AgentRequestResult | null = row.resultFile !== null || row.resultMachine !== null
      ? {
          ...(row.resultFile !== null ? { file: row.resultFile } : {}),
          ...(row.resultMachine !== null ? { machine: { ...row.resultMachine } } : {}),
        }
      : null;
    const view: AgentRequestView = {
      id: row.id,
      kind: row.kind,
      agentId: row.agentId,
      agentKind: row.agentKind,
      issueId: row.issueId,
      label: row.label,
      ...(row.name !== null ? { name: row.name } : {}),
      ...(row.prompt !== null ? { prompt: row.prompt } : {}),
      ...(row.hint !== null ? { hint: row.hint } : {}),
      ...(row.signIn !== null ? { signIn: { ...row.signIn } } : {}),
      ...(row.url !== null ? { url: row.url } : {}),
      createdAt: new Date(row.createdAtMs).toISOString(),
      expiresAt: new Date(row.expiresAtMs).toISOString(),
      status: row.status,
      endedAt: row.endedAtMs === null ? null : new Date(row.endedAtMs).toISOString(),
      ...(result ? { result } : {}),
    };
    const signal = row.status === 'pending' ? settledSignal() : { settled: Promise.resolve(), settle: () => undefined };
    return {
      view,
      ownerKey: ownerKeyOf(row),
      ownerDir: row.ownerDir,
      expiresAtMs: row.expiresAtMs,
      endedAtMs: row.endedAtMs,
      ...signal,
    };
  }

  /** PAN-5986 D-2: read the stored rows once, on the first method call. */
  function hydrate(): void {
    if (hydrated || !persistence) return;
    hydrated = true;
    let rows: StoredAgentRequest[];
    try {
      rows = persistence.loadAll();
    } catch (error) {
      console.warn(`[agent-requests] could not load stored requests: ${(error as Error).name}`);
      return;
    }
    const at = now();
    const dropped: string[] = [];
    for (const row of rows) {
      if (isReloadable(row, at)) records.set(row.id, heldFromRow(row));
      else dropped.push(row.id);
    }
    if (dropped.length > 0) store(dropped.join(', '), (port) => port.remove(dropped));
  }

  function settleHeld(record: HeldRequest, status: Exclude<AgentRequestStatus, 'pending'>, result?: AgentRequestResult): void {
    const endedAtMs = now();
    record.endedAtMs = endedAtMs;
    record.view.status = status;
    record.view.endedAt = new Date(endedAtMs).toISOString();
    if (result) record.view.result = { ...result, ...(result.machine ? { machine: { ...result.machine } } : {}) };
    record.settle();
    store(record.view.id, (port) => port.settle(record.view.id, status, endedAtMs, result ?? null));
  }

  function expireDue(): void {
    const at = now();
    for (const record of records.values()) {
      if (record.view.status === 'pending' && at >= record.expiresAtMs) settleHeld(record, 'expired');
    }
  }

  function prune(): void {
    const at = now();
    const removed: string[] = [];
    for (const [id, record] of records) {
      if (record.endedAtMs !== null && at - record.endedAtMs > ENDED_REQUEST_TTL_MS) {
        records.delete(id);
        removed.push(id);
      }
    }
    if (removed.length > 0) store(removed.join(', '), (port) => port.remove(removed));
  }

  function refresh(): void {
    hydrate();
    expireDue();
    prune();
  }

  function owned(id: string, caller: SelfCaller): HeldRequest | null {
    const record = records.get(id);
    return record && record.ownerKey === ownerKeyOf(caller) ? record : null;
  }

  function insert(
    caller: SelfCaller,
    fields: Pick<AgentRequestView, 'kind' | 'name' | 'prompt' | 'hint' | 'signIn' | 'url'>,
    timeoutMs: number,
    label: string,
  ): AgentRequestView {
    const createdAtMs = now();
    const expiresAtMs = createdAtMs + timeoutMs;
    const { settled, settle } = settledSignal();
    const view: AgentRequestView = {
      id: newId(),
      agentId: caller.agentId,
      agentKind: caller.agentKind,
      issueId: caller.issueId,
      label,
      ...fields,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      status: 'pending',
      endedAt: null,
    };
    const ownerDir = agentRequestOwnerDir(caller);
    records.set(view.id, { view, ownerKey: ownerKeyOf(caller), ownerDir, expiresAtMs, endedAtMs: null, settled, settle });
    store(view.id, (port) => port.insert({
      id: view.id,
      kind: view.kind,
      agentId: view.agentId,
      agentKind: view.agentKind,
      issueId: view.issueId,
      label: view.label,
      name: view.name ?? null,
      prompt: view.prompt ?? null,
      hint: view.hint ?? null,
      signIn: view.signIn ?? null,
      url: view.url ?? null,
      ownerDir,
      createdAtMs,
      expiresAtMs,
      status: 'pending',
      endedAtMs: null,
      resultFile: null,
      resultMachine: null,
    }));
    return copyView(view);
  }

  return {
    createSecret(caller, input) {
      refresh();
      const ownerKey = ownerKeyOf(caller);
      let pendingOfOwner = 0;
      for (const record of records.values()) {
        if (record.ownerKey !== ownerKey || record.view.status !== 'pending') continue;
        if (record.view.kind === 'secret' && record.view.name === input.name) {
          return { ok: true, created: false, request: copyView(record.view) };
        }
        pendingOfOwner += 1;
      }
      if (pendingOfOwner >= AGENT_REQUEST_PENDING_LIMIT) return { ok: false, code: 'too-many-requests' };
      const request = insert(caller, { kind: 'secret', name: input.name, prompt: input.prompt, ...(input.url === undefined ? {} : { url: input.url }) }, input.timeoutMs, input.label);
      return { ok: true, created: true, request };
    },

    createMachineLink(caller, input) {
      refresh();
      const ownerKey = ownerKeyOf(caller);
      const hint = input.hint.trim();
      const hintKey = hint.toLowerCase();
      let pendingOfOwner = 0;
      for (const record of records.values()) {
        if (record.ownerKey !== ownerKey || record.view.status !== 'pending') continue;
        if (record.view.kind === 'machine-link' && record.view.hint?.trim().toLowerCase() === hintKey) {
          return { ok: true, created: false, request: copyView(record.view) };
        }
        pendingOfOwner += 1;
      }
      if (pendingOfOwner >= AGENT_REQUEST_PENDING_LIMIT) return { ok: false, code: 'too-many-requests' };
      const request = insert(caller, { kind: 'machine-link', hint }, MACHINE_LINK_REQUEST_TIMEOUT_MS, input.label);
      return { ok: true, created: true, request };
    },

    createSignIn(caller, { site, reason, label, tabId, startOrigin, doneUrl, why }) {
      refresh();
      const ownerKey = ownerKeyOf(caller);
      let pendingOfOwner = 0;
      for (const record of records.values()) {
        if (record.ownerKey !== ownerKey || record.view.status !== 'pending') continue;
        if (record.view.signIn?.tabId === tabId) return { ok: true, created: false, request: copyView(record.view) };
        pendingOfOwner += 1;
      }
      if (pendingOfOwner >= AGENT_REQUEST_PENDING_LIMIT) return { ok: false, code: 'too-many-requests' };
      const signIn = { tabId, startOrigin, doneUrl, why };
      const request = insert(caller, { kind: 'sign-in', name: site, prompt: reason, signIn }, SIGN_IN_REQUEST_TIMEOUT_MS, label);
      return { ok: true, created: true, request };
    },

    createOwnSignIn(caller, { site, reason, label, url }) {
      refresh();
      const ownerKey = ownerKeyOf(caller);
      let pendingOfOwner = 0;
      for (const record of records.values()) {
        if (record.ownerKey !== ownerKey || record.view.status !== 'pending') continue;
        if (record.view.kind === 'sign-in' && record.view.url === url) return { ok: true, created: false, request: copyView(record.view) };
        pendingOfOwner += 1;
      }
      if (pendingOfOwner >= AGENT_REQUEST_PENDING_LIMIT) return { ok: false, code: 'too-many-requests' };
      const request = insert(caller, { kind: 'sign-in', name: site, prompt: reason, url }, SIGN_IN_REQUEST_TIMEOUT_MS, label);
      return { ok: true, created: true, request };
    },

    getForCaller(id, caller) {
      refresh();
      const record = owned(id, caller);
      return record ? copyView(record.view) : null;
    },

    async wait(id, caller, timeoutMs, signal) {
      refresh();
      const record = owned(id, caller);
      if (!record) return null;
      if (record.view.status !== 'pending') return copyView(record.view);
      const chunk = Math.min(Math.max(Math.trunc(timeoutMs) || 1, 1), WAIT_CHUNK_MS);
      const ms = Math.min(chunk, record.expiresAtMs - now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const delay = new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        timer = setTimeout(resolve, ms);
        onAbort = () => resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await Promise.race([record.settled, delay]);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
      expireDue();
      return copyView(record.view);
    },

    listPending() {
      refresh();
      return [...records.values()]
        .filter((record) => record.view.status === 'pending')
        .sort((a, b) => a.view.createdAt.localeCompare(b.view.createdAt))
        .map((record) => copyView(record.view));
    },

    getForAnswer(id) {
      refresh();
      const record = records.get(id);
      return record ? { view: copyView(record.view), ownerDir: record.ownerDir } : null;
    },

    settle(id, status, result) {
      refresh();
      const record = records.get(id);
      if (!record || record.view.status !== 'pending') return false;
      settleHeld(record, status, result);
      return true;
    },

    moveSignIn(id, tabId) {
      refresh();
      const view = records.get(id)?.view;
      if (view?.status !== 'pending' || !view.signIn) return;
      const facts = { ...view.signIn, tabId };
      view.signIn = facts;
      store(id, (port) => port.moveSignIn(id, facts));
    },
  };
}

/** The dashboard's one agent request store; a peer dashboard (PAN-5986 D-7) keeps it in memory only. */
export const agentRequests: AgentRequests = createAgentRequests(
  isPeerDashboardProcess() ? {} : { persistence: agentRequestRecords },
);

/** Write a delivered secret: <ownerDir>/secrets/<name>, dir 0700, file 0600, temp + rename. Returns the file path. Errors carry no value. */
export async function writeAgentSecretFile(ownerDir: string, name: string, value: string): Promise<string> {
  if (!SECRET_NAME_PATTERN.test(name)) throw new Error('secret name must match ^[A-Z][A-Z0-9_]{0,63}$');
  const dir = join(ownerDir, 'secrets');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode applies only to a directory it creates.
  await chmod(dir, 0o700);
  const file = join(dir, name);
  const partial = join(dir, `${name}.${randomUUID()}.partial`);
  try {
    await writeFile(partial, value, { flag: 'wx', mode: 0o600 });
    await rename(partial, file);
  } catch (error) {
    await unlink(partial).catch(() => undefined);
    throw error;
  }
  return file;
}
