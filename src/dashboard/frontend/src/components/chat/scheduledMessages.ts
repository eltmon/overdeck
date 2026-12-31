/**
 * PAN-4641 WI-11: the client side of scheduled messages — operator messages
 * the server holds until a conversation's usage limit resets.
 *
 * Plain fetch + polling (not react-query's useQuery): six test files mount
 * `ComposerFooter` with no `QueryClientProvider` ancestor, and an
 * unconditional `useQuery` call there would break every one (see
 * heldKickoff.tsx). One module-level store keyed by conversation name holds
 * the latest answer; every mounted, enabled subscriber shares one 15 s poller
 * per conversation (paused while the tab is hidden), so the composer and the timeline rows never fetch twice.
 *
 * While the server pushes the stamps of all queues (PAN-7355), the poller reads
 * only when something changed: a stamp that differs from the queue held here
 * (`applyScheduledStamps`), another sign of a usage limit
 * (`useScheduledLimitRefresh`), or a limit whose reset time has passed. The limit
 * itself has no stamp, so the queue is also read every 5 minutes.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { isPageStatusPushed } from '../../lib/pageStatusPush';
import { startVisiblePoll } from '../../lib/visiblePoll';
import type { ChatMessage, ConversationLimitState, ScheduledMessage } from './chat-types';

export type { ConversationLimitState, ScheduledMessage, ScheduledMessageStatus } from './chat-types';

export interface ScheduledMessagesSnapshot {
  supported: boolean;
  limit: ConversationLimitState | null;
  messages: ScheduledMessage[];
  /** PAN-8169: the conversation waited for its start when the server read these messages. */
  awaitingStart: boolean;
  /** PAN-8248: the first kept text as the server has it now, null when there is none. Undefined: not read yet, or an older server. */
  firstStartText?: string | null;
}

export interface ScheduledMessagesApi extends ScheduledMessagesSnapshot {
  schedule: (text: string) => Promise<void>;
  edit: (id: number, text: string) => Promise<void>;
  cancel: (id: number) => Promise<void>;
}

export const SCHEDULED_POLL_MS = 15_000;
/** While the server pushes the stamps: the longest time between two reads. */
export const SCHEDULED_SAFETY_MS = 300_000;

const EMPTY: ScheduledMessagesSnapshot = { supported: false, limit: null, messages: [], awaitingStart: false };

const snapshots = new Map<string, ScheduledMessagesSnapshot>();
const listeners = new Map<string, Set<() => void>>();
/** When the last read of each queue began. */
const readAt = new Map<string, number>();
const pollers = new Map<string, { count: number; stop: () => void }>();

function basePath(name: string): string {
  return `/api/conversations/${encodeURIComponent(name)}/scheduled-messages`;
}

/** The empty answer on a non-OK response, a non-JSON body or a rejected fetch. */
async function fetchScheduledMessages(name: string): Promise<ScheduledMessagesSnapshot> {
  try {
    const res = await fetchWithTimeout(basePath(name));
    if (!res.ok) return EMPTY;
    // .clone() so reading this body never consumes a Response another fetch
    // consumer (e.g. a test's blanket fetch mock) still needs to read.
    const body = (await res.clone().json()) as Partial<ScheduledMessagesSnapshot>;
    return {
      supported: body.supported === true,
      limit: body.limit ?? null,
      messages: Array.isArray(body.messages) ? body.messages : [],
      awaitingStart: body.awaitingStart === true,
      ...(body.firstStartText === undefined ? {} : { firstStartText: body.firstStartText }),
    };
  } catch {
    return EMPTY;
  }
}

function notify(name: string): void {
  for (const listener of listeners.get(name) ?? []) listener();
}

/** Re-fetches one conversation's queue and wakes every subscriber. */
export async function refreshScheduledMessages(name: string): Promise<void> {
  readAt.set(name, Date.now());
  snapshots.set(name, await fetchScheduledMessages(name));
  notify(name);
}

/** The poller's turn: a read, unless the server would have said that something changed. */
function pollScheduledMessages(name: string): void {
  const limit = snapshots.get(name)?.limit;
  const resetPassed = limit?.limited === true && limit.resetsAt !== null && Date.parse(limit.resetsAt) <= Date.now();
  const quiet = isPageStatusPushed('scheduledMessages') && !resetPassed && Date.now() - (readAt.get(name) ?? 0) < SCHEDULED_SAFETY_MS;
  if (!quiet) void refreshScheduledMessages(name);
}

/** What `scheduledMessageStamps` on the server gives for the queue held here; it leaves an empty queue out. */
function heldStamp(messages: readonly ScheduledMessage[]): string | undefined {
  return messages.length === 0 ? undefined : `${messages.length}-${Math.max(...messages.map((message) => Date.parse(message.updatedAt)))}`;
}

/** The server's stamps of all queues: read each queue on screen that differs. */
export function applyScheduledStamps(stamps: Readonly<Record<string, string>>): void {
  for (const name of pollers.keys()) {
    const held = snapshots.get(name);
    // Without an answer yet, its first read is still running.
    if (held && heldStamp(held.messages) !== stamps[name]) void refreshScheduledMessages(name);
  }
}

/** Reads the queue again when `signal` changes: it stands for what a usage limit starts or ends with. */
export function useScheduledLimitRefresh(conversationName: string, signal: string): void {
  const last = useRef({ conversationName, signal });
  useEffect(() => {
    const before = last.current;
    last.current = { conversationName, signal };
    if (before.conversationName !== conversationName || before.signal === signal) return;
    if (pollers.has(conversationName)) void refreshScheduledMessages(conversationName);
  }, [conversationName, signal]);
}

function retainPoller(name: string): void {
  const existing = pollers.get(name);
  if (existing) {
    existing.count += 1;
    return;
  }
  const stop = startVisiblePoll(() => { pollScheduledMessages(name); }, SCHEDULED_POLL_MS);
  pollers.set(name, { count: 1, stop });
  void refreshScheduledMessages(name);
}

function releasePoller(name: string): void {
  const existing = pollers.get(name);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count > 0) return;
  existing.stop();
  pollers.delete(name);
}

class ScheduledRequestError extends Error {
  constructor(message: string, readonly code: string | null) {
    super(message);
  }
}

async function mutate(name: string, method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<void> {
  const res = await fetchWithTimeout(`${basePath(name)}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    let error: string | null = null;
    let code: string | null = null;
    try {
      const parsed = (await res.clone().json()) as { error?: unknown; code?: unknown };
      if (typeof parsed.error === 'string') error = parsed.error;
      if (typeof parsed.code === 'string') code = parsed.code;
    } catch {
      // Non-JSON error body: fall back to the status.
    }
    throw new ScheduledRequestError(error ?? `Request failed (${res.status})`, code);
  }
  await refreshScheduledMessages(name);
}

/** The message of each conversation whose answer is still out: the same text sent again is the same message (PAN-8248). */
const unanswered = new Map<string, { text: string; id: string }>();

/** Keeps a message until the conversation starts. False: it has started, so the ordinary send is right (PAN-8169). */
export async function keepForStart(conversationName: string, text: string): Promise<boolean> {
  const before = unanswered.get(conversationName);
  const id = before?.text === text ? before.id : crypto.randomUUID();
  unanswered.set(conversationName, { text, id });
  try {
    await mutate(conversationName, 'POST', '', { message: text, forStart: true, clientMessageId: id });
    unanswered.delete(conversationName);
    return true;
  } catch (error) {
    if (error instanceof ScheduledRequestError && error.code === 'already-started') {
      unanswered.delete(conversationName);
      return false;
    }
    throw error;
  }
}

/** A conversation's scheduled messages; no request at all while `enabled` is false. */
export function useScheduledMessages(conversationName: string, enabled: boolean): ScheduledMessagesApi {
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => {};
    let set = listeners.get(conversationName);
    if (!set) {
      set = new Set();
      listeners.set(conversationName, set);
    }
    set.add(listener);
    retainPoller(conversationName);
    return () => {
      set.delete(listener);
      releasePoller(conversationName);
    };
  }, [conversationName, enabled]);
  const snapshot = useSyncExternalStore(subscribe, () => (enabled ? snapshots.get(conversationName) ?? EMPTY : EMPTY));
  const schedule = useCallback((text: string) => mutate(conversationName, 'POST', '', { message: text }), [conversationName]);
  const edit = useCallback((id: number, text: string) => mutate(conversationName, 'PATCH', `/${id}`, { message: text }), [conversationName]);
  const cancel = useCallback((id: number) => mutate(conversationName, 'DELETE', `/${id}`), [conversationName]);
  return { ...snapshot, schedule, edit, cancel };
}

function clockLabel(iso: string, now: Date): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** How a limit window reads in a sentence: `5-hour limit`, `weekly limit`, else `usage limit`. */
export function limitWindowLabel(window: string | null): string {
  if (window === 'five_hour') return '5-hour limit';
  if (window === 'seven_day') return 'weekly limit';
  return 'usage limit';
}

/** The timestamp line under a scheduled bubble. */
export function scheduledSendLabel(message: ScheduledMessage, now: Date): string {
  if (message.status === 'failed') return `Not sent: ${message.lastError ?? 'unknown error'}`;
  if (message.status === 'unknown') return 'Delivery not confirmed';
  if (message.status === 'sending') return 'Sending…';
  if (message.resetSource === 'start') return 'Waiting to be sent';
  if (message.resetSource === null) return 'Sends within a minute';
  if (message.resetSource === 'fallback') return `Tries again at about ${clockLabel(message.notBefore, now)} (reset time unknown)`;
  return `Sends at about ${clockLabel(message.notBefore, now)} (when your ${limitWindowLabel(message.limitWindow)} resets)`;
}

/** Undelivered rows as dimmed user bubbles for the end of the timeline. */
export function scheduledToChatMessages(messages: ReadonlyArray<ScheduledMessage>): ChatMessage[] {
  return messages.map((message) => ({
    id: `scheduled-${message.id}`,
    role: 'user',
    text: message.text,
    createdAt: message.createdAt,
    deliveryState: 'scheduled',
    scheduled: message,
  }));
}
