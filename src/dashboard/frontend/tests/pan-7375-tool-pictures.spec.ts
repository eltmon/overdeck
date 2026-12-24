/**
 * The pictures an agent looked at open from their tool row (PAN-7375).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the
 * operator's live dashboard on :3011), modelled on pan-6386-background-output.spec.ts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * `/ws/rpc` is a fake that speaks the JSON wire format of `RpcSerialization.layerJson`,
 * and `page.route` answers the picture requests.
 */

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const CONVERSATION_ID = 7375;
const CREATED_AT = '2026-12-24T12:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const conversation = {
  id: CONVERSATION_ID,
  name: 'pan-7375-uat',
  tmuxSession: 'pan-7375-uat',
  status: 'active' as const,
  cwd: '/tmp/pan-7375-uat',
  issueId: null,
  createdAt: CREATED_AT,
  endedAt: null,
  lastAttachedAt: CREATED_AT,
  sessionAlive: true,
  isFavorited: false,
  harness: 'claude-code' as const,
  title: 'PAN-7375 tool pictures UAT',
};

const picture = { mediaType: 'image/png' as const, bytes: PNG.length };
const workLog = [
  {
    id: 'toolu_one', createdAt: CREATED_AT, label: 'Read', tone: 'tool' as const, toolTitle: 'Read', detail: 'board.png', result: '', sequence: 1,
    toolInput: { file_path: '/p/board.png' }, pictures: [{ ...picture, width: 1920, height: 2160 }],
  },
  {
    id: 'toolu_three', createdAt: CREATED_AT, label: 'screenshots', tone: 'tool' as const, toolTitle: 'screenshots', result: '', sequence: 2,
    pictures: [picture, picture, picture],
  },
];
const history = { messages: [], workLog, streaming: false, window: { cursor: null, hasOlder: false, transcript: '1:7375' } };

/** Answers the RPC calls the page needs; every other call stays open. */
async function fakeRpc(page: Page): Promise<void> {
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
        } else if (frame['tag'] === WS_METHODS.subscribeConversationMessages) {
          send({ _tag: 'Chunk', requestId, values: [{ kind: 'messages', snapshot: true, ...history }] });
        }
      }
    });
  });
}

/** Mocks the conversation's HTTP reads and returns the picture URLs that the page asks for. */
async function mockHttp(page: Page): Promise<string[]> {
  const pictures: string[] = [];
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { ok: true, csrfToken: 'pan-7375' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [conversation] }));
  await page.route('**/api/conversations/**', (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname.includes('/pictures/')) {
      pictures.push(pathname + search);
      return route.fulfill({ body: PNG, contentType: 'image/png' });
    }
    if (pathname.endsWith('/pending-input')) return route.fulfill({ json: [] });
    if (pathname.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (pathname.endsWith('/messages')) return route.fulfill({ json: history });
    if (pathname === `/api/conversations/${CONVERSATION_ID}`) return route.fulfill({ json: conversation });
    return route.fulfill({ status: 404, json: { error: 'not found' } });
  });
  return pictures;
}

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

test('a picture opens from the sign and from a preview, and the arrow keys move between pictures', async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    const requested = await mockHttp(page);
    await fakeRpc(page);
    await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });

    const base = `/api/conversations/${conversation.name}/tool-body`;
    const lightbox = page.getByTestId('image-lightbox');
    const previews = page.getByTestId('tool-picture-previews');
    const decodedWidth = () => lightbox.locator('img').evaluate((img) => (img as HTMLImageElement).naturalWidth);

    // The sign of a closed row: no request before the click, and the row stays closed.
    const sign = page.getByRole('button', { name: 'View picture', exact: true });
    await expect(sign).toHaveText('1920 × 2160', { timeout: 20_000 });
    expect(requested).toEqual([]);
    await sign.click();
    await expect(lightbox).toBeVisible();
    await expect(lightbox).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.8)');
    await expect.poll(decodedWidth).toBe(1);
    expect(requested).toEqual([`${base}/toolu_one/pictures/0?seq=1`]);
    await expect(previews).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);

    // The previews of an opened row keep their size when the pictures arrive.
    await page.getByText('screenshots', { exact: true }).click();
    const boxes = previews.getByRole('button');
    await expect(boxes).toHaveCount(3);
    expect(await boxes.first().boundingBox()).toMatchObject({ width: 240, height: 160 });
    await boxes.nth(1).click();
    await expect(lightbox.getByText('2 / 3')).toBeVisible();
    await expect.poll(decodedWidth).toBe(1);
    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByText('3 / 3')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(lightbox.getByText('1 / 3')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);
  } finally {
    await context.close();
  }
});
