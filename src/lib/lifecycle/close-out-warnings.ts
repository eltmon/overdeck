/**
 * What `pan close <id>` tells the operator before it closes an issue
 * (PAN-7259): the reasons the automatic close-out would wait for, the unsaved
 * work in the workspace that teardown deletes, and the conversations that stay
 * open because they are not finished. Warnings only: the operator decides.
 */
import { existsSync } from 'node:fs';

import { Effect } from 'effect';

import { loadCloisterConfig } from '../cloister/config.js';
import { computeWorkspaceRepoRoots, resolveProjectReposForIssue } from '../project-repos.js';
import { findWorkspacePath } from './archive-planning.js';
import type { CloseOutFacts } from './close-out-facts.js';
import { holdDepsOf, oneQuestionAnswers, readFactsOf } from './close-out-gate.js';
import { readCloseOutHolds, type CloseOutHold } from './close-out-holds.js';
import { unfinishedHandoffSuccessors } from './handoff-successors.js';
import { uncommittedReason, unpushedReason, worktreeGit } from './handoff-worktree.js';
import type { LifecycleContext } from './types.js';

export interface CloseOutWarningDeps {
  readHolds: (ctx: LifecycleContext) => Promise<CloseOutHold[]>;
  /** The repositories in the workspace folder close-out would delete: the folder itself, or each member's folder. */
  deletedRepositories: (ctx: LifecycleContext) => Promise<string[]>;
  git: (args: string[], cwd: string) => Promise<string>;
  unfinishedConversations: (issueId: string) => Promise<Array<{ name: string; reason: string }>>;
}

const defaultDeps: CloseOutWarningDeps = {
  readHolds: readCloseOutHolds,
  deletedRepositories: async (ctx) => {
    const config = await Effect.runPromise(loadCloisterConfig());
    const workspace = config.close_out?.remove_workspace ?? true ? findWorkspacePath(ctx.projectPath, ctx.issueId.toLowerCase()) : null;
    if (!workspace) return [];
    // Host git is refused in the wrapper folder of a project with several repositories.
    const repos = resolveProjectReposForIssue(ctx.issueId);
    if ((repos?.length ?? 0) <= 1) return [workspace];
    return computeWorkspaceRepoRoots(repos, ctx.issueId, workspace).map(({ dir }) => dir).filter((dir) => existsSync(dir));
  },
  git: worktreeGit,
  unfinishedConversations: unfinishedHandoffSuccessors,
};

/**
 * PAN-7522: the holds of the warnings from the one question of the close-out, and its answer for the close-out itself.
 * Without `facts` for an issue that the question does not cover: that one is read as before.
 */
export async function holdsInOneQuestion(ctx: LifecycleContext): Promise<{ facts?: CloseOutFacts; deps: Partial<CloseOutWarningDeps> }> {
  if (!oneQuestionAnswers(ctx)) return { deps: {} };
  const facts = await readFactsOf(ctx);
  return { facts, deps: { readHolds: () => readCloseOutHolds(ctx, holdDepsOf(facts, ctx)) } };
}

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
      const lost: string[] = [];
      for (const path of await deps.deletedRepositories(ctx)) {
        const reasons = [await uncommittedReason(path, deps.git), await unpushedReason(path, deps.git)].filter((reason) => reason !== null);
        lost.push(...reasons.map((reason) => `the workspace ${path} has ${reason}; close-out keeps a workspace with unsaved work`));
      }
      return lost;
    }),
    check('the conversations of the issue', async () => (await deps.unfinishedConversations(ctx.issueId))
      .map(({ name, reason }) => `the conversation ${name} is not finished and stays open: ${reason}`)),
  ]);
  return [...holds, ...workspace, ...conversations];
}
