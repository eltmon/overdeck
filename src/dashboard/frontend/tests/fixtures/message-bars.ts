/**
 * One routed conversation for the message bars specs (PAN-7204): its newest
 * window over a fake `/ws/rpc`, its older pages, its outline, its bookmarks and
 * its questions (PAN-7670).
 */
import type { Page, WebSocketRoute } from '@playwright/test';
import { WS_METHODS, type OutlineRow, type QuestionRow } from '@overdeck/contracts';

export const CONVERSATION_ID = 7204;
const NAME = 'pan-7204-bars';
const TRANSCRIPT = '1:7204';
const WINDOW_ROWS = 75;
const JUMP_ROWS = 2000;
const START = Date.UTC(2026, 11, 20);

export type Kind = 'typed' | 'agent' | 'system' | 'handoff';
export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  completedAt: string;
  sequence: number;
  kind?: Kind;
  senderName?: string;
}

const at = (i: number) => new Date(START + i * 60_000).toISOString();

export const ask = (i: number, kind: Kind, text: string, senderName?: string): Message =>
  ({ id: `m${i}`, role: 'user', text, createdAt: at(i), completedAt: at(i), sequence: i, kind, ...(senderName ? { senderName } : {}) });
export const answer = (i: number, text: string): Message =>
  ({ id: `m${i}`, role: 'assistant', text, createdAt: at(i), completedAt: at(i), sequence: i });

const conversationNamed = (name: string, title = 'Message bars', cwd = '/tmp/pan-7204') => ({
  id: CONVERSATION_ID, name, tmuxSession: name, status: 'active', cwd, issueId: null,
  createdAt: at(0), endedAt: null, lastAttachedAt: at(0), sessionAlive: true, isFavorited: false,
  harness: 'claude-code', title, startedBy: 'operator',
});

const cursorOf = (message: Message) => JSON.stringify([message.createdAt, message.sequence, 0, message.id]);

export interface RoutedConversation {
  outlineRequests: string[];
  pageRequests: string[];
  /** How often the page asked for the questions. */
  questionRequests: string[];
  /** The ids of the answers in each report of what was seen. */
  seenReports: string[][];
  /** The ids in each click on Done. The next answer has no row that waits for them. */
  doneReports: string[][];
  /** Hold the next older pages until `release()`. */
  holdPages: () => () => void;
  /** The transcript gets one more message, and the live stream tells the page. */
  append: (message: Message) => void;
}

export async function routeConversation(page: Page, messages: Message[], compactions: Array<{ id: string; after: number }> = [], windowRows = WINDOW_ROWS, { questions, name = NAME, title, cwd }: { questions?: readonly QuestionRow[]; name?: string; title?: string; cwd?: string } = {}): Promise<RoutedConversation> {
  const conversation = conversationNamed(name, title, cwd);
  const boundaries = compactions.map(({ id, after }) => ({ id, timestamp: new Date(START + after * 60_000 + 30_000).toISOString(), at: after }));
  const outlineRequests: string[] = [];
  const pageRequests: string[] = [];
  const questionRequests: string[] = [];
  const seenReports: string[][] = [];
  const doneReports: string[][] = [];
  const bookmarks: Array<Record<string, unknown>> = [];
  let held: Promise<void> | null = null;
  let live: ((values: unknown[]) => void) | null = null;

  const slice = (end: number, rows: number) => {
    const start = Math.max(0, end - rows);
    return {
      messages: messages.slice(start, end), workLog: [],
      window: { cursor: start < end ? cursorOf(messages[start]!) : null, hasOlder: start > 0, transcript: TRANSCRIPT },
    };
  };
  const newest = () => ({
    ...slice(messages.length, windowRows), streaming: false,
    compactBoundaries: boundaries.map(({ id, timestamp }) => ({ id, timestamp })),
  });
  const outline = (): OutlineRow[] => [
    ...messages.filter((message) => message.role === 'user').map((message): OutlineRow => ({
      position: message.sequence, messageId: message.id, at: message.createdAt, preview: message.text.slice(0, 120),
      kind: message.kind === 'system' ? 'injected' : message.kind ?? 'typed', ...(message.senderName ? { senderName: message.senderName } : {}),
    })),
    ...boundaries.map((boundary): OutlineRow => ({ position: boundary.at, messageId: boundary.id, at: boundary.timestamp, kind: 'compaction', preview: '' })),
  ].sort((a, b) => a.position - b.position);

  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { ok: true, csrfToken: 'pan-7204' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [conversation] }));
  await page.route('**/api/conversations/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/pending-input')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (url.pathname.endsWith('/outline')) {
      outlineRequests.push(url.search);
      const after = Number(url.searchParams.get('after') ?? -1);
      return route.fulfill({ json: { supported: true, transcript: TRANSCRIPT, complete: true, rows: outline().filter((row) => row.position > after) } });
    }
    if (questions && url.pathname.endsWith('/questions')) {
      questionRequests.push(url.pathname);
      return route.fulfill({ json: { complete: true, tracksSeen: true, rows: questions.flatMap((row): QuestionRow[] => {
        if (!row.waits || !doneReports.flat().includes(row.waits.messageId)) return [row];
        const { waits: _waits, ...answered } = row;
        return row.asks ? [] : [answered];
      }) } });
    }
    if (questions && url.pathname.endsWith('/read-state')) {
      const { answers, done } = route.request().postDataJSON() as { answers?: string[]; done?: string[] };
      if (answers) seenReports.push(answers);
      if (done) doneReports.push(done);
      return route.fulfill({ json: { unread: false, markedUnread: false } });
    }
    if (url.pathname.includes('/bookmarks')) {
      if (route.request().method() === 'PUT') {
        const { label, messageCreatedAt } = route.request().postDataJSON() as { label: string; messageCreatedAt: string | null };
        const bookmark = { messageId: decodeURIComponent(url.pathname.split('/bookmarks/')[1]!), label, messageCreatedAt, createdAt: at(0), updatedAt: at(0) };
        bookmarks.push(bookmark);
        return route.fulfill({ json: { bookmark } });
      }
      return route.fulfill({ json: { bookmarks } });
    }
    if (url.pathname.endsWith('/messages')) {
      const before = url.searchParams.get('before');
      if (before === null) return route.fulfill({ json: newest() });
      pageRequests.push(url.search);
      if (held) await held;
      const end = messages.findIndex((message) => message.sequence === (JSON.parse(before) as [string, number])[1]);
      const rows = url.searchParams.get('jump') === '1' ? JUMP_ROWS : Number(url.searchParams.get('limit'));
      return route.fulfill({ json: slice(end, rows) }).catch(() => {});
    }
    if (url.pathname === `/api/conversations/${CONVERSATION_ID}` || url.pathname === `/api/conversations/${name}`) return route.fulfill({ json: conversation });
    return route.fulfill({ status: 404, json: { error: 'not found' } });
  });

  await page.routeWebSocket(/\/ws\/rpc/, (ws: WebSocketRoute) => {
    const send = (frame: unknown) => ws.send(JSON.stringify(frame));
    ws.onMessage((raw) => {
      const parsed = JSON.parse(raw.toString()) as unknown;
      for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>) {
        if (frame['_tag'] === 'Ping') send({ _tag: 'Pong' });
        if (frame['_tag'] !== 'Request') continue;
        const requestId = String(frame['id']);
        const succeed = (value: unknown) => send({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value } });
        if (frame['tag'] === WS_METHODS.getSnapshot) {
          succeed({ sequence: 1, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [], timestamp: new Date().toISOString() });
        } else if (frame['tag'] === WS_METHODS.replayEvents) {
          succeed([]);
        } else if (frame['tag'] === WS_METHODS.subscribeConversationMessages && (frame['payload'] as { agentId?: string }).agentId === undefined) {
          live = (values) => send({ _tag: 'Chunk', requestId, values });
          live([{ kind: 'messages', snapshot: true, ...newest() }]);
        }
      }
    });
  });

  return {
    outlineRequests,
    pageRequests,
    questionRequests,
    seenReports,
    doneReports,
    holdPages: () => {
      let release = () => {};
      held = new Promise((resolve) => { release = () => { held = null; resolve(); }; });
      return release;
    },
    append: (message) => {
      messages.push(message);
      live?.([{ kind: 'messages', messages: [message], workLog: [], streaming: false }]);
    },
  };
}
