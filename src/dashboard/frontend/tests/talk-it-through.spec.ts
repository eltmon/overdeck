// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
import { test, expect } from '@playwright/test';
import { fetchForRoute } from './fixtures/route-teardown.js';

const BASE = process.env.OVERDECK_DASHBOARD_URL ?? 'http://127.0.0.1:3011';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// PAN-3834: exercise the real long model label and badges. No agent is launched.
// PAN-4280 / PAN-6032: the composer is HomeComposer's prompt editor; typing
// then clicking Simple Home's "Not sure yet? Talk it through first" link
// submits the discuss-first flow.
for (const width of [1280, 785, 390, 320]) {
  test(`Talk it through controls do not overlap at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('overdeck:ui-mode', 'simple');
      localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
      localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
      localStorage.removeItem('pan-settings-cache');
    });
    await page.route('**/api/settings', async (route) => {
      const fetched = await fetchForRoute(route, (response) => response.json());
      if (!fetched) return;
      const { response, body: settings } = fetched;
      settings.models.default_conversation_model = 'gpt-6-astra';
      settings.models.provider_harnesses = { ...settings.models.provider_harnesses, openai: 'codex' };
      settings.experimental = { ...settings.experimental, showHarnessModelPermutations: false };
      await route.fulfill({ response, json: settings });
    });
    await page.route('**/api/conversations', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = route.request().postDataJSON();
      expect(body).toMatchObject({ model: 'gpt-6-astra' });
      // Before picker settings load, an omitted harness lets the server resolve
      // provider routing. It must never send the old hardcoded claude-code value.
      expect([undefined, 'codex']).toContain(body.harness);
      await route.fulfill({ status: 503, json: { error: 'Conversation service unavailable. Try again.' } });
    });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const home = page.locator('[data-component="simple-home-page"]');
    const input = home.getByTestId('home-composer-input');
    const chip = home.getByTestId('home-composer-project');
    // PAN-6032: at 640 px and below the model picker hides its label, so find it
    // through its toolbar slot and check the model name only where the label shows.
    const picker = home.getByTestId('home-composer-model').locator('[class*="pickerBtn"]');
    await expect(picker).toBeVisible({ timeout: 15_000 });
    if (width > 640) await expect(picker).toContainText('GPT-6 Astra');
    await expect(chip).toBeVisible();
    await input.fill('Discuss the weekly digest');
    await page.screenshot({ path: `/tmp/talk-it-through-${width}.png` });
    const controls = [input, chip, picker];
    const bounds = await Promise.all(controls.map((control) => control.boundingBox()));
    for (let i = 0; i < bounds.length; i++) {
      const a = bounds[i]!;
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width).toBeLessThanOrEqual(width);
      for (let j = i + 1; j < bounds.length; j++) {
        const b = bounds[j]!;
        const overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlaps, `controls ${i} and ${j} overlap`).toBe(false);
      }
    }
    await picker.click();
    // The model menu is portaled to <body> (PAN-4266), outside the Home element.
    await expect(page.getByPlaceholder('Search models…')).toBeVisible();
    await input.click();
    // PAN-6032: Simple Home's hint-line link sends on the talk route.
    await home.getByRole('button', { name: 'Not sure yet? Talk it through first' }).click();
    await expect(home.getByRole('alert')).toContainText('Conversation service unavailable');
    await expect(input).toHaveText('Discuss the weekly digest');
  });
}
