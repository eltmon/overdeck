/**
 * Park (PAN-8053): the `parked` label where Overdeck sets labels, else the issue's line in
 * `<planHome>/.pan/parked.md`, or the answer says why the issue is not parked. Apart from
 * `parked-list.ts`, because the commit helpers would close an import cycle with the derived issue state.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { decideProjectArtifactCommit } from '../overdeck/project-artifact-policy.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { githubIssueWrite } from '../tracker/github-issue-write.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { applyIssueParkedLabel } from './label-ops.js';
import { commitParkedList, hasOwnChanges, readList } from './parked-list-remove.js';
import { parkedIssuesIn, parkedItem, parkedListPath } from './parked-list.js';

/** `label`: the tracker has the label. Else a line in the file parks the issue, and `note` says so. */
export type ParkResult =
  | { readonly parked: true; readonly label: boolean; readonly note: string | null }
  | { readonly parked: false; readonly reason: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;

export async function parkIssue(issueId: string): Promise<ParkResult> {
  const id = issueId.toUpperCase();
  const refused = (why: string): ParkResult => ({ parked: false, reason: `${id} is not parked: ${why}` });

  const write = await githubIssueWrite(id);
  // Another dashboard acts on the issue, or the check failed and can work later: no line in place of the label.
  if (!write.may && (write.kind === 'elsewhere' || write.kind === 'unknown')) return refused(write.reason);
  if (write.may && resolveGitHubIssue(id).isGitHub) {
    const why = await applyIssueParkedLabel(id);
    return why === null ? { parked: true, label: true, note: null } : refused(why);
  }

  const projectPath = issueProjectPath(id);
  if (projectPath === null) return refused('Overdeck cannot change labels in its tracker, and no project on this computer has this issue.');
  const line = `- ${id}: parked in the dashboard on ${new Date().toISOString().slice(0, 10)}`;
  // The id comes from a request: a comma or a line break in it must not park another issue.
  const ids = parkedItem(line)?.ids;
  if (ids?.length !== 1 || ids[0] !== id) return refused('that is not one issue id.');

  const path = parkedListPath(projectPath);
  const planHome = dirname(getProjectPanPaths(projectPath).panDir);
  const parkedByLine = (why: string | null): ParkResult => ({
    parked: true,
    label: false,
    note: [`A line in ${path} parks it, because Overdeck sets no labels on its ticket.`, why].filter(Boolean).join(' '),
  });
  let decision: Awaited<ReturnType<typeof decideProjectArtifactCommit>>;
  // Why the line is written and not committed, although the project commits this file.
  let notCommitted: string | null = null;
  try {
    const before = await readList(path);
    if (parkedIssuesIn(before).has(id)) return { parked: true, label: false, note: null };
    decision = await decideProjectArtifactCommit(planHome, { project: issueProjectConfig(id) ?? undefined });
    if (decision.commit) {
      notCommitted = await hasOwnChanges(planHome, path).then(
        (changed) => (changed ? 'the file has other changes that are not committed.' : null),
        messageOf,
      );
    }
    // Never `recursive`: that would invent the folder of a project that is not on this disk.
    await mkdir(dirname(path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    // Appended, so that a change somebody made meanwhile stays.
    await appendFile(path, `${before && !before.endsWith('\n') ? '\n' : ''}${line}\n`, 'utf8');
  } catch (error) {
    return refused(`${path} could not be written: ${messageOf(error)}`);
  }

  // The issue is parked now: what goes wrong with git from here on is a note.
  if (notCommitted !== null) return parkedByLine(`It is not committed: ${notCommitted}`);
  const undone = await commitParkedList(planHome, path, decision, `chore(workspace): park ${id}`, 'The line is written')
    .catch((error: unknown) => `It is not committed: ${messageOf(error)}`);
  return parkedByLine(undone);
}
