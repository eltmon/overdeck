/**
 * PAN-8319: from the first sentence to the result beside it, end to end.
 *
 * Each journey has an isolated dashboard on a new home, the stand-in programs of `fixtures/stand-in-accounts.ts`, and
 * the real viewer: the Chromium of Playwright, which the server starts itself. This test cannot read a picture, so it
 * asks the server for the title of the page in the viewer. No real account, program or window takes part.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { nextTab, startThingDashboard, talk, thing, type ThingDashboard } from './fixtures/simple-thing.js';
import { GAME_ANSWER, TEXT_ANSWER } from './fixtures/stand-in-things.js';

const WISH = 'A small game with a spaceship';
const DESKTOP = { width: 1440, height: 900 };

test.setTimeout(240_000);

let dashboard: ThingDashboard | undefined;
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = undefined;
});

test('a game: one line while it is made, then it plays beside the conversation, and a change comes into the same frame', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319');
  const { accounts, tabTitle } = dashboard;
  accounts.hold(true);
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, WISH);

  await expect(talk(page).getByText('Making your game…')).toBeVisible({ timeout: 60_000 });
  await expect(talk(page).getByText(WISH)).toBeVisible();
  await expect(page.getByTestId('topbar')).toHaveCount(0);
  await expect(thing(page)).toHaveCount(0);
  await expect(talk(page).getByText('Show details')).toBeVisible();
  await expect(talk(page).getByText('On it.')).toBeHidden();

  const opened = nextTab(page);
  accounts.hold(false);
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  await expect(talk(page).getByText(GAME_ANSWER)).toBeVisible();
  await expect(thing(page).getByRole('heading', { name: 'Space game' })).toBeVisible();
  const tab = await opened;
  await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe('Space game');
  // The result has no row in the list of tabs.
  expect(JSON.stringify(await (await dashboard.get('/api/browser/tabs')).json())).not.toContain(tab);

  await thing(page).getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe('Playing');
  await expect(thing(page).getByRole('button', { name: 'Start again' })).toBeVisible();

  accounts.hold(true);
  await thing(page).getByRole('button', { name: 'Change something' }).click();
  await expect(page.getByRole('textbox', { name: 'What should be different?' })).toBeFocused();
  await page.getByRole('button', { name: 'Make it slower' }).click();
  await expect(talk(page).getByText('Changing it…')).toBeVisible({ timeout: 30_000 });
  await expect(thing(page).getByRole('heading', { name: 'Space game' })).toBeVisible();
  expect(await tabTitle(tab)).toBe('Playing');

  const changed = nextTab(page);
  accounts.hold(false);
  await expect(talk(page).getByText('Done.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(thing(page).getByRole('heading', { name: 'Space game 2' })).toBeVisible();
  expect(await changed).toBe(tab);
  await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe('Space game 2');
  expect(accounts.messages('claude')).toEqual([expect.stringContaining(WISH), 'Make it slower']);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(thing(page).getByRole('heading', { name: 'Space game 2' })).toBeVisible({ timeout: 60_000 });
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible();
  await page.getByRole('button', { name: 'Show everything' }).click();
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
  const everything = page.locator('[data-conversation-panel]').first();
  await expect(everything.getByText(GAME_ANSWER).first()).toBeVisible({ timeout: 30_000 });
  await expect(everything.getByText('Make it slower').first()).toBeVisible();
});

test('the game is ready also when nobody hears that the turn ended', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319', { viewer: false });
  const { accounts } = dashboard;
  accounts.endsUnheard(true);
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, WISH);
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });

  await thing(page).getByRole('button', { name: 'Change something' }).click();
  await page.getByRole('button', { name: 'Make it slower' }).click();
  await expect(talk(page).getByText('Done.', { exact: true })).toBeVisible({ timeout: 60_000 });
  expect(accounts.messages('claude')).toEqual([expect.stringContaining(WISH), 'Make it slower']);
});

/** Tries to leave its folder in every way, and writes what happened into its title. A click takes the address that lies there. */
const prisonBreak = (addresses: string[]) => `<!doctype html><html><meta charset="utf-8"><title>Small game</title>
<body style="margin:0;height:100vh">
<script>
const addresses = ${JSON.stringify(addresses)}, seen = [];
const note = (text) => { seen.push(text); document.title = seen.join(' '); location.hash = String(seen.length); };
const picture = (src) => new Promise((done) => { const img = new Image(); img.onload = () => done('IN'); img.onerror = () => done('no'); img.src = src; });
(async () => {
  note('own:' + await picture('own.png'));
  for (const address of addresses) {
    // A refused file of the same server is a 404, which does not reject. An opaque answer came from another server.
    note(await fetch(address, { mode: 'no-cors' }).then((answer) => answer.ok || answer.type === 'opaque' ? 'IN' : 'no', () => 'no'));
    note(await picture(address));
  }
  note('tried');
  addEventListener('pointerdown', ({ clientX }) => {
    const index = Math.floor(clientX / innerWidth * addresses.length);
    location.href = addresses[index];
    setTimeout(() => note('still' + index), 700);
  });
})();
</script></body></html>`;
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('a page cannot leave its folder: not to Overdeck, not to another folder, not to another server', async ({ browser }) => {
  const asked: string[] = [];
  const other = createServer((request, response) => { asked.push(request.url ?? ''); response.end('x'); });
  await new Promise<void>((done) => { other.listen(0, '127.0.0.1', done); });
  try {
    dashboard = await startThingDashboard('pan-8319');
    const { accounts, baseUrl, folder, tabStatus, tabTitle } = dashboard;
    mkdirSync(folder('Secret'), { recursive: true });
    writeFileSync(join(folder('Secret'), 'secret.png'), PICTURE);
    const addresses = [
      `http://127.0.0.1:${(other.address() as AddressInfo).port}/caught.png`, pathToFileURL(join(folder('Secret'), 'secret.png')).href,
      `${baseUrl}/api/health`, '../Secret/secret.png',
    ];
    accounts.makes(prisonBreak(addresses));
    accounts.hold(true);
    const page = await dashboard.open(browser, '/', DESKTOP);
    const opened = nextTab(page);
    await dashboard.ask(page, WISH);
    writeFileSync(join(folder(WISH), 'own.png'), PICTURE);
    accounts.hold(false);
    const tab = await opened;

    const refused = `own:IN ${addresses.map(() => 'no no').join(' ')} tried`;
    await expect.poll(() => tabTitle(tab), { timeout: 60_000 }).toBe(refused);
    const frame = thing(page).getByTestId('thing-frame');
    await expect(frame.locator('canvas')).toBeVisible();
    const clickAddress = async (index: number) => {
      const { width, height } = (await frame.boundingBox())!;
      await frame.click({ position: { x: width * (index + 0.5) / addresses.length, y: height / 2 } });
    };
    await clickAddress(0);
    await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe(`${refused} still0`);
    await clickAddress(1);
    await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe(`${refused} still0 still1`);

    // The viewer itself refuses the address of Overdeck, and its own page says so. The thing comes back with the page.
    await clickAddress(2);
    await expect.poll(() => tabStatus(tab), { timeout: 30_000 }).toBe('LoadFailed');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => tabTitle(tab), { timeout: 60_000 }).toBe(refused);

    // `..` ends at its own folder, and nothing is there. A picture would say its size.
    await expect(frame.locator('canvas')).toBeVisible();
    await clickAddress(3);
    await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).not.toContain('tried');
    expect(await tabTitle(tab)).not.toMatch(/1\s*[×x]\s*1/);
    expect(asked).toEqual([]);
  } finally {
    other.close();
  }
});

test('without the viewer, Play opens the page in the browser of the person, and nothing is downloaded', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319', { viewer: false });
  const { accounts, folder, root } = dashboard;
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, WISH);
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  await expect(thing(page).getByText('You can open it in your browser.')).toBeVisible();
  await expect(thing(page).getByTestId('thing-frame')).toHaveCount(0);
  expect(accounts.opened()).toEqual([]);
  await thing(page).getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(accounts.opened).toEqual([pathToFileURL(join(folder(WISH), 'index.html')).href]);
  expect(readdirSync(join(root, 'no-viewer'))).toEqual([]);
});

test('after many changes a new read still shows the first message', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319', { viewer: false });
  const { accounts } = dashboard;
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, WISH);
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });

  // 60 more turns, as Claude Code writes them. One read of the server gives 75 rows.
  const projects = claudeProjectsRoot(accounts.env.HOME);
  const transcript = readdirSync(projects, { recursive: true, encoding: 'utf8' }).find((file) => file.endsWith('.jsonl'))!;
  const row = (type: 'user' | 'assistant', turn: number, message: object) => `${JSON.stringify({
    type, uuid: `${type}-later-${turn}`, timestamp: new Date().toISOString(), sessionId: transcript.split(/[\\/]/).at(-1)!.replace('.jsonl', ''), message: { role: type, ...message },
  })}\n`;
  for (let turn = 1; turn <= 60; turn += 1) {
    appendFileSync(join(projects, transcript), row('user', turn, { content: `Change number ${turn}.` })
      + row('assistant', turn, { id: `later-${turn}`, model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: `Answer number ${turn}.` }] }));
  }

  const earlier = /\/messages\?before=/;
  await page.route(earlier, (route) => route.abort());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(talk(page).getByText('Answer number 60.')).toBeVisible({ timeout: 60_000 });
  const button = page.getByRole('button', { name: 'Show earlier messages' });
  await expect(button).toBeAttached({ timeout: 30_000 });
  await expect(talk(page).getByText(WISH)).toHaveCount(0);
  await expect(talk(page).getByText('Your game is ready.')).toHaveCount(0);
  await page.unroute(earlier);
  await button.click();
  await expect(talk(page).getByText(WISH)).toBeInViewport({ timeout: 30_000 });
  await expect(button).toHaveCount(0);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(talk(page).getByText(WISH)).toBeAttached({ timeout: 60_000 });
  await expect(talk(page).getByText('Your game is ready.')).toHaveCount(1);
  await expect(talk(page).getByText(/^Change number \d+\.$/)).toHaveCount(60);
  await expect(talk(page).getByText('Answer number 60.')).toBeInViewport();
  await expect(button).toHaveCount(0);
});

test('a question, a failure and an answer without a page stand in the same place', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319', { viewer: false });
  const { accounts, folder } = dashboard;
  const fails = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(fails, 'A game that fails');
  await expect(talk(fails).getByText('This did not work, and it is not your fault. Your message is saved.')).toBeVisible({ timeout: 60_000 });
  await expect(talk(fails).getByText(/API Error/)).toHaveCount(0);
  await fails.getByRole('button', { name: 'Try again' }).click();
  await expect(talk(fails).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  await expect(talk(fails).getByText('A game that fails')).toHaveCount(1);

  const words = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(words, 'Three names for a story');
  await expect(talk(words).getByText(TEXT_ANSWER)).toBeVisible({ timeout: 60_000 });
  await expect(talk(words).getByRole('button', { name: 'Show the files' })).toBeVisible();
  await expect(thing(words)).toHaveCount(0);
  expect(existsSync(join(folder('Three names for a story'), 'index.html'))).toBe(false);

  // Last, because its question opens a window over the page of every other conversation.
  const asks = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(asks, 'A game, but ask me first');
  await expect(talk(asks).getByText('Which color has the sky?')).toBeVisible({ timeout: 60_000 });
  await expect(talk(asks).getByRole('button', { name: /Black/ })).toBeVisible();
  await expect(asks.getByRole('dialog')).toHaveCount(0);
  expect(accounts.messages('claude')).toHaveLength(4);
});
