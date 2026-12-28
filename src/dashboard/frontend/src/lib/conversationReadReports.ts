/**
 * PAN-7135: tells the server which conversation the operator has in view, so
 * its unread mark goes away in every browser. In view means: a
 * `ConversationPanel` that intersects the viewport, in a visible document
 * whose window has focus. The phone app needs no window focus, because a web
 * view can be in front without it.
 *
 * It also names the conversation's project as open on this page (PAN-7679).
 */
import { useEffect, type RefObject } from 'react';
import { useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { create } from 'zustand';

import { fetchWithTimeout } from './apiFetch';
import { isNativeShell } from './nativeShell';
import { addOpenClaim, type ClaimedConv } from './openProjects';

/** `read`: it came into view, or Mark as read. `seen`: it was in view until now, or got news there. `unread`: Mark as unread. */
export type ReadAction = 'read' | 'seen' | 'unread';

interface ReadStateRow {
  name: string;
  unread?: boolean;
  markedUnread?: boolean;
  newAnswerCount?: number;
}

type ViewedCounts = Readonly<Record<string, number>>;

interface ViewedConversationsStore {
  /** Panels in view per conversation name: one conversation can be open in two panes. */
  viewed: ViewedCounts;
  enter(name: string): void;
  leave(name: string): void;
}

export const useViewedConversations = create<ViewedConversationsStore>((set) => ({
  viewed: {},
  enter: (name) => set(({ viewed }) => ({ viewed: { ...viewed, [name]: (viewed[name] ?? 0) + 1 } })),
  leave: (name) => set(({ viewed }) => {
    const { [name]: count = 0, ...others } = viewed;
    return { viewed: count > 1 ? { ...others, [name]: count - 1 } : others };
  }),
}));

/**
 * The rows with no mark on a conversation in view, unless the operator marked
 * it unread: its report is on the way, and the mark would blink after each
 * turn. Every other row keeps its identity, because the list memo needs it.
 */
export function withViewedRead<T extends ReadStateRow>(rows: T[], viewed: ViewedCounts): T[] {
  const masks = (row: T) => row.unread === true && !row.markedUnread && Boolean(viewed[row.name]);
  return rows.some(masks) ? rows.map((row) => (masks(row) ? { ...row, unread: false } : row)) : rows;
}

const LIST_KEYS: readonly QueryKey[] = [['conversations'], ['mobile-conversations']];
/** One conversation under a key that can be an id, so its data tells which one it is. */
const SINGLE_KEYS: readonly QueryKey[] = [['mobile-conversation'], ['popout-conversation']];

type ReadFields = { unread: boolean; markedUnread: boolean; newAnswerCount?: number };

/**
 * Put `fields` on every cached copy of the conversation. A read that is running
 * can carry the older state, so it is cancelled first, but only where a row
 * changes: cancelling a first load would leave the list empty.
 */
function patchReadState(queryClient: QueryClient, name: string, fields: (row: ReadStateRow) => ReadFields): void {
  const patch = (queryKey: QueryKey, change: (data: unknown) => unknown) => {
    const data = queryClient.getQueryData(queryKey);
    const next = change(data);
    if (next === data) return;
    void queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, next);
  };
  const patchRow = (row: ReadStateRow): ReadStateRow => {
    if (row.name !== name) return row;
    const { unread, markedUnread, newAnswerCount = row.newAnswerCount } = fields(row);
    const same = Boolean(row.unread) === unread && Boolean(row.markedUnread) === markedUnread && (row.newAnswerCount ?? 0) === (newAnswerCount ?? 0);
    return same ? row : { ...row, unread, markedUnread, ...(newAnswerCount === undefined ? {} : { newAnswerCount }) };
  };
  for (const queryKey of LIST_KEYS) {
    patch(queryKey, (data) => {
      if (!Array.isArray(data)) return data;
      const rows = (data as ReadStateRow[]).map(patchRow);
      return rows.some((row, index) => row !== data[index]) ? rows : data;
    });
  }
  for (const prefix of SINGLE_KEYS) {
    for (const [queryKey] of queryClient.getQueriesData({ queryKey: prefix })) {
      patch(queryKey, (data) => (data ? patchRow(data as ReadStateRow) : data));
    }
  }
}

function expectedFields(action: ReadAction): (row: ReadStateRow) => ReadFields {
  if (action === 'read') return () => ({ unread: false, markedUnread: false });
  if (action === 'unread') return () => ({ unread: true, markedUnread: true });
  return (row) => ({ unread: Boolean(row.markedUnread), markedUnread: Boolean(row.markedUnread) });
}

export class ReadReportError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ReadReportError';
  }
}

/**
 * Report to the server. The cached rows show the expected result at once and
 * the answer after that. `keepalive`: the report on leaving outlives the page.
 *
 * PAN-7670: `answers` are the message ids of the answers that were on screen, or `all` with Mark as read.
 */
export async function sendReadAction(queryClient: QueryClient, name: string, action: ReadAction, answers?: readonly string[] | 'all'): Promise<void> {
  const expected = expectedFields(action);
  patchReadState(queryClient, name, answers === 'all' ? (row) => ({ ...expected(row), newAnswerCount: 0 }) : expected);
  const res = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}/read-state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, answers }),
    keepalive: true,
  });
  const body = await res.json().catch(() => null) as (Partial<ReadFields> & { error?: string }) | null;
  if (!res.ok) throw new ReadReportError(res.status, body?.error || 'Failed to update the unread mark');
  // An open "My questions" still shows them as new.
  if (answers === 'all') void queryClient.invalidateQueries({ queryKey: ['conversation-questions', 'conversation', name] });
  const answer = { unread: body?.unread === true, markedUnread: body?.markedUnread === true };
  // A turn that ended after the report arrived. In view, the next poll tells it, so reports follow the pace of the polls.
  if (answer.unread && !answer.markedUnread && useViewedConversations.getState().viewed[name]) return;
  patchReadState(queryClient, name, () => answer);
}

/** After a 401 or 403 this browser may not report; asking again before the page loads again changes nothing. */
let reportsRefused = false;

export function _resetReadReportsForTests(): void {
  reportsRefused = false;
  useViewedConversations.setState({ viewed: {} });
}

/**
 * A failed report repairs itself: the next poll says `unread` again, and the panel in view reports again.
 * Returns whether the server took it.
 */
export async function reportRead(queryClient: QueryClient, name: string, action: ReadAction, answers?: readonly string[]): Promise<boolean> {
  if (reportsRefused) return false;
  try {
    await sendReadAction(queryClient, name, action, answers);
    return true;
  } catch (error) {
    if (error instanceof ReadReportError && (error.status === 401 || error.status === 403)) reportsRefused = true;
    return false;
  }
}

/**
 * Report when this panel's conversation comes into view (`read`), when it
 * leaves view (`seen`: a turn can have ended seconds before, which no poll has
 * shown yet), and when news arrives while it is in view (`seen`).
 */
export function useConversationReadReports(
  conversation: ReadStateRow & Omit<ClaimedConv, 'origin'> & { id: number; origin?: string },
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  const queryClient = useQueryClient();
  const { name } = conversation;
  const active = enabled && conversation.id > 0 && (conversation.origin ?? 'local') === 'local';
  const news = active && conversation.unread === true && !conversation.markedUnread;

  // PAN-7679: a conversation on screen names its project, also without focus, and also one that is not reported here.
  // Not on mount: the deck keeps its hidden tabs mounted.
  const { projectKey, cwd, gitOrigin, origin } = conversation;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let removeClaim: (() => void) | null = null;
    const show = (shown: boolean) => {
      if (shown === (removeClaim !== null)) return;
      removeClaim?.();
      removeClaim = shown ? addOpenClaim({ conversation: { projectKey, cwd, gitOrigin, origin } }) : null;
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => show(entries.at(-1)?.isIntersecting === true));
    if (observer) observer.observe(root);
    else show(true);
    return () => {
      observer?.disconnect();
      show(false);
    };
  }, [projectKey, cwd, gitOrigin, origin, rootRef]);

  // Before the effect that brings the panel into view, so opening an unread conversation sends `read` alone.
  useEffect(() => {
    if (news && useViewedConversations.getState().viewed[name]) void reportRead(queryClient, name, 'seen');
  }, [news, name, queryClient]);

  useEffect(() => {
    const root = rootRef.current;
    if (!active || !root) return;
    const { enter, leave } = useViewedConversations.getState();
    let shown = typeof IntersectionObserver === 'undefined';
    let viewed = false;
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const setViewed = (next: boolean) => {
      if (next === viewed) return;
      viewed = next;
      if (next) enter(name);
      void reportRead(queryClient, name, next ? 'read' : 'seen');
      if (!next) leave(name);
    };
    const update = () => setViewed(shown && document.visibilityState === 'visible' && (isNativeShell() || document.hasFocus()));
    // Focus that moves into an iframe of this page blurs the window too, but the document keeps focus: look again after it.
    const onBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(update, 0);
    };
    const onPageHide = () => setViewed(false);
    const observer = shown ? null : new IntersectionObserver((entries) => {
      shown = entries.at(-1)?.isIntersecting === true;
      update();
    });
    observer?.observe(root);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    update();
    return () => {
      clearTimeout(blurTimer);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      setViewed(false);
    };
  }, [active, name, queryClient, rootRef]);
}
