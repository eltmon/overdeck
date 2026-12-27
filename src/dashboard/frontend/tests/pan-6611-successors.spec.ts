/** Real relationship PATCH routes and persistence in an isolated built Node dashboard. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { openDatabase, type SqliteDatabase } from '../../../lib/database/driver.js';
import { OVERDECK_DB_FILENAME } from '../../../lib/overdeck/paths.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { nextResponse } from './fixtures/next-response.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(240_000);
const isListRead = (request: Request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/conversations';
const sourceTitle = 'Design review for the conversation workspace';
const childTitle = 'Continue the implementation';
const row = (page: Page, name: string) => page.locator(`[data-conversation-name="${name}"]`);

function seed(db: SqliteDatabase, home: string) {
  const now = Date.now();
  const values = [
    ['source', sourceTitle, null, null, null],
    ['child', childTitle, 'source', null, null],
    ['grandchild', 'Long nested successor label with implementation details', 'child', null, null],
    ['failed', 'Earlier attempt', 'source', null, 'failed'],
    ['lane', 'Architecture verification', 'source', 'verify', null],
    ['archived', 'Archived successor', 'source', null, null],
  ];
  for (const [name, title, parent, lane, forkStatus] of values) {
    const transcript = join(home, `${name}.jsonl`);
    writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: `${name}-message`, message: { role: 'user', content: 'Preserve this transcript.' } }) + '\n');
    db.prepare(`INSERT INTO conversations
      (id, name, title, cwd, created_at, ended_at, status, harness, model, parent_conversation_id,
       lane_key, lane_role, gauntlet_run, fork_status, session_file, archived_at, started_by)
      VALUES (?, ?, ?, ?, ?, ?, 'ended', 'codex', 'gpt-6-astra', ?, ?, ?, ?, ?, ?, ?, 'agent')`)
      .run(name, name, title, home, now + values.findIndex(v => v[0] === name), now, parent,
        lane, lane ? 'verifier' : null, lane ? 'fixture' : null, forkStatus, transcript, name === 'archived' ? now : null);
    db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)')
      .run(name, 'codex', `${name}-session`, now);
  }
}

async function patch(page: Page, name: string, body: unknown) {
  return page.evaluate(async ({ name, body }) => {
    const session = await fetch('/api/dashboard/session', { method: 'POST', credentials: 'include' });
    const { csrfToken } = await session.json();
    const response = await fetch(`/api/conversations/${name}`, { method: 'PATCH', credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'x-overdeck-csrf-token': csrfToken }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, { name, body });
}

async function about(page: Page) {
  await page.getByRole('button', { name: 'More conversation actions', exact: true }).click();
  const action = page.getByRole('menuitemcheckbox', { name: 'About this conversation' });
  if (await action.getAttribute('aria-checked') === 'false') await action.click();
  else await page.keyboard.press('Escape');
}

/** Opens a row's menu only after its actions finish expanding: a click mid-expansion can scroll the list and dismiss the menu. */
async function openRowMenu(page: Page, name: string, title: string, via: 'context' | 'kebab') {
  await row(page, name).hover();
  await expect(row(page, name).getByTestId('conversation-actions')).toHaveCSS('opacity', '1');
  if (via === 'context') await row(page, name).click({ button: 'right' });
  else await row(page, name).getByRole('button', { name: `More actions for ${title}`, exact: true }).click();
  const menu = page.getByRole('menu', { name: `Actions for ${title}`, exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

test('successor actions preserve content, history, permissions, focus and persisted hierarchy', async ({ browser }, testInfo) => {
  const home = testInfo.outputPath('home');
  const fakeHome = testInfo.outputPath('fake-home');
  mkdirSync(home, { recursive: true }); mkdirSync(fakeHome, { recursive: true });
  let dashboard: IsolatedDashboard | undefined;
  let db: SqliteDatabase | undefined;
  const context = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
  let page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
  // PAN-6825: these fixtures are seeded started_by 'agent'; the left column's new Started-by
  // filter defaults to Mine, which would hide them all.
  await page.addInitScript(() => localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all'));
  try {
    dashboard = await startIsolatedDashboard({ home, env: { HOME: fakeHome } });
    db = openDatabase(join(home, OVERDECK_DB_FILENAME));
    seed(db, home);
    const stored = (name: string) => db!.prepare('SELECT * FROM conversations WHERE name = ?').get<Record<string, unknown>>(name)!;
    const before = stored('child');
    const filesBefore = db.prepare('SELECT * FROM conversation_files').all();
    const transcriptBefore = readFileSync(join(home, 'child.jsonl'), 'utf8');
    // Only read responses supply live visuals; every PATCH goes to the real server.
    const installReadRoutes = async () => {
      await context.route('**/api/conversations', async route => {
        const fetched = await fetchForRoute(route, (response) => response.json());
        if (!fetched) return;
        const { response, body: rows } = fetched;
        // child keeps releasedTo null: the stale-menu step releases it behind an open menu, and
        // grandchild's fork status makes the list poll every 2 s (PAN-6759).
        await route.fulfill({ response, json: rows.map((c: Record<string, unknown>) => c.name === 'child'
          ? { ...c, sessionAlive: true, isWorking: true, endedAt: null, releasedTo: null }
          : c.name === 'grandchild' ? { ...c, forkStatus: 'summarizing' } : c) });
      });
      await context.route('**/api/conversations/*/about', route => route.fulfill({ status: 503, json: { error: 'Synthetic unavailable summary' } }));
    };
    await installReadRoutes();
    await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`);
    await expect(row(page, 'source')).toBeVisible({ timeout: 30_000 });
    const disclosure = page.getByRole('button', { name: new RegExp(`(?:Show|Hide).*successors.*${sourceTitle}`) });
    if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.press('Enter');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    await row(page, 'child').click();
    await expect(page.getByText('How can I help you?', { exact: true })).toBeVisible();
    await disclosure.press('Space');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, 'child')).toBeVisible();
    await expect(row(page, 'failed')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('collapsed-selected.png') });
    await disclosure.press('Enter');
    await expect(row(page, 'failed')).toBeVisible();
    const list = page.getByTestId('left-column');
    await expect(list.getByText('Latest', { exact: true })).toHaveCount(1);
    // PAN-7110: the live child continues the thread; the failed attempt is a side branch.
    await expect(list.locator(`a[title="Continued from ${sourceTitle}"]`)).toHaveCount(1);
    await expect(row(page, 'failed')).toContainText('Side branch');
    const column = page.getByTestId('left-column-lists');
    for (const width of [240, 264, 320]) for (const dark of [false, true]) {
      await column.evaluate((el, width) => { el.style.width = `${width}px`; el.style.minWidth = `${width}px`; }, width);
      await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
      await page.evaluate(() => document.fonts.ready);
      const rowsViewport = list.locator('[data-component="conversation-list-rows"]');
      expect(await rowsViewport.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(row(page, 'child').getByTestId('conversation-provider-tag')).toBeVisible();
      for (const name of ['child', 'lane']) {
        await row(page, name).hover();
        // Clicking mid-expansion can scroll the list horizontally and dismiss the menu.
        await expect(row(page, name).getByTestId('conversation-actions')).toHaveCSS('opacity', '1');
        await row(page, name).getByRole('button', { name: /^More actions for/ }).click();
        await expect(page.getByRole('menu', { name: /^Actions for/ })).toBeVisible();
        await page.keyboard.press('Escape');
      }
      await page.mouse.move(600, 300);
      await disclosure.focus();
      await page.screenshot({ path: testInfo.outputPath(`after-${width}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' });
    }
    // An already-open menu can become stale: the server's write guard still wins.
    const staleMenu = await openRowMenu(page, 'child', childTitle, 'context');
    db.prepare("UPDATE conversations SET released_to = 'elsewhere' WHERE name = 'child'").run();
    // PAN-6759: force one list poll after the release so the stale menu meets a refresh every run.
    const poll = await page.waitForRequest(r => r.method() === 'GET' && new URL(r.url()).pathname === '/api/conversations');
    await poll.response();
    await expect(staleMenu.getByRole('menuitem', { name: 'Move to main list', exact: true })).toBeVisible();
    const failedResponse = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/child'));
    await staleMenu.getByRole('menuitem', { name: 'Move to main list', exact: true }).click();
    expect((await failedResponse).status()).toBe(409);
    await expect(page.getByText(/this copy is read-only/)).toBeVisible();
    expect(stored('child').parent_conversation_id).toBe('source');
    // PAN-7110: the live child continues the thread; the failed attempt is a side branch.
    await expect(list.locator(`a[title="Continued from ${sourceTitle}"]`)).toHaveCount(1);
    await expect(row(page, 'failed')).toContainText('Side branch');
    db.prepare("UPDATE conversations SET released_to = NULL WHERE name = 'child'").run();
    const moveMenu = await openRowMenu(page, 'child', childTitle, 'kebab');
    const movedResponse = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/child'));
    await moveMenu.getByRole('menuitem', { name: 'Move to main list', exact: true }).click();
    const moved = await movedResponse;
    // The invalidation refetch can only start after the PATCH answer reaches the page; register
    // it right after, before any other await, so it cannot miss the refetch it is meant to catch.
    const refetched = nextResponse(page, isListRead);
    expect(await moved.json()).toEqual({ success: true, changedNames: ['child'], count: 1 });
    expect((await refetched).status()).toBe(200);
    await expect(row(page, 'child')).toBeFocused();
    expect(stored('child')).toEqual({ ...before, parent_conversation_id: null,
      original_parent_conversation_id: 'source', original_parent_label: sourceTitle });
    expect(db.prepare('SELECT * FROM conversation_files').all()).toEqual(filesBefore);
    expect(readFileSync(join(home, 'child.jsonl'), 'utf8')).toBe(transcriptBefore);
    await about(page);
    await expect(page.getByRole('link', { name: `Continued from ${sourceTitle}`, exact: true }).last()).toBeVisible();
    const reloaded = nextResponse(page, isListRead);
    await page.reload();
    expect((await reloaded).status()).toBe(200);
    await expect(row(page, 'child')).toBeVisible();
    expect((await patch(page, 'child', { operation: 'detach' })).body.count).toBe(0);
    // Direct bulk leaves the moved child's grandchild and the source's actual lane intact.
    const bulkMenu = await openRowMenu(page, 'source', sourceTitle, 'context');
    const bulkResponse = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/source'));
    await bulkMenu.getByRole('menuitem', { name: 'Detach all successors', exact: true }).click();
    const bulk = await bulkResponse;
    const bulkRefetched = nextResponse(page, isListRead);
    expect(await bulk.json()).toEqual({ success: true, changedNames: ['failed', 'archived'], count: 2 });
    expect((await bulkRefetched).status()).toBe(200);
    await expect(row(page, 'source')).toBeFocused();
    expect(stored('grandchild').parent_conversation_id).toBe('child');
    expect(stored('lane').parent_conversation_id).toBe('source');
    expect(stored('archived').archived_at).not.toBeNull();
    expect(stored('archived').parent_conversation_id).toBeNull();
    expect((await patch(page, 'source', { operation: 'detach-successors' })).body.count).toBe(0);
    const safeState = db.prepare('SELECT * FROM conversations').all();
    for (const body of [{ operation: 'unknown' }, { operation: ['detach'] }, { operation: 'detach', title: 'mixed' }, { operation: 'detach-successors', extra: true }]) {
      expect((await patch(page, 'source', body)).status).toBe(400);
    }
    expect((await patch(page, 'missing', { operation: 'detach' })).status).toBe(404);
    expect((await patch(page, 'lane', { operation: 'detach' })).status).toBe(409);
    const session = await context.request.post(`${dashboard.baseUrl}/api/dashboard/session`);
    const { csrfToken } = await session.json();
    const originDenied = await context.request.patch(`${dashboard.baseUrl}/api/conversations/source`, {
      headers: { Origin: 'https://untrusted.invalid', 'x-overdeck-csrf-token': csrfToken }, data: { operation: 'detach-successors' },
    });
    expect(originDenied.status()).toBe(403);
    const unauthorized = await fetch(`${dashboard.baseUrl}/api/conversations/source`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'detach-successors' }),
    });
    expect([401, 403]).toContain(unauthorized.status);
    expect(db.prepare('SELECT * FROM conversations').all()).toEqual(safeState);
    for (const restriction of ["origin = 'vault'", "origin = 'local', released_to = 'elsewhere'"]) {
      db.exec(`UPDATE conversations SET ${restriction} WHERE name = 'source'`);
      expect((await patch(page, 'source', { operation: 'detach-successors' })).status).toBe(409);
    }
    db.exec("UPDATE conversations SET origin = 'local', released_to = NULL WHERE name = 'source'");
    await page.setViewportSize({ width: 1600, height: 1000 });
    const { port } = dashboard;
    // Drain intercepted reads and stop polling before taking the server offline.
    await context.unrouteAll({ behavior: 'wait' });
    await page.close();
    await dashboard.stop({ keepHome: true });
    db.close(); db = undefined;
    dashboard = await startIsolatedDashboard({ home, port, env: { HOME: fakeHome } });
    db = openDatabase(join(home, OVERDECK_DB_FILENAME));
    page = await context.newPage();
    await installReadRoutes();
    await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`);
    await expect(row(page, 'child')).toBeVisible({ timeout: 30_000 });
    await row(page, 'child').click();
    await expect(page.getByText('How can I help you?', { exact: true })).toBeVisible();
    await about(page);
    await expect(page.getByRole('link', { name: `Continued from ${sourceTitle}`, exact: true })).toBeVisible();
    expect(stored('child')).toEqual({ ...before, parent_conversation_id: null,
      original_parent_conversation_id: 'source', original_parent_label: sourceTitle });
    expect(stored('failed').parent_conversation_id).toBeNull();
    expect(stored('grandchild').parent_conversation_id).toBe('child');
    expect(stored('lane').parent_conversation_id).toBe('source');
    expect(db.prepare('SELECT * FROM conversation_files').all()).toEqual(filesBefore);
    expect(readFileSync(join(home, 'child.jsonl'), 'utf8')).toBe(transcriptBefore);
  } finally {
    await page.screenshot({ path: testInfo.outputPath('final-state.png') }).catch(() => {});
    db?.close();
    try { await context.unrouteAll({ behavior: 'wait' }); await context.close(); }
    finally { await dashboard?.stop({ keepHome: true }); }
  }
});

for (const { bulk, destination, nested = false } of [
  { bulk: false, destination: 'inbox' }, { bulk: true, destination: 'inbox' },
  { bulk: false, destination: 'settled' }, { bulk: false, destination: 'snoozed' },
  { bulk: true, destination: 'settled', nested: true }, { bulk: true, destination: 'snoozed', nested: true },
]) {
  test(`detaching ${bulk ? 'all successors' : 'one successor'} restores focus in ${destination} beyond the virtual window${nested ? ' for a nested parent' : ''}`, async ({ browser }, testInfo) => {
    const home = testInfo.outputPath('home');
    const fakeHome = testInfo.outputPath('fake-home');
    mkdirSync(home, { recursive: true }); mkdirSync(fakeHome, { recursive: true });
    const dashboard = await startIsolatedDashboard({ home, env: { HOME: fakeHome } });
    const db = openDatabase(join(home, OVERDECK_DB_FILENAME));
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    let page = await context.newPage();
    const target = bulk && !nested ? 'source' : 'child';
    try {
      const insert = db.prepare(`INSERT INTO conversations
        (id, name, title, cwd, created_at, ended_at, status, harness, model, parent_conversation_id, started_by)
        VALUES (?, ?, ?, ?, ?, ?, 'ended', 'codex', 'gpt-6-astra', ?, 'agent')`);
      const old = Date.parse('2023-01-01');
      for (const name of ['source', 'child']) insert.run(name, name, name, home, old, old, name === 'child' ? 'source' : null);
      for (let i = 0; i < 100; i++) insert.run(`other-${i}`, `other-${i}`, `Other ${i}`, home, old + 86_400_000, old + 86_400_000, null);
      if (nested) insert.run('grandchild', 'grandchild', 'grandchild', home, old, old, 'child');
      const triageTarget = nested ? 'source' : 'child';
      if (destination === 'settled') db.prepare("UPDATE conversations SET settled_at = ?, settle_reason = 'manual' WHERE id = ?").run(Date.now(), triageTarget);
      if (destination === 'snoozed') db.prepare('UPDATE conversations SET snoozed_until = ? WHERE id = ?').run(Date.parse('2099-01-01'), triageTarget);
      const before = db.prepare('SELECT * FROM conversations ORDER BY id').all<Record<string, unknown>>();
      await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
      // PAN-6825: these fixtures are seeded started_by 'agent'; the left column's new Started-by
      // filter defaults to Mine, which would hide them all.
      await page.addInitScript(() => localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all'));
      let showWarnings = false;
      // Synthetic liveness/pending input elevates the group; writes still use the real route.
      const readConversations = async (route: Route) => {
        const fetched = await fetchForRoute(route, (response) => response.json());
        if (!fetched) return;
        const { response, body: rows } = fetched;
        await route.fulfill({ response, json: rows.map((c: Record<string, unknown>) =>
          nested ? (c.name === 'grandchild' ? { ...c, pendingInputCount: 1 } : c)
            : c.name === 'child' && showWarnings ? { ...c, stalledSince: '2026-12-01T00:00:00Z', forkFallbackReason: 'handoff-request-failed' }
            : c.name === (bulk ? 'child' : 'source') ? { ...c, sessionAlive: true } : c) });
      };
      await page.route('**/api/conversations', readConversations);
      await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`);
      await expect(row(page, 'source')).toBeVisible({ timeout: 30_000 });
      await page.getByTestId('conversations-filter').click();
      await page.getByTestId('conversation-scope-all').click();
      await page.getByRole('combobox', { name: 'Sort conversations' }).selectOption('created');
      const disclosure = page.getByRole('button', { name: /Show.*successor.*source/ });
      if (await disclosure.count()) await disclosure.press('Enter');
      await row(page, target).click();
      await expect(row(page, target)).toHaveAttribute('aria-selected', 'true');
      const scroller = row(page, target).locator('xpath=ancestor::*').filter({ has: page.locator('[data-component="conversation-list-rows"]') });
      await row(page, target).click({ button: 'right' });
      const response = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(`/${target}`));
      await page.getByRole('menuitem', { name: bulk ? 'Detach all successors' : 'Move to main list', exact: true }).click();
      const answered = await response;
      const refetched = nextResponse(page, isListRead);
      expect(answered.status()).toBe(200);
      expect((await refetched).status()).toBe(200);
      await expect.poll(() => scroller.evaluateAll(elements => Math.max(...elements.map(el => el.scrollTop)))).toBeGreaterThan(3000);
      await expect(row(page, target)).toBeFocused();
      await expect(row(page, target)).toBeInViewport();
      if (destination !== 'inbox') await expect(page.locator(`button[data-section="${destination}"]`)).toHaveAttribute('aria-expanded', 'true');
      expect(await page.locator('[data-conversation-name]').count()).toBeLessThan(40);
      await expect(page.getByRole('combobox', { name: 'Sort conversations' })).toHaveValue('created');
      const after = db.prepare('SELECT * FROM conversations ORDER BY id').all<Record<string, unknown>>();
      for (const original of before) {
        const current = after.find(c => c.id === original.id)!;
        for (const field of ['archived_at', 'settled_at', 'settle_reason', 'snoozed_until']) expect(current[field]).toEqual(original[field]);
      }
      expect(after.find(c => c.id === (nested ? 'grandchild' : 'child'))?.parent_conversation_id).toBeNull();
      if (nested) {
        expect(after.find(c => c.id === 'child')?.parent_conversation_id).toBe('source');
        await expect(page.getByRole('button', { name: 'Hide 1 successor of source' })).toHaveAttribute('aria-expanded', 'true');
      }
      await page.screenshot({ path: testInfo.outputPath('restored-focus.png') });
      if (!bulk && destination === 'inbox') {
        // Reattach only this isolated fixture to inspect warning text on a successor.
        db.prepare("UPDATE conversations SET parent_conversation_id = 'source' WHERE id = 'child'").run();
        showWarnings = true;
        await page.unrouteAll({ behavior: 'wait' });
        await page.close();
        page = await context.newPage();
        await page.route('**/api/conversations', readConversations);
        const loaded = nextResponse(page, isListRead);
        await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`);
        expect((await loaded).status()).toBe(200);
        // PAN-7110: a stall is the meta line's activity word.
        await expect(row(page, 'child').locator('[data-meta="activity"]')).toHaveText('Stalled');
        await expect(row(page, 'child').getByTitle(/summary fork.*handoff-request-failed/)).toBeVisible();
        await page.getByTestId('left-column-lists').evaluate(el => { el.style.width = '240px'; el.style.minWidth = '240px'; });
        expect(await row(page, 'child').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath('successor-warnings.png') });
      }
    } finally {
      db.close();
      try { await page.unrouteAll({ behavior: 'wait' }); await context.close(); }
      finally { await dashboard.stop({ keepHome: true }); }
    }
  });
}

test('preview promoted groups have independent disclosures and counts', async ({ page }) => {
  await page.setContent(readFileSync(new URL('../../../../docs/design/pan-6611-successors.html', import.meta.url), 'utf8'));
  await page.getByRole('button', { name: `Actions for ${childTitle}`, exact: true }).click();
  await page.getByRole('button', { name: 'Move to main list', exact: true }).click();
  const source = page.locator('[data-disclosure="1"]');
  const promoted = page.locator('[data-disclosure="2"]');
  await expect(source).toHaveText('1 successor · 1 lane');
  await expect(promoted).toHaveText('1 successor');
  await expect(page.locator('[data-id="3"] .latest')).toBeVisible();
  await expect(page.locator('[data-id="4"] .latest')).toBeVisible();
  await promoted.press('Space');
  await expect(promoted).toHaveAttribute('aria-expanded', 'false');
  await expect(promoted).toBeFocused();
  await expect(page.locator('[data-id="3"]')).toHaveCount(0);
  await expect(page.locator('[data-id="4"]')).toBeVisible();
  await source.press('Enter');
  await expect(source).toHaveAttribute('aria-expanded', 'false');
  await promoted.press('Enter');
  await expect(page.locator('[data-id="3"]')).toBeVisible();
  await expect(page.locator('[data-id="4"]')).toHaveCount(0);
  await expect(source).toHaveAttribute('aria-expanded', 'false');
  await page.locator('[data-menu="3"]').click();
  await page.getByRole('button', { name: 'Move to main list', exact: true }).click();
  await page.locator('[data-id="3"] [data-parent]').click();
  await expect(page.locator('[data-id="2"]')).toHaveClass(/selected/);
});
