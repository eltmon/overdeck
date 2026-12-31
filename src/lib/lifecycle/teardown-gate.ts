/**
 * The checks that keep a workspace folder, shared by two looks so that they
 * cannot disagree (PAN-8085):
 *
 * - {@link whyRemovalIsRefused} is the first look. "Remove workspace" asks it
 *   before anything ends.
 * - `teardownWorkspace` calls {@link checkTeardown} after it ended the agents,
 *   which is the second look. Approve, close and close-out end the agents of a
 *   finished issue even when its folder stays, so they have no first look.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { findAllWorkspacePaths, findWorkspacePath } from './archive-planning.js';
import type { LifecycleContext } from './types.js';
import type { IssueMemberRoot } from '../workspaces/closed-issue-workspaces.js';
import { readFolderKeep } from '../workspaces/keep-folder.js';
import { whyRecordsStay } from '../workspaces/kept-records.js';
import { workLostByRemoval } from '../workspaces/removal-guard.js';

/** Why a workspace folder stays. */
export interface KeptFolder {
  kind: 'work' | 'on-purpose' | 'members' | 'records';
  path: string;
  reason: string;
}

/**
 * PAN-6944 and PAN-7304: a spanning issue deletes nothing unless every member is
 * merged and clean, and a folder with unsaved work is never deleted by itself.
 */
export async function checkTeardown(
  ctx: LifecycleContext,
  workspacePath: string,
  opts: { discardWork?: boolean },
): Promise<{ kept: KeptFolder | null; members: IssueMemberRoot[] }> {
  const { checkSpanningTeardown } = await import('../workspace-manager/member-teardown.js');
  const gate = await checkSpanningTeardown(ctx.issueId, workspacePath);
  if (gate.kind === 'refused') return { kept: { kind: 'members', path: workspacePath, reason: gate.reason }, members: [] };
  const members = gate.kind === 'ready' ? gate.members : [];
  if (opts.discardWork) return { kept: null, members };

  for (const path of findAllWorkspacePaths(ctx.projectPath, ctx.issueId.toLowerCase())) {
    const reason = await workLostByRemoval(path, ctx.issueId.toUpperCase(), path.endsWith('-strike') ? 'judged' : { projectPath: ctx.projectPath });
    if (reason) return { kept: { kind: readFolderKeep(path) ? 'on-purpose' : 'work', path, reason }, members };
  }
  return { kept: null, members };
}

/** The first look. Null: the removal may start. */
export async function whyRemovalIsRefused(ctx: LifecycleContext): Promise<KeptFolder | null> {
  const issueLower = ctx.issueId.toLowerCase();
  const workspacePath = findWorkspacePath(ctx.projectPath, issueLower);
  if (!workspacePath) return null;
  const { kept } = await checkTeardown(ctx, workspacePath, {});
  if (kept) return kept;

  // The teardown copies the records of this folder; a missing one has none, and whyRecordsStay refuses it.
  const homePath = join(ctx.projectPath, 'workspaces', `feature-${issueLower}`);
  if (!existsSync(homePath)) return null;
  const copyFailure = await whyRecordsStay(ctx.issueId, homePath);
  return copyFailure ? { kind: 'records', path: homePath, reason: `its records could not be copied: ${copyFailure}` } : null;
}

/** The whole text a person reads when "Remove workspace" is refused. */
export function removalRefusedText(issueId: string, kept: KeptFolder): string {
  const id = issueId.toUpperCase();
  const again = 'choose Remove workspace again.';
  const saveWork = `Commit and push the work, or ask the agent to do it. Move or delete the files you do not need. Then ${again} `
    + `To delete the folder with everything in it, stop the agents and run \`pan workspace destroy ${id}\`; that also deletes the local branch.`;
  const nextSteps: Record<KeptFolder['kind'], string> = {
    work: saveWork,
    records: saveWork,
    // The reason already names `pan workspace unkeep <ID>`.
    'on-purpose': `Then ${again}`,
    members: `Merge the pull request of every project of this issue and save the work in each folder. Then ${again}`,
  };
  return `Kept the workspace: ${kept.reason}. No agent was stopped and nothing was deleted. ${nextSteps[kept.kind]}`;
}
