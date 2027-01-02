/**
 * PAN-7606: Settings lays out for the width of the page, not of the window. An empty section fits
 * anywhere, so the answers the page reads are filled here with the rows, tables and long names that
 * a signed-in operator has. `npm run build` first.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { PAGE_WIDTHS, SWEEP_VIEWPORT, setPageWidth, sweepPage } from './fixtures/page-sweep.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(180_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const ISO = new Date().toISOString();
const PROJECT_NAMES = {
  alpha: 'alpha-a-project-with-a-very-long-registered-name',
  beta: 'beta-a-second-project-with-a-long-registered-name',
};

let dashboard: IsolatedDashboard;
let scratch: string;

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-7606-settings-'));
  const home = path.join(scratch, 'overdeck-home');
  // Two projects, so that one can have an override and **Add project override** still shows.
  const projects = Object.entries(PROJECT_NAMES).map(([key, name]) => {
    const folder = path.join(scratch, key);
    mkdirSync(folder, { recursive: true });
    return `  ${key}:\n    name: ${name}\n    path: ${folder}\n`;
  });
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'projects.yaml'), `projects:\n${projects.join('')}`);
  mkdirSync(path.join(scratch, 'home'), { recursive: true });
  dashboard = await startIsolatedDashboard({ home, env: { HOME: path.join(scratch, 'home') } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  // The CLIs that the dashboard asked for their version can still write in their home.
  if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Answers a GET with `body`; every other method reaches the server. */
async function fake(page: Page, url: string | RegExp, body: unknown): Promise<void> {
  await page.route(url, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ json: body });
  });
}

/** Changes the real answer of a GET. A short fake would break the other sections that read it. */
async function change(page: Page, url: string, edit: (body: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  await page.route(url, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<Record<string, unknown>>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: edit(fetched.body) });
  });
}

const CREWS = {
  'senior-backend-engineers': { model: 'claude-opus-5-6', harness: 'claude-code', difficulties: ['complex', 'expert'] },
  'mixed-crew-for-medium-work': {
    model: 'claude-sonnet-5-6', harness: 'claude-code', difficulties: ['medium'],
    distribution: [{ model: 'claude-sonnet-5-6', harness: 'claude-code', weight: 70 }, { model: 'claude-haiku-5-5', harness: 'claude-code', weight: 30 }],
  },
  'interns-on-the-cheap-model': { model: 'claude-haiku-5-5', harness: 'claude-code', difficulties: ['trivial', 'simple'] },
};

// The eight CLIs Overdeck can report, with the labels of their capabilities and versions of their length.
const HARNESSES = ([
  ['claude', 'Claude Code', '2.1.358'], ['codex', 'Codex CLI', '0.180.0'], ['kimi', 'Kimi Code CLI', '2.11.1'], ['opencode', 'OpenCode', '2.6.7'],
  ['grok', 'Grok Build', '1.0.122'], ['agy', 'Antigravity CLI', '1.6.5'], ['muse', 'Muse Code', '1.5.5'], ['prime-agent', 'Prime Agent', '0.8.0'],
] as const).map(([binary, label, version]) => ({ binary, label, harnesses: [binary], version, updatable: true, command: `${binary} update`, reason: null }));

const WAITING_JOB = {
  id: 'job-1', mode: 'when-idle', phase: 'waiting', requestedBy: 'operator', startedAt: ISO, waitingTurns: 2, waitingSince: ISO, finishedAt: null, components: [],
};

function fleetRow(label: string, self: boolean, job: unknown = null) {
  return {
    environmentId: `env-${label}`, label, self, state: self ? 'self' : 'online', stateDetail: null, peerVersion: '0.73.0',
    report: { environmentId: `env-${label}`, label, overdeck: { version: '0.73.0', installMode: 'npm-global', linkProtocol: 1 }, harnesses: HARNESSES, job },
    updateSupported: true, install: null, error: null,
  };
}

const counts = { ok: 12_345, refused: 678 };

async function fillSections(page: Page): Promise<void> {
  // Or /api/page-status replaces the statuses faked below.
  await pollStatusRoutes(page);
  await change(page, '**/api/settings', (body) => {
    const models = body.models as { providers: Record<string, boolean> };
    return {
      ...body,
      // OpenRouter is on, so its fold shows its own header with a switch.
      models: { ...models, providers: { ...models.providers, openrouter: true } },
      tiered_execution: { enabled: true, tiers: CREWS, by_kind: {}, replay_threshold: 0.5 },
    };
  });
  await change(page, '**/api/network/status', (body) => ({
    ...body,
    gitHubStart: {
      startedAt: Date.now() - 600_000, endedAt: Date.now() - 300_000, limit: 20, enforced: true, automatic: 14, work: 31, writes: 2,
      deliberate: 3, connections: 4, refused: 0, outsideDoor: 0, otherCommands: 0, estimated: false,
      callers: [
        { caller: 'merge-train-batch-reconciliation', from: 'deacon', automatic: 9, work: 12, writes: 1, deliberate: 0, connections: 2 },
        { caller: 'pipeline-gates', from: 'server', automatic: 5, work: 19, writes: 1, deliberate: 3, connections: 2 },
      ],
    },
  }));
  await change(page, '**/api/mcp/public', (body) => ({
    ...body,
    usage: { bucketMinutes: 10, clients: [{ clientId: 'c-1', clientName: 'A desktop assistant with a long client name', lastHour: counts, lastDay: counts, lastWeek: counts }] },
  }));
  await change(page, '**/api/browser/agent-access', (body) => ({ ...body, projects: { alpha: true } }));
  await fake(page, '**/api/github/identities', {
    ghLogin: 'a-rather-long-github-login', appSlug: 'overdeck-agent-for-a-large-organization',
    owners: [{ owner: 'an-organization-with-a-long-name', projects: [{ key: 'alpha', name: PROJECT_NAMES.alpha, repo: 'an-organization-with-a-long-name/a-repository-with-a-long-name', mode: 'app', actor: 'overdeck-agent-for-a-large-organization[bot]', detail: 'GitHub App is installed on this repository' }] }],
  });
  await fake(page, '**/api/machines/versions', { rows: [fleetRow('studio-workstation', true), fleetRow('a-build-server-in-the-attic', false, WAITING_JOB)] });
  await fake(page, '**/api/access-tokens', {
    tokens: [{ id: 'tok-1', name: 'A desktop assistant token with a long name', scopes: ['read:state', 'read:conversations', 'operate', 'tell'], createdAt: ISO, lastUsedAt: ISO }],
  });
  await fake(page, '**/api/vault/status', {
    state: 'ready', running: true, backend: 'dir:/srv/backups/overdeck/session-vault-of-this-machine', evict: true,
    lastSync: { at: ISO, offline: false, records: 2, appended: 1, errors: [], blocked: [] },
    machines: [{ label: 'studio-workstation-with-a-long-hostname', isThisMachine: true, lastSyncedAt: ISO }],
  });
  await fake(page, '**/api/vault/eviction-batch', {
    evict: true, fingerprint: 'fp-1', declined: [], totalBytes: 3072, deletableCount: 1, deletableBytes: 1024,
    entries: [{ vaultId: 'v1', title: 'A session with a title that goes on and on about what it did', harness: 'claude-code', nativePath: '/srv/transcripts/a-project-folder-with-a-very-long-name/session.jsonl', sizeBytes: 3072, verification: 'verified', checkedAt: ISO }],
  });
  // The saved logins render only where the server has a key store, and a CI runner has none.
  await fake(page, '**/api/browser/passwords/status', {
    availability: { available: true }, reauthMethod: 'system-password', platform: 'linux', machine: 'test-machine',
  });
  await fake(page, '**/api/browser/passwords/default/entries', {
    entries: [{ id: 'e1', origin: 'https://accounts.a-very-long-subdomain.example.com', username: 'a.person.with.a.long.address@example.com', createdAt: 1, updatedAt: 1, lastUsedAt: Date.now() }],
    neverOrigins: [],
  });
  await fake(page, /\/api\/browser\/sites\?profile=/, {
    profileId: 'default',
    permissions: [{ origin: 'https://meetings.a-very-long-subdomain.example.com', permission: 'microphone', decision: 'allow', updatedAt: ISO }],
    display: [{ site: 'storybook.a-very-long-subdomain.example.com:6006', zoomPercent: 125, appearance: 'dark', updatedAt: ISO }],
    certificates: [{ id: 'c-1', origin: 'https://staging.a-very-long-subdomain.internal:8443', error: 'ERR_CERT_AUTHORITY_INVALID', fingerprint256: 'ab', issuer: 'An internal certificate authority', subject: 'staging', validTo: null, createdAt: ISO }],
  });
  await fake(page, '**/api/tts/voices', [
    { id: 'voice-preset', name: 'A preset voice with a name far longer than its card', kind: 'preset', presetName: 'vivian' },
    { id: 'voice-design', name: 'A designed voice with a name far longer than its card', kind: 'design', description: 'a warm, unhurried narrator for long reports' },
  ]);
}

const column = (page: Page) => page.locator('[data-testid="settings-scroll"] > div');

/** The filled Settings page at 1656 px of page width, both side panels closed. */
async function openSettings(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await fillSections(page);
  await page.goto(`${dashboard.baseUrl}/settings`);
  await setPageWidth(page, 1656);
  await expect(column(page).getByTestId('tts-voice-card-voice-design')).toBeVisible({ timeout: 30_000 });
}

/** The summaries of the closed crews: their "× remove" stands beside the details (PAN-8429). */
const CLOSED_CREWS = 'details:has(~ button[aria-label^="Remove crew"]) > summary';

/** Opens every `<details>` and every collapsed button, also those that an opened one brings. */
async function openFolds(page: Page): Promise<void> {
  // The crews are an accordion, so only the one with a model mix is opened.
  const closed = column(page).locator(
    'details:not([open]):not(:has(~ button[aria-label^="Remove crew"])) > summary, button[aria-expanded="false"]:not([aria-haspopup])',
  );
  for (let round = 0; round < 4 && (await closed.count()) > 0; round += 1) {
    // Last first: an opened fold leaves the list, so the earlier positions stay.
    for (let index = (await closed.count()) - 1; index >= 0; index -= 1) await closed.nth(index).click();
  }
  await expect(closed).toHaveCount(0);
  await column(page).locator('details:has(~ button[aria-label^="Remove crew"][aria-label$="model mix"]) > summary').click({ position: { x: 8, y: 8 } });
  await expect(column(page).getByLabel('Weight 2')).toBeVisible();
}

/** Every row that the stylesheet wraps whose text is narrow, or whose control covers its text. */
async function narrowRows(page: Page): Promise<{ rows: number; problems: string[] }> {
  return column(page).evaluate((root) => {
    const problems: string[] = [];
    let rows = 0;
    for (const row of root.querySelectorAll('[class~="justify-between"]:not([class~="flex-wrap"], [class~="flex-col"])')) {
      const style = getComputedStyle(row);
      const text = row.firstElementChild;
      const control = row.lastElementChild;
      if (!style.display.endsWith('flex') || !text || !control || text === control || text.matches('button, svg')) continue;
      const textBox = text.getBoundingClientRect();
      const controlBox = control.getBoundingClientRect();
      if (textBox.width === 0 && textBox.height === 0) continue;
      rows += 1;
      const label = (text.textContent ?? '').slice(0, 50);
      if (textBox.width < 140) problems.push(`"${label}" is ${textBox.width} px wide`);
      if (controlBox.width > 0 && controlBox.left < textBox.right - 1 && controlBox.top < textBox.bottom - 1) {
        problems.push(`"${label}": the control covers the text`);
      }
    }
    return { rows, problems };
  });
}

/** `control` starts and ends inside the settings column. */
async function expectInsideColumn(page: Page, control: Locator, name: string): Promise<void> {
  const edges = (await column(page).boundingBox())!;
  const box = await control.boundingBox();
  expect(box, name).not.toBeNull();
  expect(box!.width, name).toBeGreaterThan(0);
  expect(box!.x, name).toBeGreaterThanOrEqual(edges.x - 1);
  expect(box!.x + box!.width, name).toBeLessThanOrEqual(edges.x + edges.width + 1);
}

test('at 480 and 360 px every wrapped row keeps at least 140 px for its text', async ({ page }) => {
  await openSettings(page);
  await openFolds(page);
  for (const width of [480, 360]) {
    await setPageWidth(page, width);
    const { rows, problems } = await narrowRows(page);
    expect(rows, `rows at ${width} px`).toBeGreaterThan(40);
    expect(problems, `${width} px`).toEqual([]);
  }
});

test('at 360 px the controls that used to end outside stay inside the column', async ({ page }) => {
  await openSettings(page);
  await setPageWidth(page, 360);
  const settings = column(page);
  for (const name of ['Set up Tailscale', 'Copy MCP URL', 'Set up a phone', 'Pair a device', 'Add project override']) {
    await expectInsideColumn(page, settings.getByRole('button', { name, exact: false }).first(), name);
  }
  // A crew shows its × remove while it is closed.
  const removes = settings.getByRole('button', { name: /^Remove crew / });
  await expect(removes).toHaveCount(3);
  for (const remove of await removes.all()) await expectInsideColumn(page, remove, 'a crew × remove');

  await openFolds(page);
  const memoryInputs = settings.locator('input[placeholder="claude-haiku-5-5"]');
  expect(await memoryInputs.count()).toBeGreaterThanOrEqual(2);
  for (const input of await memoryInputs.all()) await expectInsideColumn(page, input, 'a memory model input');
  for (const card of ['tts-voice-card-voice-preset', 'tts-voice-card-voice-design']) {
    await expectInsideColumn(page, settings.getByTestId(card), card);
  }
});

test('at 1656 px a row keeps its control at the right and a capped select keeps its cap', async ({ page }) => {
  await openSettings(page);
  const select = column(page).getByRole('combobox', { name: 'Private network' });
  const [text, control, row] = await select.evaluate((el) =>
    [el.previousElementSibling!, el, el.parentElement!].map((node) => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return { left, right, top, bottom };
    }));
  expect(control!.left).toBeGreaterThanOrEqual(text!.right - 1);
  expect(control!.top).toBeLessThan(text!.bottom);
  expect(Math.abs(row!.right - control!.right)).toBeLessThanOrEqual(1);

  const capped = column(page).locator('select[class~="max-w-[200px]"]');
  expect(await capped.count()).toBeGreaterThan(5);
  const widths = await capped.evaluateAll((list) => list.map((el) => el.getBoundingClientRect().width));
  expect(Math.max(...widths)).toBeLessThanOrEqual(200);
});

test('Usage access per agent shows what Overdeck reads on its own line only in a narrow column', async ({ page }) => {
  await openSettings(page);
  const rows = column(page).locator('[data-testid="usage-access-list"] [data-testid^="usage-access-"]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const measure = () => rows.evaluateAll((list) => list.map((row) => {
    const [name, reads] = [...row.children] as HTMLElement[];
    const nameBox = name!.getBoundingClientRect();
    const readsBox = reads!.getBoundingClientRect();
    return {
      name: name!.textContent,
      below: readsBox.top >= nameBox.bottom - 1,
      beside: readsBox.top < nameBox.bottom && readsBox.left >= nameBox.right - 1,
      wholeText: reads!.scrollWidth <= reads!.clientWidth + 1,
      nameOnOneLine: nameBox.height < 2 * parseFloat(getComputedStyle(name!).lineHeight),
    };
  }));

  await setPageWidth(page, 480);
  const narrow = await measure();
  expect(narrow.filter((row) => !row.below || !row.wholeText)).toEqual([]);
  await setPageWidth(page, 360);
  expect((await measure()).filter((row) => !row.nameOnOneLine)).toEqual([]);
  await setPageWidth(page, 1656);
  const wide = await measure();
  expect(wide.filter((row) => !row.beside)).toEqual([]);
});

test('the telemetry lists and the usage widget providers take their columns from the page width', async ({ page }) => {
  await openSettings(page);
  const providers = column(page).getByTestId('usage-widget-providers');
  const columns = () => providers.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  // Both boxes in one read: the sections above are still filling, and move the lists between two reads.
  const lists = () => column(page).getByTestId('telemetry-sent-list').evaluate((el) => {
    const sent = el.getBoundingClientRect();
    return { sentTop: sent.top, sentBottom: sent.bottom, neverTop: el.nextElementSibling!.getBoundingClientRect().top };
  });

  await setPageWidth(page, 480);
  expect(await columns()).toBe(2);
  const narrow = await lists();
  expect(narrow.neverTop).toBeGreaterThanOrEqual(narrow.sentBottom);
  await setPageWidth(page, 1656);
  expect(await columns()).toBe(3);
  const wide = await lists();
  expect(wide.neverTop).toBe(wide.sentTop);
});

/** One row of every filled table, so that the sweep does not pass on an empty section. */
async function expectFilled(page: Page): Promise<void> {
  const settings = column(page);
  for (const text of [
    'a-rather-long-github-login', // GitHub identities
    'merge-train-batch-reconciliation', // network status
    'a-build-server-in-the-attic', // fleet versions
    'A desktop assistant token with a long name', // access tokens
    'A desktop assistant with a long client name', // public MCP clients
    'studio-workstation-with-a-long-hostname', // vault machines
    'A session with a title that goes on and on about what it did', // vault eviction batch
    'a.person.with.a.long.address@example.com', // saved logins
    'meetings.a-very-long-subdomain.example.com', // site permission
    'storybook.a-very-long-subdomain.example.com:6006', // site zoom
    'An internal certificate authority', // site certificate
    PROJECT_NAMES.alpha, // project override
  ]) {
    await expect(settings.getByText(text, { exact: false }).first(), text).toBeVisible({ timeout: 30_000 });
  }
  // The open crew with a distribution.
  await expect(settings.getByLabel('Weight 2')).toBeVisible();
}

test('the filled page sweeps clean with every fold open', async ({ page }) => {
  await openSettings(page);
  await openFolds(page);
  await expectFilled(page);
  // 678 px: the section list just appears. 1222 px: the column is 896 px, so the tables are tables again.
  expect(await sweepPage(page, [...PAGE_WIDTHS, 678, 1222])).toEqual([]);
});

test('a narrow column shows the numbers of a network row with their labels', async ({ page }) => {
  await openSettings(page);
  await openFolds(page);
  const table = column(page).getByTestId('network-github-start').locator('table');
  const row = table.locator('tbody tr').first();
  const label = () => row.locator('td[data-label="Connections"]').evaluate((el) => getComputedStyle(el, '::before').content);

  await setPageWidth(page, 480);
  await expect(table.locator('thead')).toBeHidden();
  expect(await label()).toContain('Connections: ');
  await expect(row.locator('td[data-label="Connections"]')).toHaveText('2');
  await setPageWidth(page, 1656);
  await expect(table.locator('thead')).toBeVisible();
  expect(await label()).toBe('none');
});

test('Fleet versions shows Update now and Cancel of a waiting machine inside the page, as a list and as a table', async ({ page }) => {
  await openSettings(page);
  const fleet = column(page).getByTestId('fleet-versions-panel');
  // 976 px: a list. 1222 px: the column is 896 px, the narrowest at which it is a table again.
  for (const width of [976, 1222]) {
    await setPageWidth(page, width);
    for (const name of ['Update now', 'Cancel']) {
      await expectInsideColumn(page, fleet.getByRole('button', { name }), name);
    }
    const past = await fleet.locator('table').evaluate((table) => table.parentElement!.scrollWidth - table.parentElement!.clientWidth);
    expect(past, `${width} px`).toBe(0);
  }
});

test('the OpenRouter switch keeps its size and its knob in a narrow column', async ({ page }) => {
  await openSettings(page);
  await openFolds(page);
  const toggle = column(page).getByTitle('Disable OpenRouter');
  for (const width of [480, 375, 360]) {
    await setPageWidth(page, width);
    // The knob moves with a transition, so poll until it has arrived.
    await expect.poll(() => toggle.evaluate((el) => {
      const track = el.getBoundingClientRect();
      const knob = el.firstElementChild!.getBoundingClientRect();
      return { width: Math.round(track.width), knobInside: knob.left >= track.left && knob.right <= track.right };
    }), { message: `${width} px` }).toEqual({ width: 44, knobInside: true });
  }
});

test('a crew keeps what it handles, its price and its remove button on one line', async ({ page }) => {
  await openSettings(page);
  const summaries = column(page).locator(CLOSED_CREWS);
  await expect(summaries).toHaveCount(3);
  for (const width of [1656, 976, 480]) {
    await setPageWidth(page, width);
    const apart = await summaries.evaluateAll((list) => list.flatMap((summary) => {
      const remove = summary.parentElement!.nextElementSibling!;
      // The summary keeps room for the button after its price.
      const price = summary.lastElementChild!.lastElementChild!.previousElementSibling!;
      const handles = price.previousElementSibling!;
      if (remove.getBoundingClientRect().left < price.getBoundingClientRect().right - 1) return [`${summary.textContent}: the button covers the price`];
      const middles = [handles, price, remove].map((el) => {
        const box = el.getBoundingClientRect();
        return box.top + box.height / 2;
      });
      // "handles …" may take two lines of its own; the price and the button stay beside it.
      const limit = handles.getBoundingClientRect().height / 2 + 2;
      return middles.every((middle) => Math.abs(middle - middles[0]!) <= limit) ? [] : [`${summary.textContent}: ${middles.join(', ')}`];
    }));
    expect(apart, `${width} px`).toEqual([]);
  }
});
