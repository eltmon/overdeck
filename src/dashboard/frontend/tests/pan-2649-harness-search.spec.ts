/**
 * PAN-2649: Ctrl+K finds the message of a Codex conversation and opens the
 * conversation at that message.
 *
 * Runs against an isolated dashboard (own temp OVERDECK_HOME and HOME, never the
 * operator's live :3011) with a made-up transcript; a local stub answers the
 * embedding calls. `npm run build` first: the fixture serves the built frontend.
 * Set HARNESS_SEARCH_SCREENSHOT_DIR to keep the pictures.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, expect } from '@playwright/test';

import { TRANSCRIPT_FIXTURES, fixtureUuid } from '../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { openDatabase } from '../../../lib/database/driver.js';
import { OVERDECK_DB_FILENAME } from '../../../lib/overdeck/paths.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(180_000);

const SCREENSHOT_DIR = process.env.HARNESS_SEARCH_SCREENSHOT_DIR;
const NEEDLE = 'The lighthouse keeper counts seventeen ships';
const FOLDER = 'conv-lighthouse';
const { path: rolloutPath, head, user, answer } = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'];

let fakeHome: string;
let embeddings: Server;
let dashboard: IsolatedDashboard | undefined;

/** The needle and the query get one vector, every other text another. */
function startEmbeddingStub(): Promise<Server> {
  const vector = (first: boolean) => Array.from({ length: 1536 }, (_, index) => ((index < 768) === first ? 0.1 : 0));
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      const { input } = JSON.parse(body) as { input: string | string[] };
      const data = [input].flat().map((text, index) => ({ object: 'embedding', index, embedding: vector(/lighthouse/i.test(text)) }));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ object: 'list', model: 'stub', data, usage: { prompt_tokens: 1, total_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server)); });
}

test.beforeAll(async () => {
  fakeHome = mkdtempSync(join(tmpdir(), 'pan-harness-search-'));
  const home = join(fakeHome, '.overdeck');
  // The needle is far above the part a conversation opens at.
  const turns = Array.from({ length: 80 }, (_, index) => user(`Question ${index}`) + answer(`Answer ${index}. ${'More words to fill the page. '.repeat(20)}`));
  turns.splice(10, 0, user(NEEDLE) + answer('Then there is time for tea.'));
  const rollout = rolloutPath(fakeHome, FOLDER);
  mkdirSync(dirname(rollout), { recursive: true });
  writeFileSync(rollout, head + turns.join(''));

  embeddings = await startEmbeddingStub();
  dashboard = await startIsolatedDashboard({
    home,
    env: { HOME: fakeHome, OPENAI_API_KEY: 'stub', OPENAI_BASE_URL: `http://127.0.0.1:${(embeddings.address() as AddressInfo).port}/v1` },
  });
  const db = openDatabase(join(home, OVERDECK_DB_FILENAME));
  const createdAt = Date.now() - 60 * 60_000;
  db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, tmux_session, started_by)
    VALUES (?, ?, ?, ?, ?, ?, 'ended', 'codex', 'gpt-6.3-astra', ?, 'operator')`)
    .run(fixtureUuid(FOLDER), 'night-watch', 'Night watch', fakeHome, createdAt, createdAt + 1000, FOLDER);
  db.close();
  if (SCREENSHOT_DIR) mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

test.afterAll(async () => {
  await dashboard?.stop();
  embeddings?.close();
  rmSync(fakeHome, { recursive: true, force: true });
});

test('choosing the hit of a Codex conversation scrolls to the message', async ({ page }) => {
  const { baseUrl } = dashboard!;
  // Opening the page signs this browser in; the request below uses its session.
  await page.goto(`${baseUrl}/`);
  await expect(page.locator('#root > *').first()).toBeVisible();
  await expect.poll(async () => {
    const response = await page.request.get(`${baseUrl}/api/palette/search?q=lighthouse`);
    if (!response.ok()) return response.status();
    return ((await response.json()) as { conversations?: unknown[] }).conversations;
  }, { timeout: 60_000 }).toMatchObject([{ conversationId: 'night-watch', harness: 'codex', model: 'gpt-6.3-astra' }]);

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('lighthouse keeper');
  const hit = palette.locator('[cmdk-item]', { hasText: 'Night watch' });
  await expect(hit).toBeVisible({ timeout: 20_000 });
  if (SCREENSHOT_DIR) await page.screenshot({ path: join(SCREENSHOT_DIR, 'hit.png') });
  await hit.click();

  await expect(page).toHaveURL(/\/conv\//);
  await expect(page.locator('[data-message-id]', { hasText: NEEDLE })).toBeInViewport({ timeout: 30_000 });
  if (SCREENSHOT_DIR) await page.screenshot({ path: join(SCREENSHOT_DIR, 'opened.png') });
});
