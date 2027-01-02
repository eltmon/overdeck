/** Both shortcuts, on the built dashboard with no operator data or live tracker calls. */
import { expect, test } from '@playwright/test';
import { DESIGN_LANGUAGE_IDS } from '../../../../packages/contracts/src/design-language';
import { setLook, startLookDashboard, THEME_PAGES, withLookPage } from './fixtures/theme-pages';

const closed = {
  id: 'old', identifier: 'PAN-8039', title: 'Check the checkout mockup', status: 'Completed', state: 'done',
  stateType: 'completed', source: 'github', url: 'https://github.com/example/atlas/issues/8039', priority: 0, labels: [],
};
const open = { ...closed, id: 'new', identifier: 'PAN-8001', title: 'Check the cart mockup',
  status: 'Todo', state: 'todo', stateType: 'unstarted', url: 'https://github.com/example/atlas/issues/8001' };
const conversations = Array.from({ length: 20 }, (_, i) => ({
  conversationId: 'review-' + i, sessionId: 'session-' + i, title: i === 1
    ? 'Mobile mockup with an extremely long title and a path ' + 'screens/'.repeat(15)
    : i === 19 ? 'A better mockup' : 'Review the checkout mockup ' + i,
  projectId: '', projectKey: 'Atlas', harness: 'codex', archived: i >= 2, startedBy: i % 2 ? 'agent' : 'operator',
  matchTier: 'title', hitCount: 1, role: 'user', ts: '2026-12-22T14:00:00Z', byteOffset: null,
  excerptSegments: [{ text: 'Can we keep the total visible?', match: false }], rank: i,
}));

test('search selection, title clicks, tracker links and failure in every look', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const server = await startLookDashboard();
  try {
    await withLookPage(browser, server.baseUrl, THEME_PAGES[0]!, 'light', async page => {
      let failures = 0;
      let expansions = 0;
      let failOnReturn = false;
      let delayedResults: Promise<void>;
      await page.route('**/api/issues?cycle=all&includeCompleted=true*', route => route.fulfill({ json: [closed, open] }));
      await page.route('**/api/palette/search?*', async route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get('q') === 'offline') {
          failures++;
          return route.abort();
        }
        const noKey = params.get('q') === 'checkou';
        if (noKey || params.get('q') === 'checkout') {
          await delayedResults;
          return route.fulfill({ json: {
            conversations: conversations.slice(0, 3),
            conversationCoverage: { text: 'Not fully searched: Codex (still being indexed).' },
            conversationSemantic: noKey ? { state: 'off', reason: 'no-key' } : { state: 'dropped', reason: 'timed-out' },
          } });
        }
        const rows = params.get('q') === 'mockup' ? conversations : [];
        if (failOnReturn && rows.length) return route.fulfill({ status: 503 });
        const limit = Number(params.get('limit'));
        if (limit === 50 && rows.length && ++expansions === 1) return route.fulfill({ status: 503 });
        return route.fulfill({ json: {
          conversations: rows.slice(0, limit), conversationsTotal: rows.length, conversationsHasMore: rows.length > limit,
        } });
      });
      await page.context().route(closed.url, route => route.fulfill({ body: 'Tracker' }));
      const dialog = page.getByRole('dialog', { name: 'Search' });
      const input = dialog.locator('[cmdk-input]');
      const selected = dialog.locator('[cmdk-item][aria-selected=true]');
      const path = new URL(page.url()).pathname;
      for (const width of [1440, 390]) {
        expansions = 0;
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.keyboard.press('Control+k');
        await expect(input).toBeFocused();
        await expect(input).toHaveAttribute('placeholder', 'Search Overdeck');
        await expect(selected).toContainText('New conversation');
        await input.press('ArrowDown');
        await expect(selected).toContainText('New issue');
        await expect(selected.locator('svg').last()).toBeVisible();
        if (width === 1440) await page.setViewportSize({ width, height: 640 });
        const setup = dialog.getByRole('button', { name: 'Set it up' });
        for (const query of width === 1440 ? ['checkout', 'checkou'] : ['checkou']) {
          let releaseResults!: () => void;
          delayedResults = new Promise<void>(resolve => { releaseResults = resolve; });
          await input.fill(query);
          await expect(selected).toHaveAttribute('data-value', 'issue-PAN-8039');
          await expect(dialog.getByText('Searching conversations & memory…')).toBeVisible();
          await expect(setup).toHaveCount(0);
          releaseResults();
          await expect(query === 'checkout' ? dialog.getByTestId('palette-semantic-notice') : setup).toBeVisible();
          await expect(dialog.getByTestId('palette-coverage-notice')).toBeVisible();
          await expect(selected).toHaveAttribute('data-value', 'issue-PAN-8039');
          await expect(selected).toBeInViewport({ ratio: 0.99 });
        }
        await dialog.getByLabel('More places to search').press('Tab');
        await expect(setup).toBeFocused();
        await setup.press('ArrowUp');
        await expect(selected).toHaveAttribute('data-value', 'issue-PAN-8039');
        await dialog.screenshot({ path: info.outputPath('setup-' + width + '.png') });
        if (width === 1440) await page.setViewportSize({ width, height: 900 });
        await input.fill('mockup');
        const conversationsButton = dialog.getByRole('button', { name: 'Conversations', exact: true });
        await conversationsButton.press('Enter');
        await expect(input).toBeFocused();
        await expect(dialog.getByText(conversations[0]!.title)).toBeInViewport();
        await input.press('ArrowDown');
        await expect(selected).toContainText('Mobile mockup');
        for (const theme of DESIGN_LANGUAGE_IDS) {
          for (const dark of [false, true]) {
            await setLook(page, theme, dark);
            await page.evaluate(() => document.fonts.ready);
            const layout = await selected.evaluate(row => {
              const panel = row.closest('[role=dialog]')!;
              return {
                fits: panel.scrollWidth <= panel.clientWidth && row.scrollWidth <= row.clientWidth,
                fill: getComputedStyle(row).backgroundColor,
                surface: getComputedStyle(panel).backgroundColor,
                mark: getComputedStyle(row.querySelector('.match-mark')!).backgroundColor,
              };
            });
            expect(layout.fits, theme).toBe(true);
            expect(layout.fill).not.toBe(layout.surface);
            expect(layout.fill).not.toBe('rgba(0, 0, 0, 0)');
            expect(layout.mark).not.toBe('rgba(0, 0, 0, 0)');
            await dialog.screenshot({ path: info.outputPath(theme + (dark ? '-dark-' : '-light-') + width + '.png') });
          }
        }
        const list = dialog.locator('[cmdk-list]');
        const expectFirst = async (value: string) => {
          await expect(selected).toHaveAttribute('data-value', value);
          await expect(selected).toBeInViewport({ ratio: 0.99 });
          await expect(list).toHaveJSProperty('scrollTop', 0);
        };
        // Leave just the bottom half of an item in view. Hover should select it
        // without shifting the list under the pointer.
        const edge = dialog.locator('[data-value="conv-session-5-title"]');
        const point = await edge.evaluate(row => {
          const parent = row.closest('[cmdk-list]')!;
          const bounds = parent.getBoundingClientRect();
          const item = row.getBoundingClientRect();
          parent.scrollTop += item.top - bounds.top + item.height / 2;
          return { x: item.left + 30, y: bounds.top + 10, scrollTop: parent.scrollTop };
        });
        await page.mouse.move(point.x, point.y);
        await expect(edge).toHaveAttribute('aria-selected', 'true');
        await expect(list).toHaveJSProperty('scrollTop', point.scrollTop);
        await page.mouse.move(0, 0);
        await input.press('Home');
        for (let index = 1; index <= 14; index++) {
          await input.press('ArrowDown');
          await expect(selected).toHaveAttribute('data-value', 'conv-session-' + index + '-title');
          await expect(selected).toBeInViewport({ ratio: 0.99 });
        }
        await input.press('ArrowDown');
        await expect(selected).toHaveText('Show 5 more conversations');
        await input.press('Enter');
        const error = dialog.getByText(/Search unavailable/);
        await expect(error).toBeInViewport({ ratio: 0.99 });
        await expect(selected).toHaveText('Show 5 more conversations');
        await expect(selected).toBeInViewport({ ratio: 0.99 });
        expect(expansions).toBe(1);
        await dialog.screenshot({ path: info.outputPath('retry-' + width + '.png') });
        await input.press('Enter');
        await expect(selected).toHaveAttribute('data-value', 'conv-session-15-title');
        expect(expansions).toBe(2);
        await expect(error).toHaveCount(0);
        await expect(selected).toBeInViewport({ ratio: 0.99 });
        await expect(dialog.locator('[data-value^="conv-"]')).toHaveCount(20);
        await dialog.getByRole('button', { name: 'Issues', exact: true }).click();
        await expect(selected).toHaveAttribute('data-value', /^issue-PAN-/);
        failOnReturn = true;
        await conversationsButton.click();
        await expect(error).toContainText('HTTP 503');
        await expect(error).toBeInViewport({ ratio: 0.99 });
        await expect(list.locator('[cmdk-item]')).toHaveCount(0);
        await expect(list).toHaveJSProperty('scrollTop', 0);
        await dialog.screenshot({ path: info.outputPath('return-error-' + width + '.png') });
        failOnReturn = false;
        await dialog.getByLabel('Sort by').selectOption('name');
        await expectFirst('conv-session-19-title');
        await expect(dialog.locator('[data-value^="conv-"]')).toHaveCount(15);
        await dialog.getByText('Show 5 more conversations').click();
        await expect(dialog.locator('[data-value^="conv-"]')).toHaveCount(20);
        await expect(selected).toHaveAttribute('data-value', 'conv-session-14-title');
        await expect(selected).toBeInViewport({ ratio: 0.99 });
        await dialog.getByLabel('Sort by').selectOption('match');
        await expectFirst('conv-session-0-title');
        await dialog.getByRole('button', { name: 'All', exact: true }).click();
        await input.press('End');
        await dialog.getByRole('button', { name: 'View 20 matches' }).click();
        await expectFirst('conv-session-0-title');
        await dialog.getByRole('button', { name: 'Issues', exact: true }).click();
        await dialog.getByLabel('Issue state').selectOption('open');
        await expectFirst('issue-PAN-8001');
        await dialog.getByLabel('Issue state').selectOption('closed');
        await expectFirst('issue-PAN-8039');
        await input.press('Escape');
        await expect(dialog).toHaveCount(0);
        await page.keyboard.press('/');
        await input.fill(closed.identifier);
        const title = dialog.getByText(closed.title, { exact: true });
        await expect(title).toBeInViewport();
        await expect(dialog.getByRole('link', { name: /: open PAN-8039 in tracker$/ })).toBeInViewport();
        const popup = page.waitForEvent('popup');
        await dialog.getByRole('link', { name: /: open PAN-8039 in tracker$/ }).click();
        const tracker = await popup;
        await expect(tracker).toHaveURL(closed.url);
        await tracker.close();
        await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
        await title.click();
        await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName('Issue PAN-8039');
        expect(new URL(page.url()).pathname).toBe(path);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
      }
      await page.keyboard.press('Control+j');
      await input.fill('offline');
      await expect(dialog.getByText(/Search unavailable/)).toBeVisible();
      await input.press('ArrowDown');
      await dialog.getByRole('button', { name: 'All', exact: true }).click();
      await expect(dialog.getByText(/Search unavailable/)).toBeVisible();
      expect(failures).toBe(1);
      await input.fill('checkou');
      await expect(dialog.getByRole('button', { name: 'Set it up' })).toBeVisible();
      await dialog.getByLabel('More places to search').press('Tab');
      await expect(dialog.getByRole('button', { name: 'Set it up' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('#conversation-search')).toBeVisible();
      await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
    });
  } finally {
    await server.stop();
  }
});
