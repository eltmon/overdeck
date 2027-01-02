/**
 * Park (PAN-8053): the `parked` label where Overdeck sets labels, else the issue's line in
 * `<planHome>/.pan/parked.md`, or the answer says why the issue is not parked. Apart from
 * `parked-list.ts`, because the commit helpers would close an import cycle with the derived issue state.
 *
 * Who parked (PAN-8472): an agent's hold is always a line with its reason and an agent's mark. A label
 * alone, and a line without the mark, is a person's, and a person's park removes the mark.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { decideProjectArtifactCommit } from '../overdeck/project-artifact-policy.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { githubIssueWrite } from '../tracker/github-issue-write.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { applyIssueParkedLabel } from './label-ops.js';
import { commitParkedList, hasOwnChanges, readList } from './parked-list-remove.js';
import {
  agentMark, parkedByAgent, parkedIssuesIn, parkedItem, parkedListPath, withoutAgentMark, type Parker,
} from './parked-list.js';
import { hasParkedLabel, PARKED_LABEL } from './pickup.js';

/** `label`: the tracker has the label. Else a line in the file parks the issue, and `note` says so. */
export type ParkResult =
  | { readonly parked: true; readonly label: boolean; readonly note: string | null }
  | { readonly parked: false; readonly reason: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;

/** A reason or a name as one line that cannot end or forge the mark. */
const oneLine = (text: string): string => text.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();

export interface ParkRequest {
  readonly by: Parker;
  readonly reason?: string;
  /** The labels that the issue has now: a parked label without an agent's line is a person's. */
  readonly labels?: readonly string[];
}

/**
 * Writes the list by `write` and commits it by the project's setting. Answers what stayed undone of git,
 * and throws when the file cannot be written.
 */
async function changeList(
  id: string,
  projectPath: string,
  write: (path: string, before: string) => Promise<void>,
  message: string,
  written: string,
): Promise<string | null> {
  const path = parkedListPath(projectPath);
  const planHome = dirname(getProjectPanPaths(projectPath).panDir);
  const before = await readList(path);
  const decision = await decideProjectArtifactCommit(planHome, { project: issueProjectConfig(id) ?? undefined });
  // Why the change is written and not committed, although the project commits this file.
  let notCommitted: string | null = null;
  if (decision.commit) {
    notCommitted = await hasOwnChanges(planHome, path).then(
      (changed) => (changed ? 'the file has other changes that are not committed.' : null),
      messageOf,
    );
  }
  await write(path, before);
  // The file is changed now: what goes wrong with git from here on is a note.
  if (notCommitted !== null) return `It is not committed: ${notCommitted}`;
  return commitParkedList(planHome, path, decision, message, written)
    .catch((error: unknown) => `It is not committed: ${messageOf(error)}`);
}

async function appendLine(path: string, before: string, line: string): Promise<void> {
  // Never `recursive`: that would invent the folder of a project that is not on this disk.
  await mkdir(dirname(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // Appended, so that a change somebody made meanwhile stays.
  await appendFile(path, `${before && !before.endsWith('\n') ? '\n' : ''}${line}\n`, 'utf8');
}

export async function parkIssue(issueId: string, { by, reason, labels = [] }: ParkRequest): Promise<ParkResult> {
  const id = issueId.toUpperCase();
  const refused = (why: string): ParkResult => ({ parked: false, reason: `${id} is not parked: ${why}` });
  const byAgent = by.kind === 'agent';

  const write = await githubIssueWrite(id);
  // Another dashboard acts on the issue, or the check failed and can work later: no line in place of the label.
  if (!write.may && (write.kind === 'elsewhere' || write.kind === 'unknown')) return refused(write.reason);
  const onGitHub = write.may && resolveGitHubIssue(id).isGitHub;

  const projectPath = issueProjectPath(id);
  const path = projectPath === null ? null : parkedListPath(projectPath);
  let before = '';
  try {
    if (path !== null) before = await readList(path);
  } catch (error) {
    if (!onGitHub) return refused(`${path} could not be read: ${messageOf(error)}`);
  }
  const listed = parkedIssuesIn(before).has(id);
  const agents = parkedByAgent(before, id) !== null;
  // A person's hold stays a person's: an agent writes nothing over it.
  if (byAgent && !agents && (listed || hasParkedLabel(labels))) {
    const label = labels.some((own) => own.toLowerCase() === PARKED_LABEL);
    return { parked: true, label, note: 'A person parked it already, so it stays theirs: nothing was written.' };
  }

  if (onGitHub) {
    const why = await applyIssueParkedLabel(id);
    if (why !== null) return refused(why);
  } else if (projectPath === null) {
    return refused('Overdeck cannot change labels in its tracker, and no project on this computer has this issue.');
  }

  const date = new Date().toISOString().slice(0, 10);
  const why = oneLine(reason ?? '');
  const line = by.kind === 'agent'
    ? `- ${id}: ${why || 'no reason given'} ${agentMark(oneLine(by.name), date)}`
    : `- ${id}: ${why || `parked in the dashboard on ${date}`}`;
  const parkedBy = (note: string | null): ParkResult => (onGitHub
    ? { parked: true, label: true, note }
    : {
      parked: true,
      label: false,
      note: [`A line in ${path} parks it, because Overdeck sets no labels on its ticket.`, note].filter(Boolean).join(' '),
    });

  // A person takes over an agent's hold: the mark goes.
  if (!byAgent && agents) {
    // Read again right before the write, so that a line somebody added meanwhile stays.
    const undone = await changeList(id, projectPath!, async (file) => writeFile(file, withoutAgentMark(await readList(file), id), 'utf8'),
      `chore(workspace): park ${id}`, 'The mark is gone')
      .catch((error: unknown) => `${path} could not be written, so an agent can still unpark it: ${messageOf(error)}`);
    return onGitHub ? { parked: true, label: true, note: undone } : { parked: true, label: false, note: undone };
  }
  // On GitHub the label alone is a person's hold. An agent always leaves its line and its mark.
  if (onGitHub && !byAgent) return { parked: true, label: true, note: null };
  if (listed) return { parked: true, label: onGitHub, note: null };

  const noLine = (because: string): ParkResult => (onGitHub
    ? { parked: true, label: true, note: `It counts as parked by a person, because ${because}` }
    : refused(because));
  if (projectPath === null) return noLine('no project on this computer has this issue.');
  // The id comes from a request: a comma or a line break in it must not park another issue.
  const ids = parkedItem(line)?.ids;
  if (ids?.length !== 1 || ids[0] !== id) return refused('that is not one issue id.');
  try {
    return parkedBy(await changeList(id, projectPath, (file, text) => appendLine(file, text, line),
      `chore(workspace): park ${id}`, 'The line is written'));
  } catch (error) {
    return noLine(`${path} could not be written: ${messageOf(error)}`);
  }
}
