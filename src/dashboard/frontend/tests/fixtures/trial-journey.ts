/**
 * What the browser tests of a trial of the first day share (PAN-8467): a person's Overdeck in a stand-in home that has
 * every program and sign-in, and the way into a trial of it. No real account, program or keyring takes part.
 */
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';
import { makeStandInAccounts, STAND_INS, type StandInAccounts } from './stand-in-accounts.js';

export const WISH = 'A small game with a spaceship';

/** `root`: an empty folder of the test, for the home folder of the person. */
export async function startOwnOverdeck(root: string): Promise<{ dashboard: IsolatedDashboard; accounts: StandInAccounts }> {
  const accounts = makeStandInAccounts(root);
  for (const program of STAND_INS) accounts.signIn(program);
  // A real one of this computer writes files into the home folder each time that it says its version.
  writeFileSync(join(root, 'home/.local/bin/opencode'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const dashboard = await startIsolatedDashboard({
    // `CI` keeps the trial from loading real programs.
    env: { ...accounts.env, OVERDECK_TRIAL_IN_PEER: '1', CI: '1' },
  });
  return { dashboard, accounts };
}

export const trialFolderOf = (dashboard: IsolatedDashboard): string => join(dashboard.home, 'trial');

/** Chooses an entry of the Help menu and returns the tab of the trial that it opens. */
export async function openTrial(page: Page, label: string): Promise<Page> {
  await page.getByTestId('left-menu-help').click();
  const entry = page.getByTestId('left-menu-trial-start');
  await expect(entry).toHaveText(label);
  const [trial] = await Promise.all([page.context().waitForEvent('page'), entry.click()]);
  await trial.waitForURL(/^http:\/\/127\.0\.0\.1:/, { timeout: 90_000 });
  await expect(trial.getByTestId('trial-line')).toBeVisible({ timeout: 30_000 });
  return trial;
}

/** Puts stand-ins into the trial, in place of what it would load. Claude is signed in there, in a file of the trial. */
export function bringPartsIntoTrial(folder: string): StandInAccounts {
  const accounts = makeStandInAccounts(folder);
  for (const program of ['tmux', 'git']) symlinkSync(`/usr/bin/${program}`, join(folder, 'home/.local/bin', program));
  // The viewer of this computer, or the first start in the trial downloads one (PAN-8319).
  writeFileSync(join(folder, 'od/config.yaml'), `terminal:\n  backend: tmux\nbrowser:\n  sandbox: false\n  executable: ${chromium.executablePath()}\n`);
  return accounts;
}
