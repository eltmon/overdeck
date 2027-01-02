/**
 * PAN-8450: how a spec watches a message that waits for the server, from "waiting" to "sent".
 *
 * The fixture home has no live conversation, so a spec fakes the message `POST`. Since PAN-7275 the page sends
 * on `/ws/rpc` when the sign-in answer has `messageDelivery`, where the isolated server answers 404 for a faked
 * conversation. {@link signInWithoutSocketSends} removes that field, so the page uses the faked `POST`.
 */
import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';

export const WAITING_SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

/** Pass the sign-in on without `messageDelivery`; while the server is down it fails, as it would anyway. */
export async function signInWithoutSocketSends(context: BrowserContext): Promise<void> {
  await context.route('**/api/dashboard/session', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    try {
      const response = await route.fetch();
      const session = await response.json() as Record<string, unknown>;
      delete session.messageDelivery;
      await route.fulfill({ response, json: session });
    } catch {
      await route.abort('connectionrefused');
    }
  });
}

/** An answer that the spec holds back until it has looked at "Sending…". */
export function heldAnswer(): { released: Promise<void>; release: () => void } {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { released, release };
}

/** The row of the message, which is the same element from "waiting" to "sent". */
export function messageRow(page: Page): Locator {
  return page.locator('[data-message-id^="optimistic-"]');
}

export interface BubbleEdges { top: number; right: number }

async function bubbleEdges(page: Page): Promise<BubbleEdges> {
  const box = await messageRow(page).locator(':scope > div').first().boundingBox();
  if (!box) throw new Error('the message bubble has no box');
  return { top: box.y, right: box.x + box.width };
}

/** The waiting row: the words of the phase, Cancel as its only button, and no red. */
export async function expectWaiting(page: Page, words: string): Promise<BubbleEdges> {
  const row = messageRow(page);
  await expect(row).toContainText(words);
  await expect(row.getByRole('button')).toHaveCount(1);
  await expect(row.getByRole('button', { name: 'Cancel this message' })).toBeVisible();
  await expect(page.locator('[class*="failedMessage"]')).toHaveCount(0);
  return bubbleEdges(page);
}

/** The same row in a later state, with its bubble's top and right edge where they were while it waited. */
export async function expectSamePlace(page: Page, words: string, waiting: BubbleEdges): Promise<void> {
  await expect(messageRow(page)).toContainText(words);
  const now = await bubbleEdges(page);
  expect(Math.abs(now.top - waiting.top), `top of the bubble at "${words}"`).toBeLessThanOrEqual(1);
  expect(Math.abs(now.right - waiting.right), `right edge of the bubble at "${words}"`).toBeLessThanOrEqual(1);
}
