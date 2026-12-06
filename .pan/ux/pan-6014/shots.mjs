// PAN-6014 screenshot harness: serves this worktree's frontend with Vite, mocks the
// dashboard's data (the tests/e2e/issue-tree.spec.ts pattern), and captures what a
// Needs-you permission row opens. Fixture-driven: no live agent or pane is touched.
//
// usage (from src/dashboard/frontend, so Tailwind finds its config):
//   node ../../../.pan/ux/pan-6014/shots.mjs <before|after> [scenario...]
// Needs `bun install` and Chrome (Playwright's `chrome` channel).
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const frontendRoot = join(root, 'src/dashboard/frontend');
const outDir = dirname(fileURLToPath(import.meta.url));
mkdirSync(outDir, { recursive: true });
const prefix = process.argv[2] ?? 'before';
const only = new Set(process.argv.slice(3));

const fm = (p) => pathToFileURL(join(frontendRoot, 'node_modules', p)).href;
const { createServer } = await import(fm('vite/dist/node/index.js'));
const { default: react } = await import(fm('@vitejs/plugin-react/dist/index.js'));

const paneText = readFileSync(join(root, 'src/lib/agents/__fixtures__/claude-code-2.1.284/permission-subagent-clipped.txt'), 'utf8');
const NOW = new Date().toISOString();
const ISSUE = 'PAN-6010';
const AGENT = 'planning-pan-6010';
const CONV_COMPLEX = '20261204-perm-long';
const CONV_SIMPLE = '20261204-perm-short';

const issue = {
  id: ISSUE, identifier: ISSUE, title: 'Format currency consistently across cost views', status: 'In Progress', state: 'in_progress',
  priority: 2, labels: [], url: `https://github.com/eltmon/overdeck/issues/6010`, createdAt: NOW, updatedAt: NOW,
  project: { id: 'overdeck', name: 'Overdeck', color: 'var(--primary)' },
};
const agent = {
  id: AGENT, issueId: ISSUE, runtime: 'claude-code', harness: 'claude-code', model: 'claude-opus-5-5', status: 'healthy', paneState: 'waiting',
  startedAt: NOW, killCount: 0, workspace: '/home/op/Projects/overdeck/workspaces/feature-pan-6010', type: 'agent', role: 'plan',
  hasLivePane: true, hasLiveTmuxSession: true, hasPendingQuestion: true, pendingQuestionReason: 'tool_permission',
  pendingQuestionCount: 1, pendingInputCount: 0, pendingInputKinds: [], resolution: 'needs_input', resolutionCount: 0, contextPercent: 34,
};
const snapshot = {
  sequence: 1, timestamp: NOW, agents: [agent], specialists: [], agentRuntimeById: {},
  derivedIssueStates: [{ issueId: ISSUE, state: 'planning', attention: 'needs-you' }],
  backendPanes: [{ id: 'pane-plan-6010', issue: ISSUE, role: 'plan', harness: 'claude-code', model: 'claude-opus-5-5', state: 'waiting', terminalId: AGENT, workspace: 'feature-pan-6010' }],
  resources: null, issues: [issue], channelPermissionRequests: [], scanProgress: null, enrichStats: null,
  enrichProgressBySessionId: {}, embedProgressBySessionId: {},
};

// The real parser's output for the clipped "Dangerous rm" fixture (pendingPermissionFromPane, no registry entry).
const lines = paneText.split('\n');
const qIdx = lines.findIndex((l) => /Do you want to proceed/.test(l));
const detailLines = lines.slice(0, qIdx).map((l) => l.replace(/^\s*│\s?/, '').trimEnd()).filter((l) => l.trim() && !/^Dangerous/.test(l.trim()) && !/^or use a literal path\)$/.test(l.trim()));
const complexPermission = {
  signature: '(clipped)::sig', answerable: true, agentLabel: 'Unknown agent', agentKey: null, toolName: null, header: null, clipped: true,
  inputPreview: null, detailLines,
  reason: 'Dangerous rm operation on possibly-empty variable path: $O/*.txt in `rm -f $O/*.txt` (rewrite it as "${O:?}"/*.txt or use a literal path)',
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }], since: NOW,
};
const simplePermission = {
  signature: 'Bash command::ls -la src/lib::1:Yes|2:Yes, and don\'t ask again|3:No', answerable: true, agentLabel: 'Main agent', agentKey: 'main',
  toolName: 'Bash', header: 'Bash command', clipped: false, inputPreview: 'ls -la src/lib', detailLines: ['ls -la src/lib', 'List the lib directory'],
  reason: null,
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'allow-always', label: "Yes, and don't ask again for ls commands in /home/op/Projects/overdeck" }, { choice: 'deny', label: 'No' }],
  since: NOW,
};
const conv = (name, title) => ({
  id: name === CONV_COMPLEX ? 9001 : 9002, name, tmuxSession: name, status: 'active', cwd: '/home/op/Projects/overdeck', issueId: null,
  createdAt: NOW, endedAt: null, lastAttachedAt: NOW, lastActivityAt: NOW, sessionAlive: true, isWorking: false, title, titleSource: 'manual',
  harness: 'claude-code', model: 'claude-sonnet-5-5', projectKey: 'overdeck',
});
const conversations = [conv(CONV_COMPLEX, 'Retake the screenshots'), conv(CONV_SIMPLE, 'Tidy the lib folder')];
const pendingRows = [
  { name: CONV_COMPLEX, title: 'Retake the screenshots', issueId: null, harness: 'claude-code', pendingPermission: complexPermission },
  { name: CONV_SIMPLE, title: 'Tidy the lib folder', issueId: null, harness: 'claude-code', pendingPermission: simplePermission },
];
const messages = (name) => ({
  messages: [
    { id: 'u1', role: 'user', text: name === CONV_COMPLEX ? 'Retake the pipeline and god view screenshots, then assemble the finals.' : 'List what is in src/lib before we tidy it.', createdAt: NOW, sequence: 1 },
    { id: 'a1', role: 'assistant', text: name === CONV_COMPLEX ? 'Retaking the pipeline and god view shots one after the other, then assembling the finals.' : 'Listing src/lib first.', createdAt: NOW, completedAt: NOW, streaming: false, sequence: 2 },
  ],
  workLog: [], streaming: false, totalCost: 0.42, totalTokens: 120000, subagents: [],
});

const vite = await createServer({
  root: frontendRoot, configFile: false, logLevel: 'error', cacheDir: join(root, '.cache/vite-e2e/pan-6014'),
  resolve: { alias: [{ find: /^@overdeck\/contracts$/, replacement: join(root, 'packages/contracts/src/index.ts') }, { find: 'pdfjs-dist-assets', replacement: dirname(realpathSync(join(frontendRoot, 'node_modules/pdfjs-dist/package.json'))) }] },
  server: { port: 0, host: '127.0.0.1' },
  plugins: [react(), {
    name: 'pan-6014-mock-ws', enforce: 'pre',
    transform(_code, id) {
      if (!id.includes('/src/lib/wsTransport.ts')) return null;
      return { code: `
        import { Effect, Stream } from 'effect';
        function cachedSnapshot() { const raw = localStorage.getItem('pan-snapshot-cache-v1'); return raw ? JSON.parse(raw).data : null; }
        const client = new Proxy({}, { get(_t, prop) { const m = String(prop);
          if (m === 'pan.getSnapshot') return () => Effect.succeed(cachedSnapshot());
          if (m === 'pan.replayEvents') return () => Effect.succeed([]);
          if (m.startsWith('pan.subscribe')) return () => Stream.empty;
          return () => Effect.succeed(null); } });
        export class WsTransport { async request(e) { return Effect.runPromise(e(client)); }
          async requestStream(c, l) { await Effect.runPromise(Stream.runForEach(c(client), (v) => Effect.sync(() => l(v)))); }
          subscribe() { return () => undefined; } dispose() {} }
        let transport = new WsTransport();
        export function getTransport() { return transport; }
        export function resetTransport() { transport = new WsTransport(); }
        export function rpcUrlWithPath(path) { return 'ws://127.0.0.1' + path; }
        export class DashboardSessionUnauthorizedError extends Error {}
        export class DashboardPairingError extends Error {}
        export function ensureDashboardSession() { return Promise.resolve(); }
        export async function dashboardMutationJsonHeaders() { return { 'Content-Type': 'application/json' }; }
        export const RECONNECT_BASE_DELAY_MS = 500; export const RECONNECT_MAX_DELAY_MS = 10000;
        export function reconnectBackoffDelayMs() { return 500; }
        export const makePanRpcClient = null;
      `, map: null };
    },
  }],
});
await vite.listen();
const addr = vite.httpServer.address();
const baseUrl = `http://127.0.0.1:${addr.port}`;
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome' });
} catch (error) {
  await vite.close();
  throw error;
}

async function newPage({ mode, theme, dark }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ snapshot, mode, theme, dark, pendingRows, conversations, paneText, messagesByName }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: snapshot, timestamp: new Date().toISOString() }));
    localStorage.setItem('overdeck:ui-mode', mode);
    localStorage.setItem('overdeck:last-tab', 'command-deck');
    localStorage.setItem('overdeck.ui.designLanguage', theme);
    localStorage.setItem('overdeck.ui.theme', dark ? 'dark' : 'light');
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
      const u = new URL(url, window.location.origin);
      const path = u.pathname;
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (path === '/api/version') return json({ version: 'test', supervisorUrl: null });
      if (path === '/api/dashboard/session') return json({ ok: true });
      if (path === '/api/settings') return json({ tts: { enabled: false }, ui: { theme } });
      if (path === '/api/tracker-status') return json({ primary: 'github', configured: [] });
      if (path === '/api/registered-projects') return json([{ key: 'overdeck', name: 'Overdeck', path: '/home/op/Projects/overdeck' }]);
      if (path === '/api/session-trees') return json({ trees: [] });
      if (path === '/api/conversations/pending-input') return json(pendingRows);
      if (path === '/api/conversations') return json(conversations);
      const convMatch = /^\/api\/conversations\/([^/]+)(\/.*)?$/.exec(path);
      if (convMatch) {
        const name = decodeURIComponent(convMatch[1]);
        const rest = convMatch[2] ?? '';
        const c = conversations.find((x) => x.name === name);
        if (rest === '/permission') return json({ ok: true });
        if (rest === '' && c) return json({ ...c, ...messagesByName[name] });
        if (rest.startsWith('/messages') || rest.startsWith('/read') || rest.startsWith('/timeline')) return json(messagesByName[name] ?? { messages: [] });
        return json({ error: 'not mocked' }, 404);
      }
      if (/^\/api\/agents\/[^/]+\/output/.test(path)) return json({ output: paneText });
      if (/^\/api\/agents\/[^/]+\/conversation/.test(path)) return json({ messages: [], workLog: [], streaming: false, subagents: [] });
      if (path === '/api/git-activity' || path === '/api/activity' || path === '/api/decisions' || path === '/api/confirmations' || path === '/api/issues/resource-allocated') return json([]);
      if (path === '/api/agent-requests') return json([]);
      if (path === '/api/costs/by-issue') return json({ issues: [] });
      if (path.startsWith('/api/')) return json({ error: 'not mocked' }, 404);
      return json({});
    };
  }, { snapshot, mode, theme, dark, pendingRows, conversations, paneText, messagesByName: { [CONV_COMPLEX]: messages(CONV_COMPLEX), [CONV_SIMPLE]: messages(CONV_SIMPLE) } });
  const page = await context.newPage();
  // A fake /ws/terminal: answers the attach with the prompt as Claude Code draws it.
  await page.routeWebSocket(/\/ws\/terminal/, (ws) => {
    ws.onMessage((msg) => {
      if (typeof msg === 'string' && msg.includes('"attach"')) {
        const { cols, rows } = JSON.parse(msg);
        // The server's first frame: a snapshot control frame (NUL + JSON), as ws-terminal.ts sends it.
        ws.send('\u0000' + JSON.stringify({ type: 'snapshot', cols, rows, data: paneText.replace(/\n/g, '\r\n') }));
      }
    });
  });
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); if (process.env.DEBUG_ERR) console.log('PAGEERR', e.stack?.split('\n').slice(0, 6).join('\n')); });
  page.on('console', (m) => { if (process.env.DEBUG_ERR && m.type() === 'error') console.log('CONSOLEERR', m.text().slice(0, 600)); });
  return { context, page, errors };
}

// Dismiss any auto-opened permission modal so the menu underneath can be clicked.
async function dismissModals(page) {
  for (let i = 0; i < 3; i++) {
    const dismiss = page.getByRole('button', { name: 'Dismiss', exact: true });
    if (await dismiss.count() === 0) return;
    await dismiss.first().click().catch(() => {});
    await page.waitForTimeout(400);
  }
}

async function openNeedsYouRow(page, rowText) {
  await dismissModals(page);
  try {
    await page.locator('[data-testid="flywheel-needs-you-indicator"]').click({ timeout: 8000 });
    const row = page.locator('[data-testid="needs-you-row"]').filter({ hasText: rowText }).first();
    await row.waitFor({ timeout: 8000 });
    await row.click();
  } catch (e) {
    await page.screenshot({ path: join(outDir, `debug-${Date.now()}.png`) });
    throw e;
  }
}

const themes = [
  { theme: 'broadsheet', dark: true, tag: 'broadsheet-dark' },
  { theme: 'ledger', dark: false, tag: 'ledger-light' },
];

const scenarios = {
  // Agent row, Simple UI mode (fresh-profile default): the "simple view".
  'agent-simple': async (t) => {
    const { page, context, errors } = await newPage({ mode: 'simple', ...t });
    await page.goto(`${baseUrl}/`);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(outDir, `${prefix}-autopop-${t.tag}.png`) });
    await dismissModals(page);
    await page.screenshot({ path: join(outDir, `${prefix}-agent-simple-home-${t.tag}.png`) });
    const card = page.locator('div.rounded-2xl', { hasText: 'Question · PAN-6010' }).first();
    const open = card.getByRole('button').first();
    // Simple home lists the agent's issue as a Needs-you card; click its first action.
    await open.click();
    await page.waitForTimeout(3000);
    await page.screenshot({ path: join(outDir, `${prefix}-agent-simple-${t.tag}.png`) });
    console.log('agent-simple', t.tag, page.url(), errors.slice(0, 3));
    await context.close();
  },
  // Agent row from the top-bar Needs-you menu, Advanced mode.
  'agent-advanced': async (t) => {
    const { page, context, errors } = await newPage({ mode: 'advanced', ...t });
    await page.goto(`${baseUrl}/command-deck`);
    await page.waitForTimeout(2500);
    await openNeedsYouRow(page, ISSUE);
    await page.waitForTimeout(3500);
    await page.screenshot({ path: join(outDir, `${prefix}-agent-advanced-${t.tag}.png`) });
    console.log('agent-advanced', t.tag, page.url(), errors.slice(0, 3));
    await context.close();
  },
  // Agent row from the top-bar menu while in Simple mode.
  'agent-simple-menu': async (t) => {
    const { page, context, errors } = await newPage({ mode: 'simple', ...t });
    await page.goto(`${baseUrl}/`);
    await page.waitForTimeout(2500);
    await openNeedsYouRow(page, ISSUE);
    await page.waitForTimeout(3500);
    await page.screenshot({ path: join(outDir, `${prefix}-agent-simple-menu-${t.tag}.png`) });
    console.log('agent-simple-menu', t.tag, page.url(), errors.slice(0, 3));
    await context.close();
  },
  // Conversation row whose prompt is clipped + carries a safety reason.
  'conv-complex': async (t) => {
    const { page, context, errors } = await newPage({ mode: 'advanced', ...t });
    await page.goto(`${baseUrl}/command-deck`);
    await page.waitForTimeout(2500);
    await openNeedsYouRow(page, 'Retake the screenshots');
    await page.waitForTimeout(3500);
    await page.screenshot({ path: join(outDir, `${prefix}-conv-complex-${t.tag}.png`) });
    console.log('conv-complex', t.tag, page.url(), errors.slice(0, 3));
    await context.close();
  },
  // Conversation row whose prompt parses cleanly.
  'conv-simple': async (t) => {
    const { page, context, errors } = await newPage({ mode: 'advanced', ...t });
    await page.goto(`${baseUrl}/command-deck`);
    await page.waitForTimeout(2500);
    await openNeedsYouRow(page, 'Tidy the lib folder');
    await page.waitForTimeout(3500);
    await page.screenshot({ path: join(outDir, `${prefix}-conv-simple-${t.tag}.png`) });
    console.log('conv-simple', t.tag, page.url(), errors.slice(0, 3));
    await context.close();
  },
};

let failed = 0;
try {
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.size && !only.has(name)) continue;
    for (const t of (process.env.ONE_THEME ? themes.slice(0, 1) : themes)) {
      try { await run(t); } catch (e) { failed += 1; console.log('FAILED', name, t.tag, e.message.split('\n')[0]); }
    }
  }
} finally {
  await browser.close();
  await vite.close();
}
if (failed > 0) process.exitCode = 1;
