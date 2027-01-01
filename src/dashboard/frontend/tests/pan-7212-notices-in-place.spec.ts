/**
 * PAN-7212: losing and regaining the connection moves nothing on the page. The sign stands in the
 * health dot's place, its words in room that is always kept, and the message box says it in the empty
 * space under it. The server is really stopped and started, on an **isolated** dashboard. Only the
 * announcement of a restart is added to the page's event stream; pan-8411-planned-restart.spec.ts
 * takes it from the server.
 *
 * To save the state screenshots:
 *   cd src/dashboard/frontend && NOTICE_SCREENSHOT_DIR=<dir> npx playwright test tests/pan-7212-notices-in-place.spec.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { connectionSign, type ConnectionSignal } from './fixtures/connection-sign.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome } from './fixtures/project-home.js';
import { seedTokenRate, steadyLayout } from './fixtures/token-rate.js';

test.setTimeout(240_000);

const SHOTS = process.env.NOTICE_SCREENSHOT_DIR;
// A negative id keeps the transcript on the HTTP path, which is answered below.
const CONVERSATION = {
  id: -7212, name: 'pan-7212-notices', tmuxSession: 'pan-7212-notices', title: 'Notices stay in place', status: 'active',
  cwd: '/tmp/pan-7212-notices', issueId: null, createdAt: '2026-12-24T08:00:00.000Z', endedAt: null,
  lastAttachedAt: '2026-12-24T08:00:00.000Z', sessionAlive: true, isFavorited: false, model: 'claude-opus-5-5', effort: 'high',
};

/** Three agents at work, so that the bar is as full as the operator's. */
const WORKING = ['Release notes draft', 'Calendar sync rollout', 'Theme contrast review'].map((title, i) => ({
  ...CONVERSATION, id: i + 1, name: `rate-${i}`, tmuxSession: `conv-rate-${i}`, title, isWorking: true,
}));

let dashboard: IsolatedDashboard;
/** An empty HOME: with a real one the server indexes its conversations, and that chip's growing count moves its neighbors. */
let userHome: string;
test.beforeEach(async () => {
  userHome = mkdtempSync(path.join(tmpdir(), 'pan-7212-home-'));
  dashboard = await startIsolatedDashboard({ env: { HOME: userHome } });
  seedTokenRate(dashboard.home);
});
test.afterEach(async () => {
  await dashboard?.stop();
  rmSync(userHome, { recursive: true, force: true });
});

/** Every control of the top bar, the conversation list, the page and the message box, in one frame. */
function positions(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const found: Record<string, string> = {};
    const add = (name: string, el: Element | null) => {
      if (!el || el.getClientRects().length === 0) return;
      const { x, y, width, height } = el.getBoundingClientRect();
      found[name] = [x, y, width, height].map((n) => n.toFixed(1)).join(' ');
    };
    document.querySelectorAll('[data-testid="topbar"] button:not([aria-hidden="true"])').forEach((el, i) => {
      add(`bar ${i} ${el.getAttribute('data-testid') ?? el.getAttribute('title') ?? ''}`, el);
    });
    add('conversation list', document.querySelector('[data-component="conversation-list-rows"]'));
    add('page', document.querySelector('main'));
    add('message box', document.querySelector('[data-testid="conversation-composer-card"]'));
    return found;
  });
}

/** Notices that wait for the operator may still come while the page loads; they are not part of this test. */
async function settledPositions(page: Page): Promise<Record<string, string>> {
  let last = '';
  let same = 0;
  await expect.poll(async () => {
    const now = JSON.stringify(await positions(page));
    same = now === last ? same + 1 : 0;
    last = now;
    return same;
  }, { intervals: [500], timeout: 30_000 }).toBeGreaterThanOrEqual(4);
  return JSON.parse(last) as Record<string, string>;
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const own = await page.evaluate(() => [document.documentElement.dataset.theme ?? '', document.documentElement.classList.contains('dark')] as const);
  const themes = name.startsWith('desktop') ? ['broadsheet', 'ledger', 'blueprint'] : ['broadsheet', 'blueprint'];
  for (const theme of themes) {
    for (const mode of ['light', 'dark']) {
      await page.evaluate(([t, m]) => {
        document.documentElement.dataset.theme = t;
        document.documentElement.classList.toggle('dark', m === 'dark');
      }, [theme, mode]);
      await page.waitForTimeout(400); // the colors fade; nothing announces their end
      await page.screenshot({ path: path.join(SHOTS, `${name}-${mode}${theme === 'broadsheet' ? '' : `-${theme}`}.png`) });
    }
  }
  // Ledger's font is wider, so the positions compare only in the theme the page opened with.
  await page.evaluate(([t, dark]) => {
    document.documentElement.dataset.theme = t as string;
    document.documentElement.classList.toggle('dark', dark as boolean);
  }, own);
}

/** What an outage says that is too faint in Blueprint, whose top bar is navy in both modes: text under 4.5 to 1, the sign under 3. */
async function expectReadableInBlueprint(page: Page): Promise<void> {
  const look = (theme: string, dark: boolean) => page.evaluate(([t, d]) => {
    document.documentElement.dataset.theme = t as string;
    document.documentElement.classList.toggle('dark', d as boolean);
  }, [theme, dark]);
  const own = await page.evaluate(() => [document.documentElement.dataset.theme ?? '', document.documentElement.classList.contains('dark')] as const);
  for (const dark of [false, true]) {
    await look('blueprint', dark);
    // Polled, because the colors fade.
    await expect.poll(() => page.evaluate(() => {
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const luminance = (colors: string[]) => {
        for (const color of ['white', ...colors]) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const faint: string[] = [];
      let seen = 0;
      for (const [selector, least] of [
        ['[data-testid="topbar-signal-slot"] button', 4.5], ['[data-testid="token-rate-connection"]', 4.5], ['[data-testid="system-health-pill"] svg', 3],
        ['[data-testid="composer-outage"]', 4.5], ['[data-testid="connection-notice"] :is(p, button)', 4.5],
      ] as const) {
        for (const el of document.querySelectorAll(selector)) {
          if (!el.checkVisibility()) continue;
          seen += 1;
          const behind: string[] = [];
          for (let node: Element | null = el; node; node = node.parentElement) behind.unshift(getComputedStyle(node).backgroundColor);
          const [low, high] = [luminance(behind), luminance([...behind, getComputedStyle(el).color])].sort((a, b) => a - b);
          const ratio = (high! + 0.05) / (low! + 0.05);
          if (ratio < least) faint.push(`${selector}: ${ratio.toFixed(2)}`);
        }
      }
      return seen === 0 ? ['nothing to check'] : faint;
    }), { message: `Blueprint ${dark ? 'dark' : 'light'}` }).toEqual([]);
  }
  await look(...own);
}

for (const [name, viewport, words] of [
  ['desktop', { width: 1600, height: 900 }, 'topbar-signal-slot'],
  ['laptop', { width: 1440, height: 900 }, 'token-rate-connection'],
  ['small-laptop', { width: 1280, height: 800 }, 'token-rate-connection'],
  ['narrow', { width: 1000, height: 800 }, null],
  ['phone', { width: 375, height: 780 }, null],
] as const) {
  test(`${name}: nothing moves while the connection goes and comes back`, async ({ browser }) => {
    const context = await browser.newContext({ viewport });
    try {
      await context.addInitScript(() => localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false'));
      await context.route('**/api/conversations', (route) => (
        route.request().method() === 'GET' ? route.fulfill({ json: [CONVERSATION, ...WORKING] }) : route.fallback()
      ));
      await context.route('**/api/conversations/**', (route) => {
        const url = route.request().url();
        if (url.includes('/pending-input')) return route.fulfill({ json: [] });
        if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
        if (url.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
        return route.fulfill({ json: CONVERSATION });
      });
      const page = await context.newPage();
      let socketsDown = false;
      const sockets = new Set<WebSocketRoute>();
      let events: { ws: WebSocketRoute; requestId: string } | null = null;
      await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
        if (socketsDown) return void ws.close();
        const server = ws.connectToServer();
        server.onMessage((message) => ws.send(message));
        ws.onMessage((message) => {
          for (const frame of [JSON.parse(String(message))].flat() as Array<{ _tag: string; id?: string; tag?: string }>) {
            if (frame._tag === 'Request' && frame.tag === 'pan.subscribeDomainEvents') events = { ws, requestId: frame.id! };
          }
          server.send(message);
        });
        sockets.add(ws);
      });
      /** An event of sequence -1 is live only, so the page's replay does not miss or repeat anything. */
      const announce = (type: string, payload: object) => {
        const event = { type, sequence: -1, timestamp: new Date().toISOString(), payload: { reason: 'post-merge deploy', issueId: 'PAN-7212', ...payload } };
        events!.ws.send(JSON.stringify({ _tag: 'Chunk', requestId: events!.requestId, values: [event] }));
      };
      await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION.id}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('conversation-composer-card')).toBeVisible({ timeout: 30_000 });
      await expect(connectionSign(page, 'none')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('agents-menu-trigger')).toHaveAttribute('aria-label', '3 agents working, 47k tokens per minute', { timeout: 30_000 });
      await steadyLayout(page);
      const before = await settledPositions(page);
      expect(Object.keys(before)).toEqual(expect.arrayContaining(['page', 'message box']));

      const outageLine = page.getByTestId('composer-outage');
      const during = async (signal: ConnectionSignal, word: string, sentence: string, sends: boolean) => {
        const sign = connectionSign(page, signal);
        await expect(sign).toBeVisible({ timeout: 45_000 });
        await expect(sign).toContainText(sentence);
        // The words stand in one place, or in none.
        for (const place of ['topbar-signal-slot', 'token-rate-connection']) {
          await expect(page.getByTestId(place), `${place} at ${name}`).toBeVisible({ visible: place === words });
        }
        await expect(page.getByTestId('token-rate-value')).toBeVisible({ visible: words === 'topbar-signal-slot' });
        if (words) {
          await expect(page.getByTestId(words)).toHaveText(word);
          expect(await page.getByTestId(words).evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getBoundingClientRect().width <= el.getBoundingClientRect().width;
          }), `"${word}" fits its room`).toBe(true);
        }
        await expect(outageLine).toHaveCount(sends ? 0 : 1);
        expect(await positions(page), `${signal} moved something`).toEqual(before);
        await expectReadableInBlueprint(page);
        await shoot(page, `${name}-${signal}`);
      };
      /** "Reconnected" also moves nothing, and goes by itself. */
      const back = async () => {
        await expect(connectionSign(page, 'reconnected')).toBeVisible({ timeout: 90_000 });
        expect(await positions(page), 'reconnected moved something').toEqual(before);
        await expect(connectionSign(page, 'none')).toBeVisible({ timeout: 10_000 });
        await expect(outageLine).toHaveCount(0);
      };

      // Only the live updates are down: messages still go out.
      socketsDown = true;
      for (const ws of sockets) await ws.close();
      sockets.clear();
      await during('delayed', 'Updates delayed', 'Live updates are delayed — reconnecting', true);
      socketsDown = false;
      await back();

      // A restart that is announced.
      announce('dashboard.lifecycle_started', { trigger: 'deploy-script' });
      await during('restarting', 'Restarting…', 'Overdeck server is restarting', false);
      announce('dashboard.lifecycle_completed', { durationMs: 1_000 });
      await back();

      // The server is gone.
      await dashboard.stop({ keepHome: true });
      await during('unreachable', 'Offline', "Can't reach the Overdeck server — showing data from", false);
      await expect(outageLine).toHaveText("Can't reach the server · your message will wait");
      await connectionSign(page, 'unreachable').click();
      const notice = page.getByRole('dialog', { name: 'System health' }).getByTestId('connection-notice');
      await expect(notice).toContainText("Can't reach the Overdeck server");
      await expect(notice.getByRole('button', { name: 'Retry' })).toBeInViewport({ ratio: 1 });
      await expect(notice.getByRole('button', { name: 'Force Restart' })).toBeInViewport({ ratio: 1 });
      await expectReadableInBlueprint(page);
      await shoot(page, `${name}-unreachable-open`);
      await page.keyboard.press('Escape');

      dashboard = await startIsolatedDashboard({ port: dashboard.port, home: dashboard.home, env: { HOME: userHome } });
      await back();
      expect(await settledPositions(page)).toEqual(before);
    } finally {
      await context.close();
    }
  });
}

// PAN-7263: 1280 px is where the token graph first shows, 1500 px where the words do.
for (const width of [1280, 1500]) {
  test(`the breadcrumb of a project stays whole at ${width} px beside the token rate while the server is offline`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
    // The seeded Home has no stream, so put in the widest rate the bar shows.
    await page.getByTestId('token-rate-value').first().evaluate((el) => { el.textContent = '999k/min'; });
    await steadyLayout(page);
    const crumb = () => page.evaluate(() => ({
      agents: document.querySelector('[data-testid="agents-menu-trigger"]')!.getBoundingClientRect().width,
      left: document.querySelector('[data-testid="topbar-crumb"]')!.getBoundingClientRect().left,
      width: document.querySelector('[data-testid="topbar-crumb"]')!.getBoundingClientRect().width,
      cut: [...document.querySelectorAll<HTMLElement>('[data-testid="topbar-crumb"] span:not([aria-hidden])')]
        .filter((span) => span.scrollWidth > span.clientWidth).map((span) => span.textContent),
    }));
    const before = await crumb();
    expect(before.cut).toEqual([]);

    await page.route('**/api/health', (route) => route.abort());
    await page.route('**/api/version', (route) => route.abort());
    await expect(connectionSign(page, 'unreachable')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId('topbar-signal-slot')).toBeVisible({ visible: width >= 1500 });
    await steadyLayout(page);
    expect(await crumb()).toEqual(before);
    // After 150 s without a snapshot the rate is unknown, and the bar must not notice.
    await page.getByTestId('token-rate-value').first().evaluate((el) => { el.textContent = '—'; });
    await steadyLayout(page);
    expect(await crumb()).toEqual(before);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}
