// playwright-ci: exclude needs the screen reader Orca and a virtual screen; run scripts/a11y-orca.sh
/**
 * PAN-7927: what the screen reader Orca really says on the main pages.
 *
 * `scripts/a11y-orca.sh` starts Orca without sound on a virtual screen and runs this spec in it. The
 * keys go through the X server (`xdotool`), because Orca never sees the ones Playwright sends. Each
 * step writes what Orca said to test-results/pan-7927/orca/journeys.json. The spec fails when a page does
 * not open, when Orca is silent from start to end, and when a message of PAN-8432 is not spoken: that a
 * message was sent, the answer, the command of a permission prompt and the text of the terminal.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WS_METHODS } from '@overdeck/contracts';
import { expect, test, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { manyRows, THREAD_PROJECT } from './fixtures/conversation-thread-rows.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { startLookDashboard, THEME_PAGES, withLookPage } from './fixtures/theme-pages.js';

// A step that finds nothing must not hold up the journeys after it.
test.use({ actionTimeout: 8_000 });

const LOG = process.env.PAN_ORCA_LOG ?? '';
const OUT = join('test-results', 'pan-7927', 'orca');
const VIEWPORT = { width: 1440, height: 900 };
const AT = '2026-12-23T14:30:00.000Z';
const ROW = {
  id: 7927, name: 'orca-talk', tmuxSession: 'conv-orca-talk', title: 'Orca listens here', status: 'active', cwd: '/home/dev/alpha',
  issueId: null, createdAt: AT, endedAt: null, lastAttachedAt: AT, lastActivityAt: AT, sessionAlive: true, isFavorited: false,
  isWorking: false, harness: 'claude-code', model: 'claude-opus-5-6', startedBy: 'operator',
};
const TALK = [
  { id: 'u1', role: 'user', text: 'Where is the kettle?', createdAt: AT },
  { id: 'a1', role: 'assistant', text: 'The kettle is in the kitchen.', createdAt: AT, completedAt: AT },
];

type Result = 'spoken' | 'event delivered but not spoken' | 'no event';
interface Step { journey: string; step: string; heard: string[]; focus: string; result?: Result }
const steps: Step[] = [];

/** What Orca wrote to its log since the last call: what it said, and all of it. */
let read = 0;
function sinceLast(): { heard: string[]; log: string } {
  const all = readFileSync(LOG, 'utf8');
  const log = all.slice(read);
  read = all.length;
  return { heard: [...log.matchAll(/SPEECH OUTPUT: '(.*?)'(?: \{.*)?$/gm)].map((match) => match[1]!), log };
}

/** Waits until Orca has been quiet for 600 ms. */
async function quiet(page: Page, limit = 6_000): Promise<void> {
  const end = Date.now() + limit;
  await page.waitForTimeout(300);
  let size = -1;
  while (Date.now() < end) {
    const now = readFileSync(LOG, 'utf8').length;
    if (now === size) return;
    size = now;
    await page.waitForTimeout(600);
  }
}

const focusOf = (page: Page) => page.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return 'page';
  return `${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[${el.getAttribute('role')}]` : ''} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 60)}"`;
});

/** One step of a journey: does `act`, waits for Orca and writes down what it said. */
async function listen(page: Page, journey: string, step: string, act: () => unknown, announced?: string): Promise<Step> {
  sinceLast();
  await act();
  // A live message may come late, so it gets the 12 s that the planning gave it.
  if (announced) await expect.poll(() => readFileSync(LOG, 'utf8').slice(read).includes(announced), { timeout: 12_000 }).toBe(true).catch(() => {});
  await quiet(page);
  const { heard, log } = sinceLast();
  const entry: Step = { journey, step, heard, focus: await focusOf(page) };
  if (announced) {
    entry.result = heard.some((words) => words.includes(announced)) ? 'spoken' : /Event to be handled as live region/.test(log) ? 'event delivered but not spoken' : 'no event';
  }
  steps.push(entry);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'journeys.json'), `${JSON.stringify(steps, null, 2)}\n`);
  return entry;
}

const press = (...keys: string[]) => execFileSync('xdotool', ['key', '--delay', '60', ...keys]);
const type = (words: string) => execFileSync('xdotool', ['type', '--delay', '40', words]);

/** The same key `count` times, each press a step of its own. */
async function pressEach(page: Page, journey: string, key: string, count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) await listen(page, journey, `${key} ${i}`, () => press(key));
}

interface Talk { open: (page: Page, baseUrl: string) => Promise<void>; say: (id: string, text: string) => void }

/** A conversation whose stream answers as the server does, so a test can let an answer arrive. */
function talk(rows: ReadonlyArray<Record<string, unknown>> = [ROW], pending: unknown[] = [], sendFails = false): Talk {
  let stream: { ws: WebSocketRoute; id: string } | undefined;
  const chunk = (ws: WebSocketRoute, requestId: string, value: unknown) => ws.send(JSON.stringify({ _tag: 'Chunk', requestId, values: [value] }));
  const exit = (ws: WebSocketRoute, requestId: string, value: unknown) => ws.send(JSON.stringify({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value } }));
  const messages = { messages: TALK, workLog: [], streaming: false, window: { cursor: null, hasOlder: false, transcript: '1:7927' } };
  return {
    say: (id, text) => chunk(stream!.ws, stream!.id, { kind: 'messages', snapshot: false, streaming: false, workLog: [], messages: [{ id, role: 'assistant', text, createdAt: AT, completedAt: AT }] }),
    open: async (page, baseUrl) => {
      await seedEmptySnapshot(page);
      await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
      await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
        ws.onMessage((raw) => {
          const parsed = JSON.parse(String(raw)) as unknown;
          for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>) {
            const id = String(frame.id);
            if (frame._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
            if (frame._tag !== 'Request') continue;
            if (frame.tag === WS_METHODS.getSnapshot) exit(ws, id, { sequence: 1, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [], timestamp: AT });
            if (frame.tag === WS_METHODS.replayEvents) exit(ws, id, []);
            if (frame.tag === WS_METHODS.subscribeConversationMessages) {
              stream = { ws, id };
              chunk(ws, id, { kind: 'messages', snapshot: true, ...messages });
            }
          }
        });
      });
      await page.routeWebSocket(/\/ws\/terminal/, (ws) => {
        ws.send(`\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'npm test\r\nAll tests passed.\r\n$ ' })}`);
      });
      await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [THREAD_PROJECT] }));
      await page.route('**/api/conversations', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: rows }) : route.fallback()));
      await page.route('**/api/conversations/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/pending-input')) return route.fulfill({ json: pending });
        if (url.pathname.endsWith('/messages')) return route.fulfill({ json: messages });
        if (url.pathname.endsWith('/message')) return sendFails ? route.fulfill({ status: 500, json: { error: 'The session refused the message.' } }) : route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith('/diffs')) return route.fulfill({ json: { summaries: [] } });
        const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
        const row = url.pathname.split('/').length === 4 ? rows.find((candidate) => String(candidate.id) === id || candidate.name === id) : undefined;
        return row ? route.fulfill({ json: row }) : route.fulfill({ status: 404, json: { error: 'not found' } });
      });
      await page.goto(`${baseUrl}/conv/${String(rows[0]!.id)}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('The kettle is in the kitchen.').first()).toBeVisible({ timeout: 30_000 });
    },
  };
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);
// Without the basic store Chromium asks the desktop for its keyring, and that window takes the keys.
test.use({ headless: false, launchOptions: { args: ['--force-renderer-accessibility', '--password-store=basic'] } });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  if (!LOG) throw new Error('Run this spec with: bash scripts/a11y-orca.sh');
  dashboard = await startLookDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

/** Opens a page, gives it the keyboard with a click at `point`, and runs `journey`. */
async function onPage(browser: Browser, id: string, open: (page: Page, baseUrl: string) => Promise<void>, journey: (page: Page) => Promise<void>, point: [number, number] = [720, 880]): Promise<void> {
  await withLookPage(browser, dashboard.baseUrl, { id, viewport: VIEWPORT, open: (page, baseUrl) => open(page, baseUrl) }, 'light', async (page) => {
    await listen(page, id, 'page opens', () => page.mouse.click(...point));
    // Orca may read the whole page aloud after it has loaded, and takes the letters meanwhile. Control stops that.
    press('Control_L');
    await quiet(page);
    await journey(page);
  });
}
const seeded = (id: string) => (page: Page, baseUrl: string) => THEME_PAGES.find((entry) => entry.id === id)!.open(page, baseUrl, 'light');

test('control: Orca speaks a live message of a plain page', async ({ browser }) => {
  await onPage(browser, 'control', async (page) => { await page.setContent('<h1>Control</h1><button>First</button><p role="status"></p><p aria-live="polite"></p><p role="alert"></p>'); }, async (page) => {
    await listen(page, 'control', 'Tab', () => press('Tab'));
    await listen(page, 'control', 'status message', () => page.evaluate(() => { document.querySelector('[role=status]')!.textContent = 'Three files saved'; }), 'Three files saved');
    await listen(page, 'control', 'message in aria-live="polite"', () => page.evaluate(() => { document.querySelector('[aria-live]')!.textContent = 'Two files left'; }), 'Two files left');
    await listen(page, 'control', 'alert message', () => page.evaluate(() => { document.querySelector('[role=alert]')!.textContent = 'The disk is full'; }), 'The disk is full');
  });
  expect(steps.some((step) => step.heard.length > 0)).toBe(true);
});

test('Project home by heading and by Tab', async ({ browser }) => {
  await onPage(browser, 'project-home', seeded('project-home'), async (page) => {
    await listen(page, 'project-home', 'top of the page', () => press('ctrl+Home'));
    await pressEach(page, 'project-home', 'h', 8);
    await listen(page, 'project-home', 'top of the page again', () => press('ctrl+Home'));
    await pressEach(page, 'project-home', 'Tab', 14);
  });
});

test('a conversation: send a message and hear the answer', async ({ browser }) => {
  const chat = talk();
  await onPage(browser, 'conversation', chat.open, async (page) => {
    await pressEach(page, 'conversation', 'h', 3);
    const box = page.getByTestId('composer-input').or(page.locator('[contenteditable="true"]')).first();
    await listen(page, 'conversation', 'top of the page', () => press('ctrl+Home'));
    await listen(page, 'conversation', 'e: next field', () => press('e'));
    // Arriving with Tab turns on Orca's focus mode, in which the letters reach the page.
    await box.focus();
    await listen(page, 'conversation', 'Shift+Tab, away from the message box', () => press('shift+Tab'));
    await listen(page, 'conversation', 'Tab, into the message box', () => press('Tab'));
    await listen(page, 'conversation', 'type a message', () => type('And the tea'));
    const sent = await listen(page, 'conversation', 'Enter sends it', () => press('Return'), 'Message sent.');
    const answer = await listen(page, 'conversation', 'the answer arrives', async () => {
      chat.say('a2', 'The tea is beside the kettle.');
      await expect(page.getByText('The tea is beside the kettle.').first()).toBeVisible();
    }, 'The tea is beside the kettle.');
    expect([sent.result, answer.result]).toEqual(['spoken', 'spoken']);
  });
});

test('a question and a permission prompt', async ({ browser }) => {
  const question = { name: ROW.name, title: ROW.title, issueId: null, harness: 'claude-code', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: AT, questions: [{ question: 'Which color has the door?', options: [{ label: 'Blue' }, { label: 'Green' }] }] } };
  const permission = { name: ROW.name, title: ROW.title, pendingPermission: {
    signature: 'Bash command::x::1:Yes|2:No', answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash', header: 'Bash command', clipped: false, inputPreview: null,
    detailLines: ['rm old-list.txt'], reason: 'The command removes a file.', options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }], since: AT,
  } };
  for (const [id, pending, shown, words] of [['question', question, 'Which color has the door?', 'Which color has the door?'], ['permission', permission, 'Permission needed', 'rm old-list.txt']] as const) {
    const waiting: unknown[] = [];
    await onPage(browser, id, talk([ROW], waiting).open, async (page) => {
      const arrives = await listen(page, id, 'it arrives', async () => {
        waiting.push(pending);
        await page.getByText(shown).first().waitFor({ timeout: 30_000 });
      }, words);
      expect(arrives.result).toBe('spoken');
      await pressEach(page, id, 'Tab', 6);
    });
  }
});

test('a list of hundreds of conversations', async ({ browser }) => {
  const rows = [ROW, ...manyRows(300)];
  await onPage(browser, 'long-list', talk(rows).open, async (page) => {
    // The left column beside a conversation shows its project only; this page lists every one.
    await page.evaluate(() => localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all'));
    await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
    const title = page.getByTestId('conversation-title').nth(3);
    await title.waitFor({ timeout: 30_000 });
    await listen(page, 'long-list', 'a row gets the focus', () => title.evaluate((el) => (el.closest<HTMLElement>('button, a, [tabindex]') ?? el as HTMLElement).focus()));
    await pressEach(page, 'long-list', 'Down', 6);
    await pressEach(page, 'long-list', 'Tab', 4);
  });
});

test('an error: a message that cannot be sent', async ({ browser }) => {
  await onPage(browser, 'error', talk([ROW], [], true).open, async (page) => {
    await page.locator('[contenteditable="true"]').first().focus();
    press('shift+Tab', 'Tab');
    await quiet(page);
    type('And the tea');
    await quiet(page);
    await listen(page, 'error', 'Enter, and the server refuses', () => press('Return'), 'refused');
  });
});

test('Settings', async ({ browser }) => {
  await onPage(browser, 'settings', seeded('settings'), async (page) => {
    await listen(page, 'settings', 'top of the page', () => press('ctrl+Home'));
    await pressEach(page, 'settings', 'h', 5);
    await pressEach(page, 'settings', 'c', 3);
    await pressEach(page, 'settings', 'x', 3);
    await pressEach(page, 'settings', 'e', 3);
  });
});

test('the terminal', async ({ browser }) => {
  await onPage(browser, 'terminal', talk().open, async (page) => {
    await listen(page, 'terminal', 'Terminal is chosen', () => page.getByRole('group', { name: 'Conversation view' }).or(page.getByRole('tablist', { name: 'Conversation view' })).or(page.getByRole('radiogroup', { name: 'Conversation view' })).getByText('Terminal').click());
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 30_000 });
    await listen(page, 'terminal', 'the terminal gets the focus', () => page.locator('.xterm-helper-textarea').first().focus());
    await listen(page, 'terminal', 'Up', () => press('Up'));
    await listen(page, 'terminal', 'Tab', () => press('Tab'));
    const back = await listen(page, 'terminal', 'Shift+Tab', () => press('shift+Tab'));
    expect(back.focus).toContain('Terminal input');
    // The text stands in the page below the header, so the arrow keys of Orca's reading mode get there.
    await listen(page, 'terminal', 'the view switch gets the focus', () => page.getByRole('group', { name: 'Conversation view' }).or(page.getByRole('tablist', { name: 'Conversation view' })).or(page.getByRole('radiogroup', { name: 'Conversation view' })).getByText('Terminal').focus());
    // On the switch Orca gives the arrow keys to the page. The button after it turns the reading mode on.
    await listen(page, 'terminal', 'Tab, to the button after the switch', () => press('Tab'));
    const heard: string[] = [];
    for (let i = 1; i <= 30 && !heard.some((words) => words.includes('All tests passed.')); i += 1) heard.push(...(await listen(page, 'terminal', `Down ${i}`, () => press('Down'))).heard);
    expect(heard.join('\n')).toContain('All tests passed.');
  });
});
