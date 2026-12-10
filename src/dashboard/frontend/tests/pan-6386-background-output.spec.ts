/**
 * The Bash card's live output tail advances without a page reload (PAN-6386).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), modelled on
 * pan-5767-silent-reconnect.spec.ts. `npm run build` first: the fixture serves
 * the built frontend from `dist`.
 *
 * `/ws/rpc` is answered entirely by a fake RPC server built on
 * `page.routeWebSocket`; `connectToServer()` is never called. The fake speaks
 * the JSON wire format of `RpcSerialization.layerJson`: answers `Ping` with
 * `Pong`, `getSnapshot` and `replayEvents` with a success `Exit`, and sends a
 * conversation snapshot with one Bash work-log entry, then `backgroundTasks`
 * chunks on the same `subscribeConversationMessages` request.
 */

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const CONVERSATION_ID = 6386;
const TRANSCRIPT = '1:6386';
const CREATED_AT = '2026-12-10T12:00:00.000Z';
const TOOL_USE_ID = 'toolu_6386';
const TASK_ID = 'task_6386';

const conversation = {
  id: CONVERSATION_ID,
  name: 'pan-6386-uat',
  tmuxSession: 'pan-6386-uat',
  status: 'active' as const,
  cwd: '/tmp/pan-6386-uat',
  issueId: null,
  createdAt: CREATED_AT,
  endedAt: null,
  lastAttachedAt: CREATED_AT,
  sessionAlive: true,
  isFavorited: false,
  harness: 'claude-code' as const,
  title: 'PAN-6386 background output UAT',
};

const BASH_ENTRY = {
  id: TOOL_USE_ID,
  createdAt: CREATED_AT,
  label: 'Bash',
  tone: 'tool' as const,
  toolTitle: 'Bash',
  detail: 'npm run lint',
};

const WINDOW = { cursor: null, hasOlder: false, transcript: TRANSCRIPT };

interface ConversationPayload {
  conversationName?: string;
  agentId?: string;
  resume?: { afterSequence?: number; transcript?: string };
}

interface LoggedRequest {
  conn: number;
  id: string;
  tag: string;
  payload: unknown;
}

function backgroundTask(overrides: Record<string, unknown>) {
  return {
    toolUseId: TOOL_USE_ID,
    taskId: TASK_ID,
    status: 'running',
    tail: '',
    outputBytes: 0,
    truncated: false,
    ...overrides,
  };
}

/** A fake `/ws/rpc` server. One instance per test. */
class FakeRpcServer {
  conn = 0;
  readonly requests: LoggedRequest[] = [];
  readonly unanswered = new Set<string>();
  private readonly sockets = new Map<number, WebSocketRoute>();
  private readonly closed = new Set<number>();
  private sentSnapshot = false;

  async install(page: Page): Promise<void> {
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => this.accept(ws));
  }

  push(conn: number, requestId: string, values: unknown[]): void {
    this.send(conn, { _tag: 'Chunk', requestId, values });
  }

  /** The main conversation subscribe request (no `agentId`), once answered. */
  mainSubscribeRequest(): LoggedRequest | undefined {
    return this.requests.find((request) =>
      request.tag === WS_METHODS.subscribeConversationMessages
      && (request.payload as ConversationPayload).agentId === undefined);
  }

  private accept(ws: WebSocketRoute): void {
    const conn = ++this.conn;
    this.sockets.set(conn, ws);
    ws.onClose(() => { this.closed.add(conn); });
    ws.onMessage((raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const parsed = JSON.parse(text) as unknown;
      const frames = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
      for (const frame of frames) this.handle(conn, frame);
    });
  }

  private send(conn: number, frame: unknown): void {
    if (this.closed.has(conn)) return;
    this.sockets.get(conn)?.send(JSON.stringify(frame));
  }

  private handle(conn: number, frame: Record<string, unknown>): void {
    switch (frame['_tag']) {
      case 'Ping':
        this.send(conn, { _tag: 'Pong' });
        return;
      case 'Interrupt':
        return;
      case 'Request':
        break;
      default:
        return; // Ack, Eof: no reply
    }
    const id = String(frame['id']);
    const tag = String(frame['tag']);
    this.requests.push({ conn, id, tag, payload: frame['payload'] });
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
        return; // No heartbeat needed: this spec does not wait long enough to time out.
      case WS_METHODS.subscribeConversationMessages: {
        const payload = frame['payload'] as ConversationPayload;
        if (payload.agentId !== undefined || this.sentSnapshot) return;
        this.sentSnapshot = true;
        this.push(conn, id, [{
          kind: 'messages',
          snapshot: true,
          streaming: true,
          messages: [],
          workLog: [BASH_ENTRY],
          window: WINDOW,
        }]);
        return;
      }
      default:
        this.unanswered.add(tag);
    }
  }
}

async function mockHttp(page: Page): Promise<void> {
  await page.route('**/api/dashboard/session', (route) => route.fulfill({
    json: { ok: true, csrfToken: 'pan-6386' },
  }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [conversation] }));
  await page.route('**/api/conversations/**', (route) => {
    const url = route.request().url();
    if (url.includes('/pending-input')) return route.fulfill({ json: [] });
    if (url.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (url.includes('/messages')) {
      return route.fulfill({
        json: { messages: [], workLog: [BASH_ENTRY], streaming: true, window: WINDOW },
      });
    }
    if (new URL(url).pathname === `/api/conversations/${CONVERSATION_ID}`) return route.fulfill({ json: conversation });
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

test.afterEach(({}, testInfo) => {
  if (server.unanswered.size > 0) {
    testInfo.annotations.push({ type: 'unanswered-rpc-tags', description: [...server.unanswered].sort().join(', ') });
  }
});

test('the Bash card tail advances, and shows the exit status, without a page reload', async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await mockHttp(page);
    await server.install(page);
    await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Bash')).toBeVisible({ timeout: 20_000 });

    const main = await expect.poll(() => server.mainSubscribeRequest(), { timeout: 10_000 })
      .not.toBe(undefined)
      .then(() => server.mainSubscribeRequest()!);

    server.push(main.conn, main.id, [{
      kind: 'backgroundTasks',
      tasks: [backgroundTask({ status: 'running', tail: 'line-1', outputBytes: 6 })],
    }]);
    await expect(page.getByText('line-1')).toBeVisible({ timeout: 10_000 });

    server.push(main.conn, main.id, [{
      kind: 'backgroundTasks',
      tasks: [backgroundTask({ status: 'running', tail: 'line-1\nline-2', outputBytes: 13 })],
    }]);
    await expect(page.getByText('line-2')).toBeVisible({ timeout: 10_000 });

    server.push(main.conn, main.id, [{
      kind: 'backgroundTasks',
      tasks: [backgroundTask({ status: 'completed', exitCode: 0, tail: 'line-1\nline-2', outputBytes: 13 })],
    }]);
    await expect(page.getByText('exit 0')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('background-task-live-tail')).toHaveCount(0);
  } finally {
    await context.close();
  }
});
