/**
 * PAN-7767: a closed ticket whose clean-up ran before, and of which something is still on disk. Mostly files that git ignores
 * keep its folder, and this computer knows that by itself. GitHub used to be asked first, 4 to 8 times, every 6 hours, for
 * nothing. So: first what this computer knows, then one look a day, and only then a clean-up.
 *
 * The question here is a look: nobody waits for it, so it belongs to no event, takes a place of the budget and may be refused.
 * It does not go through `issueClosedNow()`, where a tracker that gives no answer holds back the questions about running agents.
 * It only starts work: the clean-up asks live before it removes something.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { workLostByRemoval } from '../workspaces/removal-guard.js';
import type { IssueDockerResidue } from './closed-issue-residue.js';
import { readLiveTrackerIssueState } from './issue-closed.js';

/** How often GitHub is asked about a closed ticket whose folder nothing keeps. */
export const CLOSED_LOOK_MS = 24 * 60 * 60_000;

/**
 * Whether something of the ticket may run: a Docker stack, an agent, a session or a pane. What cannot be read counts as
 * running. A conversation is nobody's agent, and the clean-up never closes one.
 */
export function mayRun(issueId: string, docker: IssueDockerResidue | null, liveNames: Iterable<string> | null): boolean {
  if (docker === null || docker.stack || liveNames === null) return true;
  const named = new RegExp(`(?:^|-)${issueId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-|$)`, 'i');
  return [...liveNames].some((name) => !name.toLowerCase().startsWith('conv-') && named.test(name));
}

/** Whether files or commits keep the folder of the ticket, so that a clean-up could not remove it. Asks nobody. */
export async function isFolderKept(projectPath: string, issueId: string): Promise<boolean> {
  const folder = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return existsSync(folder) && await workLostByRemoval(folder, issueId.toUpperCase(), 'merged') !== null;
}

/** The tracker's word as a look; null when it was refused or gave no answer, which says nothing about the ticket. */
export async function lookIfClosed(issueId: string): Promise<'open' | 'closed' | null> {
  try {
    return await readLiveTrackerIssueState(issueId);
  } catch {
    return null;
  }
}
