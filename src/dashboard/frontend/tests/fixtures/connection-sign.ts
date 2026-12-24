/**
 * PAN-7212: how a spec sees the connection state. The health dot in the top bar shows it in its own
 * place and carries the full sentence as text, so it moves nothing. Pages without the app shell
 * (`/popout/…`, `/m/…`) have no such sign.
 */
import type { Locator, Page } from '@playwright/test';

export type ConnectionSignal = 'delayed' | 'restarting' | 'unreachable' | 'unauthorized' | 'reconnected' | 'none';

export function connectionSign(page: Page, signal: ConnectionSignal): Locator {
  return page.locator(`[data-testid="system-health-pill"][data-signal="${signal}"]`);
}
