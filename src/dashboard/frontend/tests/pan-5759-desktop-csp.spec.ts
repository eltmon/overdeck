/**
 * PAN-5759 — the desktop window's script policy, proved in a browser.
 *
 * The desktop app adds a `Content-Security-Policy` header to the local
 * dashboard's HTML documents (`installDashboardCsp` in
 * `apps/desktop/src/window-security.ts`). Nothing in CI opens a desktop
 * window, so this spec applies the same builder (`dashboardScriptPolicy` from
 * `apps/desktop/src/csp-policy.ts`) to the isolated dashboard's main-frame
 * documents and fails on any violation:
 *
 *   - a document `securitypolicyviolation` event;
 *   - a CSP report: the spec's policy adds `report-uri`, which also covers
 *     `blob:` workers, whose violations never reach the document;
 *   - a page or worker console message about the policy (best-effort).
 *
 * Test 7 proves each detector fires, so an empty list means something.
 * Test 7 also checks that a blocked `blob:` script does not start the dashboard's
 * asset recovery (no poll of `/`) and that the page was not replaced (PAN-6182).
 *
 * If tests 1–6 find a violation, do not widen the policy: `'unsafe-eval'`,
 * `'unsafe-inline'` and `blob:` in `script-src` are all forbidden (PRD D-8).
 *
 * Runs against an isolated dashboard (its own temp `OVERDECK_HOME`), each
 * test in its own browser context. `npm run build` first: the fixture serves
 * the built frontend from `dist`.
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { dashboardScriptPolicy, servedFileEtag } from '../../../../apps/desktop/src/csp-policy';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(60_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const BUILT_INDEX_HTML = path.join(REPO_ROOT, 'dist', 'dashboard', 'public', 'index.html');
const REPORT_PATH = '/__pan-5759-csp-report';
/** An empty WebAssembly module: the magic number and version 1. */
const EMPTY_WASM = [0, 97, 115, 109, 1, 0, 0, 0];
/** How long a "no violation" check waits after its feature is visible. */
const SETTLE_MS = 1_500;

interface Violation {
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
}

declare global {
  interface Window {
    __pan5759Violations?: Violation[];
    __pan5759Blob?: number;
    __pan5759Document?: string;
    __panMounted?: boolean;
  }
}

interface ServedDocument {
  url: string;
  csp: string;
  etag: string | undefined;
}

interface Detectors {
  documents: ServedDocument[];
  reports: string[];
  consoleHits: string[];
  workerUrls: string[];
}

/**
 * A fresh context and page with the desktop policy applied to every top-level
 * HTML document, plus the three detectors.
 */
async function openWithPolicy(
  browser: Browser,
  buildPolicy: (html: string) => string = dashboardScriptPolicy,
  contextOptions: BrowserContextOptions = {},
): Promise<{ page: Page; record: Detectors; close: () => Promise<void> }> {
  const context = await browser.newContext(contextOptions);
  const record: Detectors = { documents: [], reports: [], consoleHits: [], workerUrls: [] };

  // The catch-all first: Playwright gives routes registered later priority.
  await context.route('**/*', async (route, request) => {
    if (request.resourceType() !== 'document' || request.frame().parentFrame() !== null) {
      await route.fallback();
      return;
    }
    const fetched = await fetchForRoute(route, (response) => response.text());
    if (!fetched) return;
    const { response, body } = fetched;
    const headers = response.headers();
    if (!(headers['content-type'] ?? '').includes('text/html') || headers['content-security-policy'] !== undefined) {
      await route.fulfill({ response, body });
      return;
    }
    const csp = `${buildPolicy(body)}; report-uri ${REPORT_PATH}`;
    record.documents.push({ url: request.url(), csp, etag: headers.etag });
    await route.fulfill({ response, body, headers: { ...headers, 'content-security-policy': csp } });
  });
  await context.route(`**${REPORT_PATH}`, async (route, request) => {
    record.reports.push(request.postData() ?? '');
    await route.fulfill({ status: 204, body: '' });
  });
  await context.addInitScript(() => {
    window.__pan5759Violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__pan5759Violations!.push({
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
      });
    });
  });

  const page = await context.newPage();
  const onConsole = (text: string) => {
    if (/Content Security Policy/i.test(text)) record.consoleHits.push(text);
  };
  page.on('console', (message) => onConsole(message.text()));
  page.on('worker', (worker) => {
    record.workerUrls.push(worker.url());
    worker.on('console', (message) => onConsole(message.text()));
  });
  return { page, record, close: () => closeContextQuietly(context) };
}

function violations(page: Page): Promise<Violation[]> {
  return page.evaluate(() => window.__pan5759Violations ?? []);
}

/** After the feature is visible: wait, then require all three detector lists to be empty. */
async function expectNoViolations(page: Page, record: Detectors): Promise<void> {
  await page.waitForTimeout(SETTLE_MS);
  expect({
    violations: await violations(page),
    reports: record.reports,
    consoleHits: record.consoleHits,
  }).toEqual({ violations: [], reports: [], consoleHits: [] });
}

/** The document was served under the desktop policy, with its three boot-script hashes. */
function expectPolicyApplied(record: Detectors): void {
  expect(record.documents.length).toBeGreaterThan(0);
  const { csp } = record.documents[0]!;
  expect(csp).toContain("'wasm-unsafe-eval'");
  expect(csp.match(/'sha256-/g) ?? []).toHaveLength(3);
}

async function expectMounted(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => window.__panMounted === true), { timeout: 30_000 }).toBe(true);
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test('/ boots under the policy, and the served ETag is the built file\'s', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser);
  try {
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await expectMounted(page);
    expectPolicyApplied(record);

    // PRD D-9: the desktop applies the policy only when the response's ETag
    // equals servedFileEtag of the file it hashed. A change in the server's
    // ETag format would silently drop the policy, so it fails here first.
    const built = statSync(BUILT_INDEX_HTML);
    expect(record.documents[0]!.etag?.replace(/^W\//, '')).toBe(servedFileEtag(built.size, built.mtime.getTime()));

    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

test('the terminal window URL boots under the policy', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser);
  try {
    await page.goto(`${dashboard.baseUrl}/?terminal=pan-5759&title=probe`, { waitUntil: 'domcontentloaded' });
    await expectMounted(page);
    expectPolicyApplied(record);
    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

test('/context loads Monaco and its editor worker under the policy', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser);
  try {
    await page.goto(`${dashboard.baseUrl}/context`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => record.workerUrls.some((url) => url.includes('editor.worker')), { timeout: 15_000 }).toBe(true);
    expectPolicyApplied(record);
    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

test('/autopreso loads Excalidraw and draws under the policy', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser, dashboardScriptPolicy, { viewport: { width: 1440, height: 900 } });
  try {
    // PRD D-7: Autopreso is an experimental tab; turn the flag on in the real settings response.
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      const fetched = await fetchForRoute(route, (response) => response.json());
      if (!fetched) return;
      const { response, body: json } = fetched;
      await route.fulfill({ response, json: { ...json, experimental: { ...json.experimental, experimentalFeatures: true } } });
    });
    await page.goto(`${dashboard.baseUrl}/autopreso`, { waitUntil: 'domcontentloaded' });
    const excalidraw = page.locator('.excalidraw').first();
    await expect(excalidraw).toBeVisible({ timeout: 30_000 });

    const box = await excalidraw.boundingBox();
    expect(box).not.toBeNull();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;
    await page.mouse.click(x, y);
    await page.keyboard.press('r');
    await page.mouse.move(x - 60, y - 40);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 40, { steps: 5 });
    await page.mouse.up();

    expectPolicyApplied(record);
    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

test('WebAssembly and blob: workers are allowed', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser);
  try {
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await expectMounted(page);

    // From a timer callback, not synchronously inside page.evaluate: code run
    // directly by a DevTools evaluation is exempt from the eval checks.
    const mainThread = await page.evaluate((bytes) => new Promise<string>((resolve) => {
      setTimeout(() => {
        WebAssembly.compile(new Uint8Array(bytes)).then(() => resolve('ok'), (error) => resolve(`failed: ${error}`));
      }, 0);
    }), EMPTY_WASM);
    expect(mainThread).toBe('ok');

    const inWorker = await page.evaluate((bytes) => new Promise<string>((resolve) => {
      const source = `WebAssembly.compile(new Uint8Array(${JSON.stringify(bytes)}))`
        + `.then(() => postMessage('ok'), (error) => postMessage('failed: ' + error));`;
      const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      worker.onmessage = (event) => resolve(String(event.data));
      worker.onerror = (event) => resolve(`error: ${event.message}`);
    }), EMPTY_WASM);
    expect(inWorker).toBe('ok');

    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } as const;
const SHIKI_ISSUE = 'MIN-5759';
const CODE_DESCRIPTION = 'Highlight this:\n\n```ts\nconst answer: number = 42;\nexport function double(value: number): number {\n  return value * 2;\n}\n```\n';

function shikiSnapshot(): DashboardSnapshot {
  const now = new Date().toISOString();
  return {
    sequence: 1,
    timestamp: now,
    specialists: [],
    backendPanes: [],
    agents: [],
    issues: [{
      id: SHIKI_ISSUE,
      identifier: SHIKI_ISSUE,
      title: 'Highlight a code block',
      description: CODE_DESCRIPTION,
      labels: [],
      priority: 2,
      source: 'linear',
      stateType: 'started',
      status: 'open',
      url: `https://linear.app/example/issue/${SHIKI_ISSUE}`,
      createdAt: now,
      updatedAt: now,
    }],
    derivedIssueStates: [],
  } as unknown as DashboardSnapshot;
}

test('Shiki highlights a fenced code block in an issue description', async ({ browser }) => {
  const { page, record, close } = await openWithPolicy(browser, dashboardScriptPolicy, PHONE);
  try {
    // Seeding follows pan-5219-mobile-issue-sheet.spec.ts: the snapshot cache
    // seeds the store and /ws/rpc is closed so no bootstrap overwrites it.
    const cacheEntry = { data: shikiSnapshot(), timestamp: new Date().toISOString() };
    await page.addInitScript((entry) => {
      localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
      sessionStorage.setItem('overdeck.logoSting.played', '1');
    }, cacheEntry);
    await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
    await page.route(`**/api/issues/${SHIKI_ISSUE}/costs`, (route) => route.fulfill({ status: 403, body: '' }));
    await page.route(`**/api/issues/${SHIKI_ISSUE}/check-runs`, (route) => route.fulfill({
      json: { issueId: SHIKI_ISSUE, pr: null, checkRuns: [], summary: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, pending: 0, cancelled: 0 } },
    }));

    const at = encodeURIComponent(new Date(Date.now() - 30_000).toISOString());
    await page.goto(`${dashboard.baseUrl}/m/pipeline?issue=${SHIKI_ISSUE}&event=stopped&at=${at}`, { waitUntil: 'domcontentloaded' });
    const description = page.getByTestId('mobile-issue-description');
    await expect(description).toContainText('Highlight this', { timeout: 30_000 });

    // Shiki renders tokens as spans with an inline color; ChatMarkdown's
    // plain-text fallback is a bare <pre><code> with none.
    await expect(description.locator('pre span[style*="color"]').first()).toBeVisible({ timeout: 15_000 });

    expectPolicyApplied(record);
    await expectNoViolations(page, record);
  } finally {
    await close();
  }
});

test.describe('negative controls: every detector fires', () => {
  test('eval, a blob-worker eval and a blob: script are blocked and recorded', async ({ browser }) => {
    const { page, record, close } = await openWithPolicy(browser);
    try {
      await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expectMounted(page);

      // A main-thread eval: a document violation. It runs from a timer
      // callback, because code run directly by a DevTools evaluation is exempt.
      const evalResult = await page.evaluate(() => new Promise<string>((resolve) => {
        setTimeout(() => {
          try {
            // eslint-disable-next-line no-eval
            eval('1');
            resolve('ran');
          } catch {
            resolve('blocked');
          }
        }, 0);
      }));
      expect(evalResult).toBe('blocked');
      await expect.poll(async () => (await violations(page)).some((v) => v.violatedDirective === 'script-src' && v.blockedURI === 'eval')).toBe(true);

      // An eval inside a blob: worker: no document event, but a report.
      await page.evaluate(() => {
        const source = "try { eval('1'); } catch (error) {} postMessage('done');";
        new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      });
      // The main-thread eval above also sent a report, so require one whose
      // document is the blob worker.
      const fromBlobWorker = () => record.reports.filter((report) => /"document-uri":"blob/.test(report)).length;
      await expect.poll(fromBlobWorker, { timeout: 15_000 }).toBeGreaterThan(0);

      // PRD D-8: the main document must not run a blob: script. PAN-6182: a blocked blob: script
      // must not start the dashboard's asset recovery either. recovery.tsx is the only code that
      // fetches `/`, so any such fetch is its poll before a reload; the sentinel proves the final
      // read happens on this same document.
      const recoveryPolls: string[] = [];
      page.on('request', (request) => {
        if (request.resourceType() === 'fetch' && new URL(request.url()).pathname === '/') recoveryPolls.push(request.url());
      });
      await page.evaluate(() => { window.__pan5759Document = 'pan-6182'; });
      const blockedBlobScript = await page.evaluate(() => new Promise<string>((resolve) => {
        const script = document.createElement('script');
        script.src = URL.createObjectURL(new Blob(['window.__pan5759Blob = 1;'], { type: 'text/javascript' }));
        script.onload = () => resolve('loaded');
        script.onerror = () => resolve('blocked');
        document.head.append(script);
      }));
      expect(blockedBlobScript).toBe('blocked');
      await expect.poll(async () => (await violations(page)).some((v) => v.violatedDirective === 'script-src-elem' && v.blockedURI.startsWith('blob'))).toBe(true);
      await page.waitForTimeout(SETTLE_MS);
      expect(recoveryPolls).toEqual([]);
      expect(await page.evaluate(() => ({ blob: window.__pan5759Blob, document: window.__pan5759Document })))
        .toEqual({ blob: undefined, document: 'pan-6182' });
    } finally {
      await close();
    }
  });

  test('a policy without the hashes blocks the inline boot scripts', async ({ browser }) => {
    const { page, close } = await openWithPolicy(browser, () => dashboardScriptPolicy(''));
    try {
      await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expect.poll(async () => (await violations(page)).filter((v) => v.violatedDirective === 'script-src-elem').length, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(3);
    } finally {
      await close();
    }
  });
});
