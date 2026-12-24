/**
 * What `pan close <id>` tells the operator before it closes an issue
 * (PAN-7259): the reasons the automatic close-out would wait for, the unsaved
 * work in the workspace that teardown deletes, and the conversations that stay
 * open because they are not finished. Warnings only: the operator decides.
 */
import { loadCloisterConfig } from '../cloister/config.js';
import { Effect } from 'effect';
import { findWorkspacePath } from './archive-planning.js';
import { readCloseOutHolds, type CloseOutHold } from './close-out-holds.js';
import { unfinishedHandoffSuccessors } from './handoff-successors.js';
import { uncommittedReason, unpushedReason, worktreeGit } from './handoff-worktree.js';
import type { LifecycleContext } from './types.js';

export interface CloseOutWarningDeps {
  readHolds: (ctx: LifecycleContext) => Promise<CloseOutHold[]>;
  /** The workspace folder close-out would delete, or null. */
  deletedWorkspace: (ctx: LifecycleContext) => Promise<string | null>;
  git: (args: string[], cwd: string) => Promise<string>;
  unfinishedConversations: (issueId: string) => Promise<Array<{ name: string; reason: string }>>;
}

const defaultDeps: CloseOutWarningDeps = {
  readHolds: readCloseOutHolds,
  deletedWorkspace: async (ctx) => {
    const config = await Effect.runPromise(loadCloisterConfig());
    return config.close_out?.remove_workspace ?? true ? findWorkspacePath(ctx.projectPath, ctx.issueId.toLowerCase()) : null;
  },
  git: worktreeGit,
  unfinishedConversations: unfinishedHandoffSuccessors,
};

/**
 * One line per thing that is not finished or would be lost. An issue that is closed already is not asked
 * whether it is finished. Never throws: a check that fails is a warning.
 */
export async function closeOutWarnings(ctx: LifecycleContext, issueClosed = false, overrides: Partial<CloseOutWarningDeps> = {}): Promise<string[]> {
  const deps: CloseOutWarningDeps = { ...defaultDeps, ...overrides };
  const check = async (what: string, load: () => Promise<string[]>): Promise<string[]> => load()
    .catch((error: unknown) => [`could not check ${what}: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`]);

  const [holds, workspace, conversations] = await Promise.all([
    check('whether the issue is finished', async () => (issueClosed ? [] : await deps.readHolds(ctx)).map((hold) => hold.text)),
    check('the workspace', async () => {
      const path = await deps.deletedWorkspace(ctx);
      if (!path) return [];
      const lost = [await uncommittedReason(path, deps.git), await unpushedReason(path, deps.git)];
      return lost.filter((reason) => reason !== null).map((reason) => `the workspace ${path}, which close-out deletes, has ${reason}`);
    }),
    check('the conversations of the issue', async () => (await deps.unfinishedConversations(ctx.issueId))
      .map(({ name, reason }) => `the conversation ${name} is not finished and stays open: ${reason}`)),
  ]);
  return [...holds, ...workspace, ...conversations];
}
