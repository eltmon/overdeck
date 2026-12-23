/**
 * PAN-7031: the boxes of several elements, read in one animation frame. Separate `boundingBox()`
 * calls are separate frames, so a banner that mounts between two of them moves the second one. With
 * `/ws/rpc` closed, the app shell mounts the 35 px "Live updates are delayed" banner 3 s after load
 * (`DegradedModeBanner.tsx`). To compare a position across time, subtract a container's `y`.
 */
import type { Locator, Page } from '@playwright/test';
export interface Box { x: number; y: number; width: number; height: number }
export async function boxesInOneFrame<K extends string>(page: Page, locators: Record<K, Locator>): Promise<Record<K, Box>> {
  const names = Object.keys(locators) as K[];
  const handles = await Promise.all(names.map((name) => locators[name].elementHandle()));
  const boxes = await page.evaluate((elements) => elements.map((element) => {
    const { x, y, width, height } = element!.getBoundingClientRect();
    return { x, y, width, height };
  }), handles);
  return Object.fromEntries(names.map((name, i) => [name, boxes[i]!])) as Record<K, Box>;
}
