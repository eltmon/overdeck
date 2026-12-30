/** Both shortcuts, on the built dashboard with no operator data or live tracker calls. */
import { expect, test } from '@playwright/test';
import { DESIGN_LANGUAGE_IDS } from '../../../../packages/contracts/src/design-language';
import { setLook, startLookDashboard, THEME_PAGES, withLookPage } from './fixtures/theme-pages';

const closed = {
  id: 'old', identifier: 'PAN-8039', title: 'Check the checkout mockup', status: 'Completed', state: 'done',
  stateType: 'completed', source: 'github', url: 'https://github.com/example/atlas/issues/8039', priority: 0, labels: [],
};
const conversations = Array.from({ length: 18 }, (_, i) => ({
  conversationId: 'review-' + i, sessionId: 'session-' + i, title: i === 1
    ? 'Mobile mockup with an extremely long title and a path ' + 'screens/'.repeat(15)
    : 'Review the checkout mockup ' + i,
  projectId: '', projectKey: 'Atlas', harness: 'Codex', archived: i >= 2, startedBy: i % 2 ? 'agent' : 'operator',
  matchTier: 'title', hitCount: 1, role: 'user', ts: '2026-12-22T14:00:00Z', byteOffset: null,
  excerptSegments: [{ text: 'Can we keep the total visible?', match: false }], rank: i,
}));

test('search selection, title clicks, tracker links and failure in every look', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const server = await startLookDashboard();
  try {
    await withLookPage(browser, server.baseUrl, THEME_PAGES[0]!, 'light', async page => {
      let failures = 0;
      await page.route('**/api/issues?cycle=all&includeCompleted=true*', route => route.fulfill({ json: [closed] }));
      await page.route('**/api/palette/search?*', route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get('q') === 'offline') {
          failures++;
          return route.abort();
        }
        const rows = params.get('q') === 'mockup' ? conversations : [];
        const limit = Number(params.get('limit'));
        return route.fulfill({ json: {
          conversations: rows.slice(0, limit), conversationsTotal: rows.length, conversationsHasMore: rows.length > limit,
        } });
      });
      await page.context().route(closed.url, route => route.fulfill({ body: 'Tracker' }));
      const dialog = page.getByRole('dialog', { name: 'Command palette' });
      const input = dialog.locator('[cmdk-input]');
      const selected = dialog.locator('[cmdk-item][aria-selected=true]');
      const path = new URL(page.url()).pathname;
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.keyboard.press('Control+k');
        await expect(input).toBeFocused();
        if (width === 390) await expect(input).toHaveAttribute('placeholder', 'Search Overdeck');
        await expect(selected).toContainText('New conversation');
        await input.press('ArrowDown');
        await expect(selected).toContainText('New issue');
        await expect(selected.locator('svg').last()).toBeVisible();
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
        await dialog.getByText('Show 3 more conversations').click();
        await expect(dialog.locator('[data-value^="conv-"]')).toHaveCount(18);
        await input.press('Escape');
        await expect(dialog).toHaveCount(0);
        await page.keyboard.press('/');
        await input.fill(closed.identifier);
        const title = dialog.getByText(closed.title, { exact: true });
        await expect(title).toBeInViewport();
        await expect(dialog.getByRole('link', { name: 'Open PAN-8039 in tracker' })).toBeInViewport();
        const popup = page.waitForEvent('popup');
        await dialog.getByRole('link', { name: 'Open PAN-8039 in tracker' }).click();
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
    });
  } finally {
    await server.stop();
  }
});
