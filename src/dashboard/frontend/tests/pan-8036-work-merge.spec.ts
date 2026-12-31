/**
 * PAN-8036: everything that merges works in Work, Merge, at 1440 and at 390 px: each button of the page, the merge train
 * and its batches, the two force questions, which the drawer asks too, the question for an issue with two pull requests,
 * the card of the number in "Merge policy", and "When it merges" in Overview.
 *
 * On an isolated dashboard with a seeded store, each test in its own browser context. No request that changes something
 * reaches the server: the spec answers all of them. `npm run build` first. Pictures go to docs/screenshots/pan-8036/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { PROJECT, seedIssuePlaces, titleOf } from './fixtures/issue-places.js';
import { minutesAgo, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'parallel' });

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8036');
const WIDTHS = [1440, 390] as const;
const READY = 'PAN-103';
const RED = 'PAN-104';

const pull = (repo: string, number: number) => `https://github.com/acme/${repo}/pull/${number}`;
const TWO_PULL_REQUESTS: SeededIssue = {
  id: READY, title: titleOf(READY), issue: { state: 'in_review', status: 'In Review' },
  derived: { state: 'ready', pr: { url: pull('overdeck', 903), number: 903, state: 'open', reviewState: 'approved', approvedAtHead: true, checks: 'green', mergeable: true, openPrUrls: [pull('overdeck', 903), pull('web', 77)] } } as SeededIssue['derived'],
};

const car = (issueId: string, state: string, over: object = {}) => ({
  issueId, title: titleOf(issueId), branch: `feature/${issueId.toLowerCase()}`, prs: [{ label: '#9', url: pull('overdeck', 9) }], state, step: null, blockers: [], policy: null, effectivePolicy: 'auto',
  policyWritable: true, route: 'auto-merge', autoMergeRowId: null, readyAt: minutesAgo(9), mergeAt: null, notes: null, uatNotes: null, liveBatch: null, ...over,
});
const batch = (name: string, status: string, issues: string[], over: object = {}) => ({
  name: `uat/${name}`, status, baseSha: 'a41c9e2ffff', createdAt: minutesAgo(20), updatedAt: minutesAgo(12),
  members: issues.map((issueId, index) => ({ issueId, title: titleOf(issueId), branch: `feature/${issueId.toLowerCase()}`, mergeOrder: index + 1, acceptanceCriteria: [{ title: 'The list shows the date', status: 'pending' }] })),
  heldOut: [], resolutions: [], versionSyncConfigured: false, shipStatus: null, statusReason: null, voidedBy: null, stack: { status: 'absent', frontendUrl: 'https://uat.example' }, ...over,
});
const train = (projectKey: string, over: object) => ({
  projectKey, projectName: projectKey, repo: `acme/${projectKey}`, forge: 'github', polyrepo: null, manualMerge: null, enabled: true, override: null, mode: 'auto', cooldownMinutes: 5, window: null,
  notices: [], strikes: [], recent: [], batches: [], cars: [], ...over,
});
const BOARD = {
  masterEnabled: true,
  projects: [
    train('overdeck', {
      cars: [car(READY, 'ready'), car('PAN-111', 'cooldown', { mergeAt: minutesAgo(-4) }), car('PAN-112', 'failed'), car('PAN-113', 'ready', { autoMergeCancelled: { by: 'operator', at: minutesAgo(3) } })],
      batches: [batch('overdeck-otter-1', 'ready', ['PAN-102', 'PAN-114'])],
      strikes: [{ issueId: 'PAN-115', title: titleOf('PAN-115'), branch: 'strike/pan-115', prNumber: 915, prUrl: pull('overdeck', 915), state: 'ready', route: 'auto-merge', reviewSummary: null, notes: null, mergeAt: null, step: null, blockers: [] }],
    }),
    train('web', { cars: [car('PAN-119', 'blocked')], batches: [batch('web-heron-2', 'promoted', ['PAN-116'], { versionSyncConfigured: true })] }),
    train('docs', { mode: 'hold', cars: [car('PAN-117', 'held', { route: 'batch', effectivePolicy: 'hold' }), car('PAN-118', 'held', { route: 'batch', effectivePolicy: 'hold' })], batches: [batch('docs-crane-3', 'failed', ['PAN-117', 'PAN-118'])] }),
  ],
};
const DOWN = {
  exists: true, frontendUrl: 'https://feature-pan-103.example', stackHealth: { healthy: false, reasons: ['api unhealthy: connection refused'], lastObserved: minutesAgo(1) },
  containers: { postgres: { running: true, uptime: '2m', status: 'running', health: 'healthy', ports: [5432] }, api: { running: true, uptime: '42s', status: 'running', health: 'unhealthy', ports: [8080] } },
};
const UAT_CONTEXT = {
  acceptanceCriteria: [{ id: 'a.ac1', title: 'The list is sorted by name', status: 'pending', itemId: 'a', itemTitle: 'Sort the list' }],
  deliverables: [{ id: 'a', title: 'A sorted list', status: 'completed', action: 'Sort by name, without regard to upper case.' }],
  changedFiles: [{ path: 'src/dashboard/frontend/src/components/projects/ProjectList.tsx', status: 'M', additions: 42, deletions: 3 }],
};

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

/** Everything that the page changes: "METHOD /path {body}". */
async function open(page: Page, address: string, width: number, issues: SeededIssue[] = []): Promise<string[]> {
  const sent: string[] = [];
  let trainOn = true;
  const rules: Record<string, boolean> = { [READY]: true, 'PAN-102': false };
  await seedIssuePlaces(page, { issues, theme: width === 390 ? 'dark' : 'light' });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [PROJECT, { key: 'web', name: 'web', path: '/home/dev/web', githubRepo: 'acme/web', issuePrefixes: ['WEB'], linearTeam: 'WEB' }] }));
  await page.route(`**/api/workspaces/${READY}`, (route) => route.fulfill({ json: DOWN }));
  await page.route('**/api/workspaces/*/uat-context', (route) => route.fulfill({ json: UAT_CONTEXT }));
  await page.context().route('https://uat.example/**', (route) => route.fulfill({ contentType: 'text/html', body: 'the app' }));
  await page.route(/\/api\/(merge-train\/|issues\/[^/]+\/(merge|forge-approve|forge-merge)$|workspaces\/[^/]+\/rebuild-stack$|projects\/[^/]+\/merge-train$)/, (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const answers = (json: unknown) => route.fulfill({ json });
    if (request.method() === 'GET') {
      if (pathname.endsWith('/board')) return answers({ ...BOARD, masterEnabled: trainOn });
      if (pathname.endsWith('/config')) return answers({ merge_train_enabled: trainOn });
      if (pathname.endsWith('/auto-merge')) return answers({ issues: Object.entries(rules).map(([issueId, autoMerge]) => ({ issueId, autoMerge })) });
      if (pathname.endsWith('/merge-backend')) return answers({ available: true, mode: 'gh-cli', detail: 'ok' });
      return route.fallback();
    }
    const body = request.postData() ? request.postDataJSON() as Record<string, unknown> : {};
    sent.push(`${request.method()} ${pathname}${Object.keys(body).length ? ` ${JSON.stringify(body)}` : ''}`);
    if (pathname.endsWith('/config')) { trainOn = body['merge_train_enabled'] === true; return answers({ merge_train_enabled: trainOn }); }
    if (pathname.includes('/policy/')) { rules[pathname.split('/').pop()!] = body['policy'] === 'auto'; return answers({ effectivePolicy: body['policy'] }); }
    if (pathname.endsWith('/merge-next')) return answers({ outcomes: [{ issueId: body['issueId'], result: 'merged' }] });
    if (pathname.endsWith('/assemble')) return answers({ projects: [{ result: { action: 'assembled' } }] });
    if (pathname.endsWith('/promote')) return answers({ mergeSha: 'b1', members: ['PAN-102', 'PAN-114'] });
    if (pathname.endsWith('/stack')) return answers({ frontendUrl: 'https://uat.example/', evicted: [] });
    if (pathname.endsWith('/ship')) return answers({ status: 'passed' });
    return answers({ success: true, results: [] });
  });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-component="work-merge"]')).toBeVisible({ timeout: 30_000 });
  return sent;
}

const work = (page: Page) => page.locator('[data-component="work-merge"]');
const part = (page: Page, name: string) => work(page).getByRole('region', { name });
const drawer = (page: Page) => page.getByTestId('issue-drawer');
const question = (page: Page, name: string | RegExp) => page.getByRole('alertdialog', { name });
const toast = (page: Page, text: string) => page.locator('[data-sonner-toast]').filter({ hasText: text });

/** After every movement has ended. */
async function picture(page: Page, name: string, width: number): Promise<void> {
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((one) => one.effect?.getTiming().iterations !== Infinity).map((one) => one.finished)));
  await page.screenshot({ path: path.join(PICTURES, `${name}-${width}.png`), animations: 'disabled' });
}

/** Nothing scrolls sideways, no button or heading is cut, and all of them stand inside of the box. */
async function fits(box: Locator): Promise<void> {
  const problems = await box.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect();
    const wide = [document.documentElement, element].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => `${node.tagName} scrolls sideways`);
    const cut = [...element.querySelectorAll<HTMLElement>('button, a, h2, h3, p, input')].filter((node) => node.checkVisibility()).flatMap((node) => {
      const at = node.getBoundingClientRect();
      const own = getComputedStyle(node);
      const ellipsis = own.textOverflow === 'ellipsis';
      const outside = at.right > right + 1 || at.left < left - 1;
      return outside || (!ellipsis && own.display !== 'inline' && node.scrollWidth > node.clientWidth + 1) ? [`cut: ${node.textContent!.trim().slice(0, 50)}`] : [];
    });
    return [...wide, ...cut];
  });
  expect(problems).toEqual([]);
}

/**
 * Waits for exactly these requests, in this order, and then removes them from the list. A look reads a copy: a look that
 * takes entries away loses the first of two requests when it falls between them (PAN-8343).
 */
async function sends(sent: string[], ...expected: unknown[]): Promise<void> {
  await expect.poll(() => [...sent]).toEqual(expected);
  sent.splice(0, expected.length);
}

/** Presses, reads the question, cancels it, and presses again: only the confirmation sends something. */
async function asks(page: Page, sent: string[], press: () => Promise<void>, name: string, yes: string, expected: string, look?: () => Promise<void>): Promise<void> {
  const before = sent.length;
  await press();
  await expect(question(page, name)).toBeVisible();
  await look?.();
  await question(page, name).getByRole('button', { name: 'Cancel' }).click();
  await expect(question(page, name)).toHaveCount(0);
  expect(sent).toHaveLength(before);
  await press();
  const confirmed = question(page, name).getByRole('button', { name: yes, exact: true });
  if (yes.startsWith('Force')) {
    await expect(confirmed, 'the word comes first').toBeDisabled();
    await question(page, name).getByLabel('Confirmation text').fill(yes);
  }
  await confirmed.click();
  await expect.poll(() => sent.slice(before)).toEqual([expected]);
}

for (const width of WIDTHS) {
  test(`at ${width} px: the old address, the parts in order, and nothing is cut`, async ({ page }) => {
    await open(page, `/awaiting-merge?issue=${READY}`, width);
    await expect(drawer(page)).toHaveAccessibleName(`Issue ${READY}`);
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(`/work/merge?issue=${READY}`);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await expect(page.getByTestId('work-tab-merge')).toHaveAttribute('aria-selected', 'true');
    await expect(work(page).getByRole('heading', { level: 2 })).toHaveText([/^Ready to merge1$/, /^Merge train$/, /^Blocked1$/, /^Merge policy/, /^Not ready, merge anyway\d+$/]);
    await expect(work(page).getByTestId('merge-train-project-overdeck')).toBeVisible();
    await expect(work(page).getByRole('button', { name: 'Rebuild to UAT' })).toBeVisible();
    await part(page, 'Not ready, merge anyway').getByRole('button', { name: /^Not ready, merge anyway/ }).click();
    await fits(work(page));
    await picture(page, 'page', width);
    // The whole page in one picture.
    const height = await work(page).evaluate((element) => element.scrollHeight);
    await page.setViewportSize({ width, height: height + 260 });
    await picture(page, 'page-whole', width);
  });

  test(`at ${width} px: a ready issue is tried, read, held and merged`, async ({ page }) => {
    const sent = await open(page, '/work/merge', width, [TWO_PULL_REQUESTS]);
    const row = page.getByTestId(`merge-row-${READY}`);
    await expect(page.getByTestId(`merge-pr-link-${READY}`)).toHaveAttribute('href', pull('overdeck', 903));
    await row.getByRole('button', { name: 'Rebuild to UAT' }).click();
    await sends(sent, `POST /api/workspaces/${READY}/rebuild-stack`);
    await expect(row.getByRole('button', { name: /Auto/ })).toHaveAttribute('aria-pressed', 'true');
    await row.getByRole('button', { name: /Hold/ }).click();
    await sends(sent, `POST /api/merge-train/policy/${READY} {"policy":"hold"}`);
    await expect(row.getByRole('button', { name: /Hold/ })).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId(`merge-uat-toggle-${READY}`).click();
    await expect(row.getByText('The list is sorted by name')).toBeVisible();
    await expect(row.getByText('+42')).toBeVisible();
    await fits(work(page));
    await picture(page, 'what-to-test', width);

    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
    // PAN-8036: an issue with two pull requests names both.
    const asked = question(page, `Merge the 2 pull requests of ${READY}?`);
    await asks(page, sent, () => page.getByTestId(`merge-btn-${READY}`).click(), `Merge the 2 pull requests of ${READY}?`, 'Merge 2 pull requests', `POST /api/issues/${READY}/merge`, async () => {
      await expect(asked).toContainText('overdeck #903');
      await expect(asked).toContainText('web #77');
      await fits(asked);
      await picture(page, 'question-two-pull-requests', width);
    });
    await expect(toast(page, `The merge of ${READY} has started.`)).toBeVisible();
  });

  test(`at ${width} px: the merge train and its batches`, async ({ page, context }) => {
    const sent = await open(page, '/work/merge', width);
    const overdeck = page.getByTestId('merge-train-project-overdeck');
    const press = (target: Locator) => () => target.click();
    await asks(page, sent, press(page.getByTestId(`car-merge-${READY}`)), `Merge ${READY} to main?`, `Merge ${READY} to main`, `POST /api/merge-train/merge-next {"n":1,"project":"overdeck","issueId":"${READY}"}`);
    await asks(page, sent, press(page.getByTestId('car-retry-PAN-112')), 'Retry the merge of PAN-112?', 'Retry merge of PAN-112', 'POST /api/issues/PAN-112/merge');
    await asks(page, sent, press(page.getByTestId('strike-merge-PAN-115')), 'Merge strike PAN-115 to main?', 'Merge PAN-115 to main', 'POST /api/merge-train/strikes/PAN-115/merge');
    await asks(page, sent, press(overdeck.getByRole('button', { name: 'Rebuild', exact: true })), 'Rebuild overdeck-otter-1 from current main?', 'Rebuild batch', 'POST /api/merge-train/assemble {"project":"overdeck"}');
    await asks(page, sent, press(page.getByTestId('merge-train-retry-assembly-docs')), 'Retry batch assembly for docs?', 'Retry batch assembly', 'POST /api/merge-train/assemble {"project":"docs"}');
    await asks(page, sent, async () => {
      await page.getByTestId('batch-member-PAN-102').click();
      await page.getByRole('menuitem', { name: /Merge alone/ }).click();
    }, 'Merge PAN-102 alone?', 'Merge PAN-102 alone', 'POST /api/merge-train/merge-next {"n":1,"project":"overdeck","issueId":"PAN-102"}');
    const app = context.waitForEvent('page');
    await asks(page, sent, press(overdeck.getByRole('button', { name: /Start & open/ })), 'Start a live UAT stack for overdeck-otter-1?', 'Start & open', 'POST /api/merge-train/generations/overdeck-otter-1/stack');
    await (await app).close();
    sent.splice(0);

    await page.getByTestId('car-cancel-PAN-111').click();
    await page.getByTestId('auto-merge-reschedule-PAN-113').click();
    await sends(sent, 'DELETE /api/merge-train/auto-merge/PAN-111', 'POST /api/merge-train/auto-merge/schedule {"issueId":"PAN-113","kind":"feature"}');

    await page.getByTestId('batch-merge-overdeck-otter-1').click();
    await expect(page.getByTestId('batch-merge-confirm-overdeck-otter-1')).toContainText('PAN-102, PAN-114');
    expect(sent).toEqual([]);
    await fits(work(page));
    await page.getByTestId('batch-merge-confirm-overdeck-otter-1').scrollIntoViewIfNeeded();
    await picture(page, 'merge-train', width);
    await page.getByTestId('batch-merge-confirm-submit-overdeck-otter-1').click();
    await sends(sent, 'POST /api/merge-train/generations/overdeck-otter-1/promote');

    const web = page.getByTestId('merge-train-project-web');
    await web.getByRole('button', { name: 'Ship version' }).click();
    await web.getByRole('textbox').fill('48.8.0');
    await asks(page, sent, press(web.getByRole('button', { name: 'Continue to ship' })), 'Ship version 48.8.0 for web-heron-2?', 'Ship version 48.8.0', 'POST /api/merge-train/generations/web-heron-2/ship {"version":"48.8.0"}');
    sent.splice(0);

    await page.getByTestId('merge-train-switch-web').click();
    await sends(sent, expect.any(String));
    await work(page).getByRole('switch', { name: 'Merge train', exact: true }).click();
    await sends(sent, 'POST /api/merge-train/config {"merge_train_enabled":false}');
    await expect(work(page).getByRole('switch', { name: 'Merge train', exact: true })).toHaveAttribute('aria-checked', 'false');
  });

  test(`at ${width} px: both force questions, from the row and from Danger in the drawer`, async ({ page }) => {
    const sent = await open(page, '/work/merge', width);
    await part(page, 'Not ready, merge anyway').getByRole('button', { name: /^Not ready, merge anyway/ }).click();
    const row = page.getByTestId(`merge-force-${RED}`);
    const texts: string[] = [];
    const kinds = [
      { button: 'Force approve…', title: `Force approve ${RED}?`, yes: 'Force approve', url: `POST /api/issues/${RED}/forge-approve`, said: `${RED} is approved.`, name: 'force-approve' },
      { button: 'Force merge…', title: `Force merge ${RED}?`, yes: 'Force merge', url: `POST /api/issues/${RED}/forge-merge`, said: `The forced merge of ${RED} has started.`, name: 'force-merge' },
    ];
    for (const { button, title, yes, url, said, name } of kinds) {
      await asks(page, sent, () => row.getByRole('button', { name: button }).click(), title, yes, url, async () => {
        texts.push(await question(page, title).innerText());
        await expect(question(page, title)).toContainText('#904 on GitHub');
        await expect(question(page, title)).toContainText('It skips');
        await fits(question(page, title));
        await picture(page, `question-${name}`, width);
      });
      await expect(toast(page, said)).toBeVisible();
      // On a narrow page it stands over the buttons of the next question for as long as the pointer is on it.
      await page.mouse.move(2, 2);
      await expect(toast(page, said)).toHaveCount(0);
      await expect(row.getByRole('button', { name: button })).toBeEnabled();
    }

    await page.getByTestId(`merge-blocked-${RED}`).getByRole('link', { name: titleOf(RED) }).click();
    await expect(drawer(page)).toHaveAccessibleName(`Issue ${RED}`);
    for (const [index, { title, yes, url, said, name }] of kinds.entries()) {
      await asks(page, sent, async () => {
        await drawer(page).getByRole('button', { name: 'Issue actions' }).click();
        await page.getByRole('menuitem', { name: 'Danger' }).click();
        const item = page.getByTestId(name);
        await item.scrollIntoViewIfNeeded();
        await expect(page.getByTestId('force-merge')).toBeInViewport({ ratio: 0.99 });
        if (index === 0 && sent.length === 2) await picture(page, 'drawer-danger', width);
        await item.click();
      }, title, yes, url, async () => {
        expect(await question(page, title).innerText(), 'the same question as in the row').toBe(texts[index]);
        await picture(page, `drawer-question-${name}`, width);
      });
      await expect(toast(page, said)).toBeVisible();
      await page.mouse.move(2, 2);
      await expect(toast(page, said)).toHaveCount(0);
    }
  });

  test(`at ${width} px: the merge rule in the list and in Overview, and the card of a number`, async ({ page }) => {
    const sent = await open(page, '/work/merge', width);
    const policy = part(page, 'Merge policy');
    const row = policy.locator(`li[data-issue-id="${RED}"]`);
    await row.scrollIntoViewIfNeeded();
    if (width === 1440) {
      await row.getByRole('link', { name: RED, exact: true }).hover();
      await expect(page.locator('[data-component="issue-peek"]')).toContainText(titleOf(RED));
      await picture(page, 'policy-card', width);
      await page.mouse.move(2, 2);
      await expect(page.locator('[data-component="issue-peek"]')).toHaveCount(0);
    }
    await row.getByRole('button', { name: /Hold/ }).click();
    await sends(sent, `POST /api/merge-train/policy/${RED} {"policy":"hold"}`);

    await row.getByRole('link', { name: RED, exact: true }).click();
    await expect(drawer(page)).toHaveAccessibleName(`Issue ${RED}`);
    await drawer(page).getByRole('tab', { name: 'Overview' }).click();
    const rule = drawer(page).getByTestId('drawer-details-when-it-merges');
    await rule.scrollIntoViewIfNeeded();
    await expect(rule.getByRole('button', { name: /Hold/ })).toHaveAttribute('aria-pressed', 'true');
    await picture(page, 'drawer-when-it-merges', width);
    await rule.getByRole('button', { name: /Auto/ }).click();
    await sends(sent, `POST /api/merge-train/policy/${RED} {"policy":"auto"}`);
    await expect(rule.getByRole('button', { name: /Auto/ })).toHaveAttribute('aria-pressed', 'true');

    // The drawer closes, and the row that opened it is where it was.
    const before = await work(page).evaluate((element) => element.scrollTop);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-issue-id]')?.getAttribute('data-issue-id'))).toBe(RED);
    expect(await work(page).evaluate((element) => element.scrollTop), 'the page stays where it was').toBe(before);
    await expect(row).toBeInViewport();
  });
}

test('neither a held Enter nor two quick ones answer a question that merges, approves or throws work away', async ({ page }) => {
  const sent = await open(page, '/work/merge', 1440);
  await part(page, 'Not ready, merge anyway').getByRole('button', { name: /^Not ready, merge anyway/ }).click();
  const force = page.getByTestId(`merge-force-${RED}`);
  const batchOf = (project: string) => page.getByTestId(`merge-train-project-${project}`);
  const holds = async (button: Locator, name: string) => {
    await button.focus();
    // `down` of a key that is down is its repeat.
    for (let i = 0; i < 12; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(40); }
    await page.keyboard.up('Enter');
    await expect(question(page, name).getByRole('button', { name: 'Cancel' }), name).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(question(page, name)).toHaveCount(0);
    await expect(button, 'the focus goes back').toBeFocused();
    expect(sent, name).toEqual([]);
  };
  await holds(page.getByTestId(`merge-btn-${READY}`), `Merge ${READY} to main?`);
  await holds(page.getByTestId(`car-merge-${READY}`), `Merge ${READY} to main?`);
  await holds(page.getByTestId('car-retry-PAN-112'), 'Retry the merge of PAN-112?');
  await holds(page.getByTestId('strike-merge-PAN-115'), 'Merge strike PAN-115 to main?');
  await holds(batchOf('overdeck').getByRole('button', { name: 'Rebuild', exact: true }), 'Rebuild overdeck-otter-1 from current main?');
  await holds(force.getByRole('button', { name: 'Force approve…' }), `Force approve ${RED}?`);
  await holds(force.getByRole('button', { name: 'Force merge…' }), `Force merge ${RED}?`);

  await page.getByTestId(`merge-row-${READY}`).getByRole('link', { name: titleOf(READY) }).click();
  await holds(drawer(page).getByRole('button', { name: 'Merge to main', exact: true }), `Merge ${READY} to main?`);
});

test('the project and the search of Work narrow the page, and a project of the train opens', async ({ page }) => {
  await open(page, '/work/merge', 1440);
  await page.getByTestId('work-project').selectOption('web');
  await expect(work(page).getByText('Nothing that is ready to merge matches the filter.')).toBeVisible();
  await expect(page.getByTestId('merge-train-project-web')).toBeVisible();
  await expect(page.getByTestId('merge-train-project-overdeck')).toHaveCount(0);
  await page.getByTestId('work-project').selectOption('overdeck');
  await page.getByTestId('work-search').fill(RED);
  await expect(part(page, 'Merge policy').getByRole('listitem')).toHaveCount(1);
  await expect(work(page).getByText('The search does not narrow the merge train.')).toBeVisible();
  await picture(page, 'filtered', 1440);
  await page.getByTestId('merge-train-project-name-overdeck').click();
  await expect(page).toHaveURL(/\/command-deck\/overdeck$/);
});
