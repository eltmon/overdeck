/**
 * PAN-7480: the left column shows Conversations and Issues as tabs. A spec that looks at issue or
 * workspace rows opens them here, before the page loads (`src/lib/leftLists.ts` reads the entry).
 */
import type { Page } from '@playwright/test';

export interface LeftListsSeed {
  layout?: 'tabs' | 'both';
  mergedOpen?: boolean;
  workspacesOpen?: boolean;
}

/** `decks`: the deck keys that start on the Issues tab; '' is no project. */
export async function openOnIssues(page: Page, decks: readonly string[], seed: LeftListsSeed = {}): Promise<void> {
  const value = JSON.stringify({ ...seed, projects: Object.fromEntries(decks.map((key) => [key, { tab: 'issues' }])) });
  await page.addInitScript((lists) => {
    if (localStorage.getItem('overdeck.ui.leftLists') === null) localStorage.setItem('overdeck.ui.leftLists', lists);
  }, value);
}
