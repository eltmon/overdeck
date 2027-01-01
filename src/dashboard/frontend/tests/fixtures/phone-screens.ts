/**
 * The phone screens in a real browser: the real `/m` app and the real screens of the phone app's shell
 * (`apps/mobile/src/shell/__tests__/pan-7942-phone-screens.tsx`), built with the phone app's config, with
 * fixed answers in the place of a machine. No built `dist` and no dashboard is needed.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
// In apps/mobile, not here: under src/ it would pull the phone app into the import-cycle scan.
const FIXTURE = path.resolve(here, '../../../../../apps/mobile/src/shell/__tests__/pan-7942-phone-screens.tsx');

/** The first thing that shows a screen has its data. */
const READY: Record<string, string> = {
  '/m': 'Which color?',
  '/m?tab=home': 'Phone visual pass',
  '/m?tab=projects&project=alpha': 'Phone visual pass',
  '/m?tab=to-approve': 'Please rename the button',
  '/m?tab=conversations': 'Phone visual pass',
  '/m/pipeline': 'PAN-90001',
  '/m/pipeline?issue=PAN-90001': 'No agent',
  '/m?conversation=conv-2': 'The last answer',
};
let server: PreviewServer;
let base: string;
let outDir: string;

/** One build for all tests of a file: a dev server would send some 650 modules for each of the screens. */
export async function servePhoneScreens(): Promise<void> {
  outDir = mkdtempSync(path.join(tmpdir(), 'phone-screens-'));
  const configFile = path.resolve(here, '../../../../../apps/mobile/vite.config.ts');
  await build({
    configFile,
    logLevel: 'error',
    build: {
      outDir, emptyOutDir: true, minify: false, sourcemap: false, cssCodeSplit: false, chunkSizeWarningLimit: 100_000,
      rolldownOptions: { input: FIXTURE, output: { entryFileNames: 'phone.js', assetFileNames: 'assets/[name][extname]' } },
    },
  });
  const css = readdirSync(path.join(outDir, 'assets')).filter((file) => file.endsWith('.css'));
  server = await preview({
    configFile,
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'phone-screens-page',
      configurePreviewServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (!/^\/(m|shell)([/?]|$)/.test(req.url ?? '')) return next();
          res.setHeader('content-type', 'text/html');
          res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Overdeck</title><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
            ${css.map((file) => `<link rel="stylesheet" href="/assets/${file}">`).join('')}</head>
            <body><div id="root"></div><script type="module" src="/phone.js"></script></body></html>`);
        });
      },
    }],
  });
  base = server.resolvedUrls!.local[0]!.replace(/\/$/, '');
}

export async function stopPhoneScreens(): Promise<void> {
  await server?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
}

const at = '2026-12-29T12:00:00.000Z';
export const conversation = (id: number, title: string) => ({
  id, name: `conv-${id}`, title, status: 'active', issueId: null, createdAt: at, lastAttachedAt: null, lastActivityAt: at,
  sessionAlive: true, tmuxSession: `conv-${id}`, cwd: '/home/dev/alpha', endedAt: null, projectKey: 'alpha',
});
const LONG_TITLE = 'A conversation with a title that is much longer than one line of a phone';
const API: Record<string, unknown> = {
  // Without it the page takes the machine for unreachable.
  '/api/health': { status: 'ok' },
  '/api/conversations/conv-2': { ...conversation(2, LONG_TITLE), harness: 'claude-code', model: 'claude-opus-5-6' },
  '/api/conversations/conv-2/messages': {
    messages: Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: i === 11 ? 'The last answer' : `Message ${i} with some words in it`, createdAt: at, completedAt: at,
    })),
    workLog: [], streaming: false,
  },
  '/api/conversations': [conversation(1, 'Phone visual pass'), conversation(2, LONG_TITLE)],
  '/api/conversations/pending-input': [{
    ...conversation(3, 'Pick a color'), harness: 'claude-code', pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: at, questions: [{ question: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }] }] },
  }],
  '/api/registered-projects': [{ key: 'alpha', name: 'alpha', path: '/home/dev/alpha' }],
  '/api/agent-requests': { requests: [] },
  '/api/questions': {
    endedIds: [],
    questions: [{
      id: 'q-0000000a', askerKind: 'conversation', askerId: 'conv-1', askerLabel: 'Flywheel', askerEnded: false, issueId: null, title: 'Close the old issue?',
      context: 'All its items shipped.', choices: [{ label: 'Close', effect: 'It leaves the list.' }, { label: 'Keep', effect: 'Nothing changes.' }], recommended: 0,
      careful: false, link: null, allowFreeAnswer: true, askedAt: at, status: 'open', answer: null, lastError: null,
    }],
  },
  '/api/to-approve': {
    decided: [], othersCanWrite: true, noticeSeen: false,
    entries: [{
      id: 'e1', kind: 'message', service: 'slack', status: 'waiting', revision: 1, writerId: 'u1', writerName: 'Robin', placeLabel: '#design', text: 'Please rename the button',
      quoted: null, thread: null, files: 0, repeats: 1, arrivedAt: at, answerFirst: false, answers: null, lastError: null,
      target: {
        issueId: null, conversation: null, projectKey: 'alpha', projects: [], issueTitle: null, issueUrl: null,
        conversationTitle: null, projectName: 'alpha', ended: false, model: null, plan: null,
      },
    }],
  },
};
const SNAPSHOT = {
  sequence: 1, timestamp: at, specialists: [], backendPanes: [], agents: [],
  issues: [{
    id: 'PAN-90001', identifier: 'PAN-90001', title: 'A pipeline issue with a title that does not fit on one line', description: 'What to build.', status: 'In Progress', priority: 2,
    labels: ['phone'], url: 'https://example.com/90001', createdAt: at, updatedAt: at, source: 'github', project: { id: 'alpha', name: 'alpha', color: '' },
  }],
  derivedIssueStates: [{ issueId: 'PAN-90001', state: 'in-review', attention: 'needs-you' }],
};

/** `api` adds answers to the fixed ones or takes their place. */
export async function newPhone(browser: { newContext(options: object): Promise<BrowserContext> }, options: object = {}, api: Record<string, unknown> = {}): Promise<{ context: BrowserContext; page: Page; cdp: CDPSession }> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block', ...options,
  });
  const page = await context.newPage();
  await page.addInitScript((data) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data, timestamp: new Date().toISOString() }));
    localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify(['alpha']));
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    // Headless Chromium blocks notifications, which would replace the button by a sentence.
    Object.defineProperty(Notification, 'permission', { get: () => 'default' });
  }, SNAPSHOT);
  await page.route('**/api/**', (route) => {
    const body = { ...API, ...api }[new URL(route.request().url()).pathname];
    return body === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: body });
  });
  await page.routeWebSocket(/\/ws\//, (ws) => ws.close());
  return { context, page, cdp: await context.newCDPSession(page) };
}

export async function open(page: Page, url: string): Promise<void> {
  await page.goto(base + url, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.phone-surface').first()).toBeVisible({ timeout: 30_000 });
  if (READY[url]) await expect(page.getByText(READY[url]).first()).toBeVisible({ timeout: 15_000 });
  // A color on its way to another color would be measured as a third one.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
}
