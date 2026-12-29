/**
 * PAN-7683: a page that opens a project does not wait until the turn of its
 * repositories comes (`lib/github-state/pulse-plan.ts`): they are asked about at
 * once, unless GitHub just answered for them.
 */
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import { asOwnWork, withDeliberateLane } from '../../../lib/network/network-call.js';
import { onProjectOpened } from './open-projects.js';
import { projectRepositories } from './project-repositories.js';

const ANSWERED_LATELY_MS = 60_000;

async function askAbout(key: string): Promise<void> {
  try {
    const local = gitHubLocalState();
    const names = (await projectRepositories()).get(key) ?? [];
    // `changed`: without it a repository whose turn has not come would only move ahead.
    await Promise.all(names.filter((name) => Date.now() - ((local && openOrOwn(local, name))?.confirmedAt ?? 0) >= ANSWERED_LATELY_MS)
      .map((repository) => local?.refresh({ repository, changed: true })));
  } catch (error) {
    console.warn(`[github-state] ${key} opened, but its repositories could not be asked about: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Returns the function that stops it. */
export function startOpenProjectPulse(): () => void {
  // Every POST counts as a person's, also the note that a page sends by itself.
  return onProjectOpened((key, used) => { void (used ? withDeliberateLane : asOwnWork)(() => askAbout(key)); });
}
