// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-2908 · C-SIMPLE e2e — the junior-dev core loop (§5 success metric).
 *
 * Scripted usability run against the LIVE dashboard (localhost:3011), in
 * simple mode (the default UI). Proves the loop a first-week dev completes
 * with no walkthrough:
 *
 *   1. home answers "what is it doing · does it need me · is it done"
 *      with plain-words sections, and nothing internal leaks (zero banned
 *      words in chrome);
 *   2. handing off a task starts a seeded DISCUSSION (description + model +
 *      "don't file until I say so" prompt) — not a dead-end tracker form.
 *
 * Run with the dashboard up: `npx playwright test tests/usability-core-loop.spec.ts`.
 * Not part of the unit suite — it needs the live app.
 */
import { test, expect, type Page, type Locator } from '@playwright/test';
import { BANNED_WORDS } from '../src/lib/simple/strings';

const BASE = process.env.OVERDECK_DASHBOARD_URL ?? 'http://localhost:3011';

async function gotoSimple(page: Page, path: string) {
  await page.addInitScript(() => {
    try { localStorage.setItem('overdeck:ui-mode', 'simple'); } catch { /* ignore */ }
  });
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
}

/**
 * Banned-word hits in CHROME text under `scope`: headings, input placeholders,
 * and aria/title attributes. Card titles, question subjects, and transcript
 * content are user/agent/tracker DATA — the copy contract covers the UI's own
 * vocabulary (catalog-rendered chrome), not their content.
 */
async function bannedWordsIn(scope: Locator): Promise<string[]> {
  const chromeText = await scope.evaluate((root) => {
    const chunks: string[] = [];
    for (const el of Array.from(root.querySelectorAll('h1, h2, h3'))) {
      chunks.push(el.textContent ?? '');
    }
    for (const el of Array.from(root.querySelectorAll('[placeholder]'))) {
      chunks.push(el.getAttribute('placeholder') ?? '');
    }
    for (const el of Array.from(root.querySelectorAll('[aria-label], [title]'))) {
      chunks.push(el.getAttribute('aria-label') ?? '');
      chunks.push(el.getAttribute('title') ?? '');
    }
    return chunks.join('\n');
  });
  const hits: string[] = [];
  for (const re of BANNED_WORDS) {
    const match = chromeText.match(re);
    if (match) hits.push(match[0]);
  }
  return hits;
}

test('simple home renders the three questions in plain words, zero jargon', async ({ page }) => {
  await gotoSimple(page, '/');
  const home = page.locator('[data-component="simple-home-page"]');
  await expect(home).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(3000); // snapshot + bootstrap settle

  // The three questions: does it need me · what is it doing · is it done.
  // (Section h2s carry a count span, so match with hasText, not exact text.)
  await expect(home.locator('h2', { hasText: 'Needs you' })).toBeVisible();
  await expect(home.locator('h2', { hasText: 'Working now' })).toBeVisible();
  // "Ready to merge" as a section only renders when non-empty; the summary
  // metric line always answers "is it done".
  await expect(home.getByText(/ready to merge/).first()).toBeVisible();

  // The composer is the front door, in plain words (PAN-6032: the prompt
  // editor's content-editable carries its hint as aria-placeholder).
  await expect(home.getByTestId('home-composer-input')).toHaveAttribute('aria-placeholder', /Ask anything/);

  expect(await bannedWordsIn(home)).toEqual([]);
});

test('handing off a task starts a seeded discussion, not a tracker form', async ({ page }) => {
  let posted: { model?: string; harness?: string; message?: string; projectKey?: string } | null = null;
  await page.route('**/api/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posted = route.request().postDataJSON() as typeof posted;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'usability-e2e-run' }) });
  });

  await gotoSimple(page, '/');
  const home = page.locator('[data-component="simple-home-page"]');
  await expect(home).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2000);

  const description = 'make the weekly digest video resumable after a crash';
  const input = home.getByTestId('home-composer-input');
  await input.fill(description);
  await home.getByRole('button', { name: 'Not sure yet? Talk it through first' }).click();

  // We leave simple mode for the new conversation — the AI discusses first.
  await page.waitForURL('**/conv/usability-e2e-run**', { timeout: 15_000 });

  expect(posted, 'composer never POSTed /api/conversations').not.toBeNull();
  expect(posted!.message).toContain(description);
  expect(posted!.message).toContain('do not file anything yet');
  expect(posted!.message).toContain('Only when I explicitly say it is ready');
  expect(typeof posted!.model).toBe('string');
  expect((posted!.model ?? '').length).toBeGreaterThan(0);
});
