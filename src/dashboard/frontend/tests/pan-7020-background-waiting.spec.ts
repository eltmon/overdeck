/**
 * The waiting strip and the conversation-list marker for a background Bash
 * task still running after a turn ended (PAN-7020).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), modelled on
 * pan-6386-background-output.spec.ts. `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * `/ws/rpc` is answered entirely by a fake RPC server built on
 * `page.routeWebSocket`. Unlike the 6386 spec, both the snapshot and the
 * `/messages` HTTP mock are `streaming: false` with a completed turn, so the
 * conversation reads as idle except for the one background task still
 * running — that is the whole point of the strip and the list marker.
 */

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const CONVERSATION_ID = 7020;
const TRANSCRIPT = '1:7020';
const TOOL_USE_ID = 'toolu_7020';
const TASK_ID = 'task_7020';

const NOW = Date.now();
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

// The entry started 252 s ago (reads as "4m 12s" plus the test's own runtime);
// the assistant's completed turn is 240 s ago, after the entry, so the turn
// reads as ended rather than as a tool-activity gap (PAN-3770).
const ENTRY_CREATED_AT = iso(-252_000);
const USER_AT = iso(-260_000);
const ASSISTANT_CREATED_AT = iso(-245_000);
const ASSISTANT_COMPLETED_AT = iso(-240_000);

const conversation = {
  id: CONVERSATION_ID,
  name: 'pan-7020-uat',
  tmuxSession: 'pan-7020-uat',
  status: 'active' as const,
  cwd: '/tmp/pan-7020-uat',
  issueId: null,
  createdAt: USER_AT,
  endedAt: null,
  lastAttachedAt: USER_AT,
  sessionAlive: true,
  isFavorited: false,
  harness: 'claude-code' as const,
  title: 'PAN-7020 background waiting UAT',
  runningBackgroundTaskCount: 1,
};

const BASH_ENTRY = {
  id: TOOL_USE_ID,
  createdAt: ENTRY_CREATED_AT,
  label: 'Bash',
  tone: 'tool' as const,
  toolTitle: 'Bash',
  detail: 'Wait on PR 7019 e2e as tick timer',
};

const MESSAGES = [
  { id: 'u1', role: 'user' as const, text: 'Run the e2e wait for PR 7019.', createdAt: USER_AT },
  { id: 'a1', role: 'assistant' as const, text: 'Started the wait; it is running in the background.', createdAt: ASSISTANT_CREATED_AT, completedAt: ASSISTANT_COMPLETED_AT },
];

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
  // Keyed by conn, not a single flag: a screenshot test reloads the page, which opens a
  // new connection and must get its own snapshot (PAN-7020's stream semantics — a joining
  // stream gets every tracked task on its next run, same as a fresh subscribe).
  private readonly sentSnapshotToConn = new Set<number>();

  async install(page: Page): Promise<void> {
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => this.accept(ws));
  }

  push(conn: number, requestId: string, values: unknown[]): void {
    this.send(conn, { _tag: 'Chunk', requestId, values });
  }

  /** The main conversation subscribe request (no `agentId`), once answered. */
  mainSubscribeRequest(): LoggedRequest | undefined {
    return this.requests.findLast((request) =>
      request.tag === WS_METHODS.subscribeConversationMessages
      && (request.payload as ConversationPayload).agentId === undefined);
  }

  /** As above, but only a request on a connection newer than `minConn` — waited on after a
   * page reload, whose fresh connection's own subscribe is the one worth pushing to. */
  mainSubscribeRequestAfterConn(minConn: number): LoggedRequest | undefined {
    const request = this.mainSubscribeRequest();
    return request && request.conn > minConn ? request : undefined;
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
        if (payload.agentId !== undefined || this.sentSnapshotToConn.has(conn)) return;
        this.sentSnapshotToConn.add(conn);
        this.push(conn, id, [{
          kind: 'messages',
          snapshot: true,
          streaming: false,
          messages: MESSAGES,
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
    json: { ok: true, csrfToken: 'pan-7020' },
  }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [conversation] }));
  await page.route('**/api/conversations/**', (route) => {
    const url = route.request().url();
    if (url.includes('/pending-input')) return route.fulfill({ json: [] });
    if (url.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (url.includes('/messages')) {
      return route.fulfill({
        json: { messages: MESSAGES, workLog: [BASH_ENTRY], streaming: false, window: WINDOW },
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

async function openConversation(page: Page) {
  await mockHttp(page);
  await server.install(page);
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  const main = await expect.poll(() => server.mainSubscribeRequest(), { timeout: 20_000 })
    .not.toBe(undefined)
    .then(() => server.mainSubscribeRequest()!);
  server.push(main.conn, main.id, [{
    kind: 'backgroundTasks',
    tasks: [backgroundTask({ launchedAt: ENTRY_CREATED_AT })],
  }]);
  return main;
}

test('shows the waiting strip and list marker, reveals the entry, and clears on completion', async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const main = await openConversation(page);

    const strip = page.getByTestId('background-task-waiting-strip');
    await expect(strip).toBeVisible({ timeout: 20_000 });
    await expect(strip).toContainText('Wait on PR 7019 e2e as tick timer');
    await expect(strip).toContainText(/running 4m \d+s/);

    // playwright-uat.ac2: the conversation list row carries the same count. The
    // status glyph's own label is "<label>: <name>"; the strip's label has no
    // colon, so this regex picks the list row and not the strip.
    await expect(page.getByLabel(/^Waiting on 1 background task: /)).toBeVisible();

    // playwright-uat.ac3: clicking the row reveals the Bash entry's body.
    await page.getByTestId('background-task-waiting-row').click();
    await expect(page.getByTestId('background-task-output')).toBeVisible({ timeout: 10_000 });

    server.push(main.conn, main.id, [{
      kind: 'backgroundTasks',
      tasks: [backgroundTask({ status: 'completed', exitCode: 0, launchedAt: ENTRY_CREATED_AT })],
    }]);
    await expect(strip).toHaveCount(0);
  } finally {
    await context.close();
  }
});

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
];

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of VIEWPORTS) {
    test(`screenshot: ${theme} at ${viewport.name}px`, async ({ browser }, testInfo) => {
      test.setTimeout(60_000);
      const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: viewport.width, height: viewport.height } });
      try {
        const page = await context.newPage();
        await openConversation(page);
        const connBeforeReload = server.conn;
        await page.evaluate((t) => localStorage.setItem('overdeck.ui.theme', t), theme);
        await page.reload({ waitUntil: 'domcontentloaded' });
        const mainAfterReload = await expect.poll(() => server.mainSubscribeRequestAfterConn(connBeforeReload), { timeout: 20_000 })
          .not.toBe(undefined)
          .then(() => server.mainSubscribeRequestAfterConn(connBeforeReload)!);
        server.push(mainAfterReload.conn, mainAfterReload.id, [{
          kind: 'backgroundTasks',
          tasks: [backgroundTask({ launchedAt: ENTRY_CREATED_AT })],
        }]);

        const strip = page.getByTestId('background-task-waiting-strip');
        if (viewport.width < 768 && !(await strip.isVisible().catch(() => false))) {
          // Implementation checkpoint (390 px, unverified in planning): the
          // Command Deck's narrow layout may not render the conversation
          // pane on /conv/<id> at all. Record what did render instead of
          // failing the spec, and never build a /m surface for this issue.
          const rendered = await page.locator('body').innerText().catch(() => '(could not read body text)');
          testInfo.annotations.push({
            type: 'strip-not-rendered-at-390',
            description: rendered.slice(0, 500),
          });
        } else {
          await expect(strip).toBeVisible({ timeout: 20_000 });
        }

        await page.screenshot({ path: testInfo.outputPath(`${theme}-${viewport.name}.png`), fullPage: true });
      } finally {
        await context.close();
      }
    });
  }
}
