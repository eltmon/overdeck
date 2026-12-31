/**
 * A reconnect after a ping timeout re-issues the conversation stream (PAN-5767).
 *
 * Up to Effect 4.0.0-beta.73 the socket protocol reconnected after a ping timeout
 * without failing in-flight requests. Before PAN-5767 every live `subscribe()`
 * stream sent on the old socket hung until a page reload. Since 4.2.2 the timeout
 * fails them, so each stream resubscribes as after a server close (PAN-4551).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * `/ws/rpc` is answered entirely by a fake RPC server built on
 * `page.routeWebSocket`; `connectToServer()` is never called. The isolated
 * server cannot host a live conversation (that needs a harness), and its
 * `/ws/rpc` handshake fails in a fresh browser context anyway (see
 * pan-4523-river-bands.spec.ts). The fake speaks the JSON wire format of
 * `RpcSerialization.layerJson`: answers `Ping` with `Pong`, `getSnapshot` and
 * `replayEvents` with a success `Exit`, heartbeats the domain stream every 5 s,
 * and sends one conversation snapshot chunk. Every other request tag is logged
 * as unanswered (the PRD's implementation checkpoint) and left pending.
 *
 * A "drop" is per connection: once set on connection 1, that connection sends
 * the page nothing (no `Pong`, no chunks) until the page closes it. Effect's
 * pinger keeps its 5 s cadence across reconnects, so a global timed drop could
 * time out connection 2 as well.
 */

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const CONVERSATION_ID = 5767;
const TRANSCRIPT = '1:5767';
const CREATED_AT = '2026-11-30T12:00:00.000Z';

const conversation = {
  id: CONVERSATION_ID,
  name: 'pan-5767-uat',
  tmuxSession: 'pan-5767-uat',
  status: 'active' as const,
  cwd: '/tmp/pan-5767-uat',
  issueId: null,
  createdAt: CREATED_AT,
  endedAt: null,
  lastAttachedAt: CREATED_AT,
  sessionAlive: true,
  isFavorited: false,
  harness: 'claude-code' as const,
  title: 'PAN-5767 silent reconnect UAT',
};

const FIRST_MESSAGE = {
  id: 'm1',
  role: 'assistant' as const,
  text: 'Before the reconnect.',
  createdAt: CREATED_AT,
  sequence: 1,
};

const WINDOW = { cursor: null, hasOlder: false, transcript: TRANSCRIPT };

interface LoggedFrame {
  conn: number;
  id: string;
  tag: string;
  payload: unknown;
  at: number;
}

interface ConversationPayload {
  conversationName?: string;
  agentId?: string;
  resume?: { afterSequence?: number; transcript?: string };
}

/** A fake `/ws/rpc` server. One instance per test. */
class FakeRpcServer {
  conn = 0;
  readonly requests: LoggedFrame[] = [];
  /** `${conn}:${requestId}` of every Interrupt the page sent. */
  readonly interrupts = new Set<string>();
  readonly unanswered = new Set<string>();
  readonly openedAt = new Map<number, number>();
  private readonly sockets = new Map<number, WebSocketRoute>();
  private readonly dropping = new Set<number>();
  private readonly closed = new Set<number>();
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private sentFirstConversation = false;
  private readonly waiters: Array<{ ready: () => boolean; resolve: () => void }> = [];

  /** Resolves once `ready()` holds; checked after each accept and each logged request (PAN-7016). */
  private until(ready: () => boolean): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ ready, resolve }));
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) {
      if (!waiter.ready()) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  }

  /** Connection `n` has been accepted. Only the test timeout bounds the wait. */
  connected(n: number): Promise<void> {
    return this.until(() => this.conn >= n);
  }

  /** At least `count` requests with `tag` arrived on connection `conn`. */
  untilSent(conn: number, tag: string, count: number): Promise<void> {
    return this.until(() => this.sent(conn, tag).length >= count);
  }

  async install(page: Page): Promise<void> {
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => this.accept(ws));
  }

  /** Stop answering `conn` until the page closes it (a ping timeout). */
  drop(conn: number): void {
    this.dropping.add(conn);
  }

  close(conn: number, code: number, reason: string): void {
    void this.sockets.get(conn)?.close({ code, reason });
  }

  push(conn: number, requestId: string, values: unknown[]): void {
    this.send(conn, { _tag: 'Chunk', requestId, values });
  }

  /** Requests with `tag` on `conn` that the page has not interrupted. */
  live(conn: number, tag: string): LoggedFrame[] {
    return this.requests.filter((request) =>
      request.conn === conn && request.tag === tag && !this.interrupts.has(`${conn}:${request.id}`));
  }

  sent(conn: number, tag: string): LoggedFrame[] {
    return this.requests.filter((request) => request.conn === conn && request.tag === tag);
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
  }

  private accept(ws: WebSocketRoute): void {
    const conn = ++this.conn;
    this.sockets.set(conn, ws);
    this.openedAt.set(conn, Date.now());
    this.wake();
    ws.onClose(() => {
      this.closed.add(conn);
    });
    ws.onMessage((raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const parsed = JSON.parse(text) as unknown;
      const frames = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
      for (const frame of frames) this.handle(conn, frame);
    });
  }

  private send(conn: number, frame: unknown): void {
    if (this.dropping.has(conn) || this.closed.has(conn)) return;
    this.sockets.get(conn)?.send(JSON.stringify(frame));
  }

  private handle(conn: number, frame: Record<string, unknown>): void {
    switch (frame['_tag']) {
      case 'Ping':
        this.send(conn, { _tag: 'Pong' });
        return;
      case 'Interrupt':
        this.interrupts.add(`${conn}:${String(frame['requestId'])}`);
        return;
      case 'Request':
        break;
      default:
        return; // Ack, Eof: no reply
    }
    const id = String(frame['id']);
    const tag = String(frame['tag']);
    this.requests.push({ conn, id, tag, payload: frame['payload'], at: Date.now() });
    this.wake();
    switch (tag) {
      case WS_METHODS.getSnapshot:
        this.send(conn, {
          _tag: 'Exit',
          requestId: id,
          exit: {
            _tag: 'Success',
            value: {
              sequence: 1,
              agents: [],
              specialists: [],
              derivedIssueStates: [],
              backendPanes: [],
              issues: [],
              timestamp: new Date().toISOString(),
            },
          },
        });
        return;
      case WS_METHODS.replayEvents:
        this.send(conn, { _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: [] } });
        return;
      case WS_METHODS.subscribeDomainEvents:
        this.timers.push(setInterval(() => {
          const now = Date.now();
          this.push(conn, id, [{ type: 'system.heartbeat', timestamp: new Date(now).toISOString(), payload: { ts: now } }]);
        }, 5_000));
        return;
      case WS_METHODS.subscribeConversationMessages:
        if (this.sentFirstConversation) return;
        this.sentFirstConversation = true;
        this.push(conn, id, [{
          kind: 'messages',
          snapshot: true,
          streaming: true,
          messages: [FIRST_MESSAGE],
          workLog: [],
          window: WINDOW,
        }]);
        return;
      default:
        this.unanswered.add(tag);
    }
  }
}

async function mockHttp(page: Page): Promise<void> {
  await page.route('**/api/dashboard/session', (route) => route.fulfill({
    json: { ok: true, csrfToken: 'pan-5767' },
  }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [conversation] }));
  await page.route('**/api/conversations/**', (route) => {
    const url = route.request().url();
    if (url.includes('/pending-input')) return route.fulfill({ json: [] });
    if (url.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (url.includes('/messages')) {
      // The same window as the stream snapshot, so the HTTP fallback can never
      // replace the cache's history.transcript.
      return route.fulfill({
        json: { messages: [FIRST_MESSAGE], workLog: [], streaming: true, window: WINDOW },
      });
    }
    if (new URL(url).pathname === `/api/conversations/${CONVERSATION_ID}`) return route.fulfill({ json: conversation });
    // Changes, kickoff, bookmarks, scheduled messages and the rest: each
    // caller treats a non-OK answer as empty.
    return route.fulfill({ status: 404, json: { error: 'not found' } });
  });
}

let dashboard: IsolatedDashboard;
let server: FakeRpcServer;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.beforeEach(() => {
  server = new FakeRpcServer();
});

test.afterEach(async ({}, testInfo) => {
  server.stop();
  if (server.unanswered.size > 0) {
    testInfo.annotations.push({ type: 'unanswered-rpc-tags', description: [...server.unanswered].sort().join(', ') });
  }
});

async function openConversation(page: Page): Promise<void> {
  await mockHttp(page);
  await server.install(page);
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(FIRST_MESSAGE.text)).toBeVisible({ timeout: 20_000 });
}

async function dropConnectionOne(): Promise<number> {
  server.drop(1);
  // The page gives connection 1 up after BUSY_SERVER_GRACE_MS of silence; the reconnect follows ~0.5 s later.
  await server.connected(2);
  return server.openedAt.get(2)!;
}

test('re-issues the conversation stream with resume after a ping timeout and renders a later append', async ({ browser }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await openConversation(page);
    const liveOnOne = server.live(1, WS_METHODS.subscribeConversationMessages).length;
    expect(liveOnOne).toBeGreaterThanOrEqual(1);

    const opened = await dropConnectionOne();

    await expect.poll(() => server.sent(2, WS_METHODS.subscribeConversationMessages).length, { timeout: 5_000 })
      .toBe(liveOnOne);
    const reissued = server.sent(2, WS_METHODS.subscribeConversationMessages);
    for (const request of reissued) {
      expect(request.at - opened).toBeLessThanOrEqual(5_000);
      const payload = request.payload as ConversationPayload;
      expect(payload.resume?.afterSequence).toBe(1);
      expect(payload.resume?.transcript).toBe(TRANSCRIPT);
    }

    const main = reissued.find((request) => (request.payload as ConversationPayload).agentId === undefined)!;
    server.push(2, main.id, [{
      kind: 'messages',
      streaming: true,
      messages: [{ id: 'm2', role: 'assistant', text: 'After the reconnect.', createdAt: CREATED_AT, sequence: 2 }],
      workLog: [],
    }]);
    await expect(page.getByText('After the reconnect.')).toBeVisible({ timeout: 10_000 });

    // The timeout failed the domain stream too. It comes back once, and its first event brings
    // one new snapshot, long before the 35 s staleness watchdog would (PAN-4551).
    await server.untilSent(2, WS_METHODS.getSnapshot, 1);
    expect(server.sent(2, WS_METHODS.getSnapshot)[0]!.at - opened).toBeLessThanOrEqual(15_000);
    expect(server.sent(2, WS_METHODS.getSnapshot)).toHaveLength(1);
    expect(server.sent(2, WS_METHODS.subscribeDomainEvents)).toHaveLength(1);
    expect(server.conn).toBe(2);
  } finally {
    await context.close();
  }
});

test('resubscribes exactly once after a server-side close', async ({ browser }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await openConversation(page);
    const liveOnOne = server.live(1, WS_METHODS.subscribeConversationMessages).length;
    expect(liveOnOne).toBeGreaterThanOrEqual(1);

    server.close(1, 1001, 'going away');
    await server.connected(2);
    // Sent at all: wait on the fake server's own log, bounded only by the test.
    await server.untilSent(2, WS_METHODS.subscribeConversationMessages, liveOnOne);
    await server.untilSent(2, WS_METHODS.subscribeDomainEvents, 1);
    // Sent only once: a negative window, then the exact counts.
    await page.waitForTimeout(6_000);
    expect(server.sent(2, WS_METHODS.subscribeConversationMessages)).toHaveLength(liveOnOne);
    expect(server.sent(2, WS_METHODS.subscribeDomainEvents)).toHaveLength(1);
  } finally {
    await context.close();
  }
});

test('a silent reconnect bootstraps the domain at most once', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await openConversation(page);

    const opened = await dropConnectionOne();
    // Covers EventRouter's 35 s staleness watchdog on the orphaned domain stream.
    await page.waitForTimeout(Math.max(0, opened + 45_000 - Date.now()));

    const snapshotsAfterOne = server.requests.filter((request) =>
      request.conn > 1 && request.tag === WS_METHODS.getSnapshot);
    expect(snapshotsAfterOne.length).toBeLessThanOrEqual(1);
    expect(server.conn).toBe(2);
  } finally {
    await context.close();
  }
});
