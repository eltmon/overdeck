/**
 * The project Home header band in a real browser (PAN-6898 WI-9b). Vitest
 * applies no module CSS, so colour and layout are proven here: a failing CI run
 * and release show the failure colour, the band never overflows at any pane
 * width from 300 to 1300 px, and More holds what a narrow tool row hides.
 *
 * Runs against an isolated dashboard; `npm run build` first.
 */
import { expect, test, type Locator } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, openSeededHome } from './fixtures/project-home.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint by 15 px.
test.use({ viewport: { width: 1440, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const colorOf = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).color);

/** The computed colour of a token, read from a probe inside the metadata line. */
const tokenColor = (line: Locator, token: string) => line.evaluate((el, value) => {
  const probe = document.createElement('span');
  probe.style.color = `var(${value})`;
  el.append(probe);
  const { color } = getComputedStyle(probe);
  probe.remove();
  return color;
}, token);

for (const theme of ['light', 'dark'] as const) {
  test(`a failing CI run and a failed release show the failure colour (${theme})`, async ({ page }) => {
    await openSeededHome(page, dashboard.baseUrl, { theme, ci: 'failure', release: 'failure' });
    const line = page.getByTestId('home-meta-line');
    const failure = await tokenColor(line, '--destructive-foreground');
    expect(failure).not.toBe(await colorOf(line));
    expect(await colorOf(line.getByRole('link', { name: 'CI failing' }))).toBe(failure);
    expect(await colorOf(line.getByRole('button', { name: 'v0.97.0 release failed' }))).toBe(failure);
  });
}

test('a passing CI run keeps the line colour', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });
  const line = page.getByTestId('home-meta-line');
  expect(await colorOf(line.getByRole('link', { name: 'CI passing' }))).toBe(await colorOf(line));
});

for (const project of ['busy', 'quiet'] as const) {
  test(`the ${project} band fits every pane width from 300 to 1300 px`, async ({ page }) => {
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light', project });
    const problems = await page.evaluate((selector) => {
      const home = document.querySelector<HTMLElement>(selector)!;
      const band = home.querySelector('header')!;
      const toolbar = band.querySelector('[role="toolbar"]')!;
      const shown = (el: Element) => el.getClientRects().length > 0;

      // No editor is read without /ws/rpc, so a stand-in carries the longest editor name.
      const changes = toolbar.querySelector('[data-tool="changes"]')!;
      const editor = changes.cloneNode(true) as HTMLElement;
      editor.dataset.tool = 'editor';
      const wide = changes.querySelector('span span')!.className;
      editor.querySelector('span')!.innerHTML = `<span class="${wide}">Open in </span>VS Code Insiders`;
      toolbar.querySelector('[data-tool="browser"]')!.after(editor);

      const found: string[] = [];
      for (let width = 300; width <= 1300; width += 20) {
        home.style.width = `${width}px`;
        if (home.scrollWidth > home.clientWidth) found.push(`${width}: Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);
        const tools = [...toolbar.querySelectorAll('[data-tool]')].filter(shown);
        const tops = new Set(tools.map((tool) => Math.round(tool.getBoundingClientRect().top)));
        if (tops.size !== 1) found.push(`${width}: the tools sit on ${tops.size} rows`);
        const toolbarRight = toolbar.getBoundingClientRect().right + 0.5;
        for (const tool of tools) {
          if (tool.getBoundingClientRect().right > toolbarRight) found.push(`${width}: ${tool.getAttribute('data-tool')} ends outside the tool row`);
        }
        const bandRight = band.getBoundingClientRect().right + 0.5;
        for (const el of [...band.querySelectorAll('*')].filter(shown)) {
          if (el.getBoundingClientRect().right > bandRight) found.push(`${width}: <${el.tagName.toLowerCase()}> "${el.textContent?.slice(0, 40)}" ends outside the band`);
        }
      }
      return found;
    }, HOME);
    expect(problems).toEqual([]);
  });
}

test('More lists only what the row hides, takes focus and closes on Escape', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });
  const home = page.locator(HOME);
  const more = home.getByRole('button', { name: 'More', exact: true });
  const items = home.getByRole('menu', { name: 'More actions' }).getByRole('menuitem');

  await home.evaluate((el) => { el.style.width = '1000px'; });
  await more.click();
  await expect(items).toHaveText(['Main checkout', 'New workspace']);
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(items).toHaveCount(0);
  await expect(more).toBeFocused();

  await home.evaluate((el) => { el.style.width = '520px'; });
  await more.click();
  await expect(items).toHaveText(['Main checkout', 'New workspace', 'Browser']);
});

test('the no-project deck keeps Terminal and Browser on a 316 px pane', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', noProject: true });
  const home = page.locator(HOME);
  await home.evaluate((el) => { el.style.width = '316px'; });
  const tools = home.getByRole('toolbar', { name: 'Project tools' });
  await expect(tools.getByRole('button', { name: 'Terminal' })).toBeVisible();
  await expect(tools.getByRole('button', { name: 'Browser' })).toBeVisible();
  await expect(tools.getByRole('button', { name: 'More' })).toHaveCount(0);
});
