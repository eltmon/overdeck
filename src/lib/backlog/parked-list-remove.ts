/**
 * Unpark (PAN-7962): the label and the issue's own line in `<planHome>/.pan/parked.md` go together, or
 * the answer says why the issue is still parked. Apart from `parked-list.ts`, because the commit
 * helpers would close an import cycle with the derived issue state.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { hostGitEnv } from '../git/folder-git.js';
import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { commitPlanArtifacts, pushPlanArtifacts } from '../overdeck/plan-artifact-commit.js';
import { decideProjectArtifactCommit, keptLocalMessage } from '../overdeck/project-artifact-policy.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { execFileRead } from '../spawn-helper/client.js';
import { removeParkedLabelOrSay } from './label-ops.js';
import { parkedIssuesIn, parkedItem, parkedListPath } from './parked-list.js';
import { LEGACY_PARKED_LABELS } from './pickup.js';

export type UnparkResult =
  /** `note`: the line is gone, but its change is not committed or not pushed. */
  | { readonly unparked: true; readonly note: string | null }
  | { readonly unparked: false; readonly reason: string };

/** The text without the issue's own item and its indented lines. An item for several issues keeps the others. */
export function withoutParkedIssue(text: string, issueId: string): string {
  const id = issueId.toUpperCase();
  let dropping = false;
  return text.split('\n').flatMap((line) => {
    if (dropping && /^\s+\S/.test(line)) return [];
    const item = parkedItem(line);
    dropping = false;
    if (!item?.ids.includes(id)) return [line];
    const others = item.ids.filter((other) => other !== id);
    dropping = others.length === 0;
    return dropping ? [] : [`${item.mark}${others.join(', ')}${item.rest}`];
  }).join('\n');
}

const readList = (path: string): Promise<string> =>
  readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });

async function hasOwnChanges(planHome: string, path: string): Promise<boolean> {
  const { stdout } = await execFileRead('git', ['status', '--porcelain', '--', path], { cwd: planHome, env: await hostGitEnv(planHome) });
  return stdout.trim() !== '';
}

/** Takes the issue out of parking. `labels` are the ones that the issue has now. */
export async function unparkIssue(issueId: string, labels: readonly string[]): Promise<UnparkResult> {
  const id = issueId.toUpperCase();
  const stays = (why: string): UnparkResult => ({ unparked: false, reason: `${id} stays parked: ${why}` });

  const older = LEGACY_PARKED_LABELS.find((label) => labels.some((own) => own.toLowerCase() === label));
  if (older) return stays(`it has the label "${older}". Remove that label on the ticket.`);

  const projectPath = issueProjectPath(id);
  const path = projectPath === null ? null : parkedListPath(projectPath);
  const before = path === null ? '' : await readList(path);
  const isListed = parkedIssuesIn(before).has(id);
  const planHome = projectPath === null ? null : dirname(getProjectPanPaths(projectPath).panDir);
  const decision = isListed ? await decideProjectArtifactCommit(planHome!, { project: issueProjectConfig(id) ?? undefined }) : null;
  if (decision?.commit && await hasOwnChanges(planHome!, path!)) {
    return stays(`${path} has changes that are not committed. Commit or undo them, then unpark it again.`);
  }

  const kept = await removeParkedLabelOrSay(id, labels);
  if (kept !== null) return stays(kept);
  if (!isListed || !decision) return { unparked: true, note: null };

  if (await readList(path!) !== before) {
    return stays(`its label is gone, but ${path} changed at the same moment, and its line is still there. Unpark it again.`);
  }
  await writeFile(path!, withoutParkedIssue(before, id), 'utf8');
  if (!decision.commit) return { unparked: true, note: keptLocalMessage('The parked list', path!, decision) };

  const commit = await commitPlanArtifacts({ cwd: planHome!, paths: [path!], message: `chore(workspace): unpark ${id}` });
  if (!commit.committed) return { unparked: true, note: `Its line is gone from ${path}, but the change is not committed: ${commit.reason}` };
  const push = await pushPlanArtifacts(planHome!);
  return { unparked: true, note: push.pushed ? null : `Its line is gone from ${path} and committed, but not pushed: ${push.reason}` };
}
