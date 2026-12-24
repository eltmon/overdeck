/**
 * PAN-7174, PAN-7144: with `/ws/rpc` closed, the app shell mounts the 35 px "Live updates are delayed"
 * banner 3 s after load (`DegradedModeBanner.tsx`). Everything below it moves down and the left column
 * gets shorter. A spec that drags, or that presses at a position it measured before, waits here first.
 * Pages without the app shell (`/popout/…`, `/m/…`) have no such banner. For several boxes at one
 * moment, use `boxesInOneFrame` instead, which costs no wait.
 */
import { expect, type Page } from '@playwright/test';

export async function waitForDelayedBanner(page: Page): Promise<void> {
  await expect(page.locator('[data-component="degraded-mode-banner"][data-phase="delayed"]')).toBeVisible({ timeout: 20_000 });
}
