/**
 * PAN-7134: Blueprint in a real browser, on the ten pages of `fixtures/theme-pages.ts` and Simple mode.
 *
 * Text contrast against what is really painted behind it, menus that keep the page colors under the
 * navy top bar, focus rings, the choice in Settings, the meaning of the colors, and the terminal.
 * Runs against its own isolated dashboard, whose config.yaml selects Blueprint; `npm run build` first.
 */
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { DESIGN_LANGUAGES } from '@overdeck/contracts';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { installPainter, lowContrast } from './fixtures/paint.js';
import { setLook, SIMPLE_PAGES, startLookDashboard, THEME_PAGES, withLookPage, type Mode } from './fixtures/theme-pages.js';

const MODES = ['light', 'dark'] as const;
const PAGES = [...THEME_PAGES, ...SIMPLE_PAGES];

/**
 * Text below 4.5 to 1 that comes from a literal in the component and fails in Broadsheet too, which
 * a test below checks. A theme token cannot fix these. docs/design/pan-7134/comparison.md lists them.
 */
const LITERAL_COLORS: ReadonlyArray<{ page: string; selector: string; reason: string }> = [
  { page: 'conversation', selector: '[class*="messageTimestamp"]', reason: 'Drawn at a literal 30% of the muted color.' },
  { page: 'conversation', selector: '[class*="messageSeparator"]', reason: 'Drawn at a literal 30% of the muted color.' },
];

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startLookDashboard('blueprint'); });
test.afterAll(async () => { await dashboard?.stop(); });

/**
 * Opens a theme page once and runs the checks in each mode; `setLook` changes the mode, because a
 * page load takes seconds and CI has a time budget. Every page starts in the first mode.
 */
async function inBlueprint(browser: Browser, pageId: string, run: (page: Page, mode: Mode) => Promise<void>, modes: readonly Mode[] = MODES): Promise<void> {
  const themePage = PAGES.find(({ id }) => id === pageId)!;
  await withLookPage(browser, dashboard.baseUrl, themePage, modes[0]!, async (page) => {
    // The page has the theme from the server.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'blueprint');
    await installPainter(page);
    for (const mode of modes) {
      await setLook(page, 'blueprint', mode === 'dark');
      await run(page, mode);
    }
  });
}

/** The value of a token at the page root, painted. */
const token = (page: Page, name: string) => page.evaluate((prop) => window.__paint.over([getComputedStyle(document.documentElement).getPropertyValue(prop)]), name);
/** A color of an element, painted over nothing. */
const painted = (locator: Locator, property: string) => locator.evaluate((el, name) => window.__paint.over([getComputedStyle(el).getPropertyValue(name)]), property);

for (const { id, skip } of PAGES) {
  test(`every text on ${id} reaches 4.5 to 1`, async ({ browser }) => {
    await inBlueprint(browser, id, async (page, mode) => {
      const failures = await lowContrast(page, 'body', [...LITERAL_COLORS.map(({ selector }) => selector), ...(skip ? [skip] : [])]);
      expect(failures, `${mode}\n${failures.join('\n')}`).toEqual([]);
    });
  });
}

test('action buttons and solid signal buttons are readable in Blueprint, Ledger and Broadsheet', async ({ browser }) => {
  const ratioOf = (locator: Locator) => locator.evaluate((el) => {
    const { over, layers, ratio } = window.__paint;
    return ratio(over(layers(el)), over([...layers(el), getComputedStyle(el).color]));
  });
  const THEMES = ['blueprint', 'ledger', 'broadsheet'];
  for (const [id, label] of [['issue-ready', 'Merge to main'], ['issue-planned', 'Start work']] as const) {
    await inBlueprint(browser, id, async (page, mode) => {
      const button = page.getByRole('button', { name: label, exact: true });
      for (const theme of THEMES) {
        await setLook(page, theme, mode === 'dark');
        expect(await ratioOf(button), `${label}, ${theme} ${mode}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
  await inBlueprint(browser, 'simple-home', async (page, mode) => {
    for (const signal of ['destructive', 'success', 'warning', 'info']) {
      // The classes of the real buttons, such as Stop on the emergency-stop dialog.
      await page.evaluate((name) => {
        document.getElementById('solid')?.remove();
        document.body.insertAdjacentHTML('beforeend', `<button id="solid" class="bg-${name} text-${name}-foreground">Stop</button>`);
      }, signal);
      const button = page.locator('#solid');
      for (const theme of THEMES) {
        await setLook(page, theme, mode === 'dark');
        expect(await ratioOf(button), `${signal}, ${theme} ${mode}`).toBeGreaterThanOrEqual(4.5);
        expect(await painted(button, 'color'), `${signal}, ${theme} ${mode}: the ink`).toEqual(await token(page, `--${signal}-ink`));
      }
    }
  });
});

test('text utilities draw the text shade, fills keep their color, and hint text is readable', async ({ browser }) => {
  await inBlueprint(browser, 'simple-home', async (page, mode) => {
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', `<div id="probe">
      <b class="text-success"></b><b class="bg-success"></b><b class="text-primary-foreground"></b><input placeholder="Hint">
      <i class="chrome-control bg-chrome"><b class="text-primary"></b><b class="text-success"></b><b class="text-destructive"></b></i></div>`));
    const probe = page.locator('#probe');
    for (const theme of ['blueprint', 'ledger', 'broadsheet']) {
      await setLook(page, theme, mode === 'dark');
      const look = `${theme} ${mode}`;
      expect(await painted(probe.locator('> .text-success'), 'color'), look).toEqual(await token(page, '--success-foreground'));
      expect(await painted(probe.locator('.bg-success'), 'background-color'), look).toEqual(await token(page, '--success'));
      expect(await painted(probe.locator('.text-primary-foreground'), 'color'), look).toEqual(await token(page, '--primary-foreground'));
      const hint = await probe.locator('input').evaluate((el) => {
        const { color, opacity } = getComputedStyle(el, '::placeholder');
        return { color: window.__paint.over([color]), opacity };
      });
      expect(hint, look).toEqual({ color: await token(page, '--muted-foreground'), opacity: '1' });
      for (const [name, color] of [['primary', '--chrome-primary-ink'], ['success', '--chrome-success-foreground'], ['destructive', '--chrome-destructive-foreground']] as const) {
        const text = probe.locator(`.chrome-control .text-${name}`);
        expect(await painted(text, 'color'), `${name} in the header, ${look}`).toEqual(await token(page, color));
        const ratio = await text.evaluate((el) => window.__paint.ratio(window.__paint.over(window.__paint.layers(el)), window.__paint.over([getComputedStyle(el).color])));
        expect(ratio, `${name} in the header, ${look}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    await probe.evaluate((el) => el.remove());
  });
});

test('menus under the top bar keep the page colors', async ({ browser }) => {
  await inBlueprint(browser, 'work-board', async (page, mode) => {
    // The bar with every exception chip is wider than 1440 px.
    await page.setViewportSize({ width: 1920, height: 1000 });
    const menus = {
      'agents-menu-trigger': '[data-testid="agents-menu"]',
      'flywheel-needs-you-indicator': '[data-testid="needs-you-panel"]',
      'stopped-agents-pill': '[data-testid="stopped-agents-popover"]',
      'claude-account-chip': '[data-testid="claude-account-popover"]',
      'conversation-search-indexing-indicator': '[data-testid="conversation-search-indexing-popover"]',
      'system-health-pill': '[role="dialog"][aria-labelledby]',
      'topbar-tts-menu': '[data-testid="topbar-tts-popover"]',
    };
    for (const [trigger, menu] of Object.entries(menus)) {
      await page.getByTestId(trigger).click();
      await expect(page.locator(menu), `${trigger} opens its menu`).toBeVisible();
      const leaks = await page.locator(menu).evaluate((el) => {
        const page = getComputedStyle(document.documentElement);
        return ['--foreground', '--muted-foreground', '--background', '--card', '--border', '--primary']
          .flatMap((name) => [el, ...el.querySelectorAll('*')].some((node) => getComputedStyle(node).getPropertyValue(name) !== page.getPropertyValue(name)) ? [name] : []);
      });
      expect(leaks, `${trigger}: header tokens inside the menu`).toEqual([]);
      const color = await painted(page.locator(menu), 'color');
      expect([await token(page, '--foreground'), await token(page, '--muted-foreground')], `${trigger}: menu text`).toContainEqual(color);
      const failures = await lowContrast(page, menu, LITERAL_COLORS.map(({ selector }) => selector));
      expect(failures, `${trigger}, ${mode}\n${failures.join('\n')}`).toEqual([]);
      await page.keyboard.press('Escape');
      if (await page.locator(menu).isVisible()) await page.getByTestId(trigger).click();
      await expect(page.locator(menu)).toBeHidden();
    }
  });
});

test('focus rings reach 3 to 1 in the top bar, the left column and a dialog', async ({ browser }) => {
  /** Tabs from inside `region` until the focus leaves it; returns each ring that is missing or too faint. */
  const sweep = async (page: Page, region: string, first: Locator) => {
    const problems: string[] = [];
    let stops = 0;
    await first.focus();
    // A programmatic focus is not :focus-visible until a key is pressed.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    for (; stops < 60; stops += 1) {
      const stop = await page.evaluate((selector) => {
        const el = document.activeElement as HTMLElement | null;
        if (!el?.closest(selector)) return null;
        return { name: el.dataset.testid ?? el.getAttribute('aria-label') ?? el.textContent!.trim().slice(0, 30), best: window.__paint.ring(el) };
      }, region);
      if (!stop) break;
      if (stop.best < 3) problems.push(`${stop.name}: ${stop.best.toFixed(2)}`);
      await page.keyboard.press('Tab');
    }
    expect(stops, `${region} has focus stops`).toBeGreaterThan(1);
    return problems;
  };
  await inBlueprint(browser, 'project-home', async (page, mode) => {
    expect(await sweep(page, '[data-testid="topbar"]', page.getByTestId('topbar-brand')), `top bar, ${mode}`).toEqual([]);
    expect(await sweep(page, '[data-testid="left-nav"]', page.getByTestId('left-nav-project-home')), `left column, ${mode}`).toEqual([]);
    expect(await sweep(page, '[data-testid="left-column-footer"]', page.getByTestId('sidebar-settings-pinned')), `left column footer, ${mode}`).toEqual([]);
  });
  await inBlueprint(browser, 'work-board', async (page, mode) => {
    await page.getByTestId('topbar-resume-offer').click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Later', exact: true }) });
    await expect(dialog).toBeVisible();
    const problems: string[] = [];
    for (const button of await dialog.getByRole('button').all()) {
      await button.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(button).toBeFocused();
      const ring = await button.evaluate((el) => window.__paint.ring(el));
      if (ring < 3) problems.push(`${await button.textContent()}: ${ring.toFixed(2)}`);
    }
    expect(problems, `dialog, ${mode}`).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});

test('colors keep their meaning', async ({ browser }) => {
  await inBlueprint(browser, 'work-board', async (page) => {
    const accent = page.locator('[data-testid="issue-card-PAN-201"] > div:first-child');
    expect(await painted(accent, 'background-color'), 'a running card is blue').toEqual(await token(page, '--activity'));
    expect(await painted(page.locator('[data-testid="kanban-column-done"] > div:first-child'), 'border-top-color'), 'Done is green').toEqual(await token(page, '--success'));
    expect(await token(page, '--activity')).not.toEqual(await token(page, '--primary'));
  });
  await inBlueprint(browser, 'conversations', async (page) => {
    const row = page.locator('[data-conversation-name="exp3"]');
    const mint = await token(page, '--selection');
    expect(await painted(row, 'background-color'), 'the selected row is mint').toEqual(mint);
    expect(await row.evaluate((el) => getComputedStyle(el).boxShadow), 'with a 3 px rail').toMatch(/ 3px 0px 0px 0px inset$/);
    await row.hover();
    expect(await painted(row, 'background-color'), 'and stays mint under the pointer').toEqual(mint);
    const done = page.locator('[data-conversation-name="expB"] [class*="badge"]').first();
    expect(await painted(done, 'color'), 'a done badge is green').toEqual(await token(page, '--success-foreground'));
    expect(await painted(page.getByTestId('left-column'), 'background-color'), 'the left column').toEqual(await token(page, '--nav'));
  });
  await inBlueprint(browser, 'phone-home', async (page) => {
    expect(await painted(page.locator('[data-component="mobile-app"] header'), 'background-color'), 'the phone header is navy').toEqual(await token(page, '--chrome-phone'));
    expect(await painted(page.locator('header [data-component="overdeck-lockup"] > span'), 'color'), 'with a white wordmark').toEqual([255, 255, 255]);
  });
});

for (const mode of MODES) {
  // The terminal takes its mode from the app, so each mode has its own page.
  test(`a terminal has the Blueprint palette in ${mode}`, async ({ browser }) => {
    await inBlueprint(browser, 'conversation', async (page) => {
      await page.getByRole('button', { name: 'Terminal', exact: true }).or(page.getByRole('tab', { name: 'Terminal', exact: true })).first().click();
      const host = page.locator('.xterm-host').first();
      await expect(host).toBeVisible();
      const expected = DESIGN_LANGUAGES.blueprint.terminal[mode].background;
      expect(await painted(host, 'background-color')).toEqual([1, 3, 5].map((i) => Number.parseInt(expected.slice(i, i + 2), 16)));
    }, [mode]);
  });
}

test('the listed literal colors are as faint in Broadsheet, so they are no Blueprint defect', async ({ browser }) => {
  for (const id of new Set(LITERAL_COLORS.map(({ page }) => page))) {
    await inBlueprint(browser, id, async (page) => {
      await setLook(page, 'broadsheet', false);
      for (const { selector, reason } of LITERAL_COLORS.filter((entry) => entry.page === id)) {
        expect(await lowContrast(page, selector, []), `${selector} now reaches 4.5 to 1 in Broadsheet: remove it from LITERAL_COLORS (${reason})`).not.toEqual([]);
      }
    }, ['light']);
  }
});

test('choosing Blueprint in Settings applies at once and survives a reload without a flash', async ({ browser }) => {
  const settings = THEME_PAGES.find(({ id }) => id === 'settings')!;
  await withLookPage(browser, dashboard.baseUrl, settings, 'light', async (page) => {
    const html = page.locator('html');
    const puts: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/settings/design-language') puts.push(request.postDataJSON());
    });
    await page.evaluate(() => { document.documentElement.dataset.sameDocument = 'yes'; });
    await page.getByTestId('theme-card-broadsheet').click();
    await expect(html).toHaveAttribute('data-theme', 'broadsheet');
    await page.getByTestId('theme-card-blueprint').click();
    await expect(html).toHaveAttribute('data-theme', 'blueprint');
    await expect(html).toHaveAttribute('data-same-document', 'yes');
    expect(puts).toEqual([{ theme: 'broadsheet' }, { theme: 'blueprint' }]);

    await page.addInitScript(() => {
      const record = { seen: [] as string[], atBoot: '' };
      Object.assign(window, { themeRecord: record });
      new MutationObserver(() => {
        const now = document.documentElement?.dataset.theme ?? '';
        if (now && record.seen.at(-1) !== now) record.seen.push(now);
        // React replaces the boot shell when it mounts.
        if (document.getElementById('pan-boot')) record.atBoot ||= now;
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-theme'] });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('nav[aria-label="Settings sections"]')).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => (window as unknown as { themeRecord: unknown }).themeRecord)).toEqual({ seen: ['blueprint'], atBoot: 'blueprint' });
  });
});
