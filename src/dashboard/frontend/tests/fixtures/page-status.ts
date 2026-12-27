/**
 * Let a spec fake one status route on a page of a real dashboard (PAN-7177).
 *
 * When it starts (PAN-7440) and while the event stream is live, the page takes 15 small statuses (sync status,
 * sound control, trackers and others) from `GET /api/page-status`, so the real
 * server's answer would replace a fake of a status's own route. Without the
 * combined route, as against an older server, the page polls each status itself.
 */
import type { Page } from '@playwright/test';

export async function pollStatusRoutes(page: Page): Promise<void> {
  await page.route(/\/api\/page-status(\?|$)/, (route) => route.fulfill({ status: 404, json: {} }));
}
