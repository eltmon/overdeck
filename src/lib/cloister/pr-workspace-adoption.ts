/**
 * PR workspace adoption (PAN-4605): create the pipeline workspace for a PR
 * that was opened outside one, at exactly the PR's head.
 *
 * A PR pushed from a supervised `pan handoff --cwd` worktree has no
 * `workspaces/feature-<issue>` worktree, so the review starter answered
 * `no-workspace` and the PR was never verified or reviewed. Adoption gives it
 * one — but only when that is provably safe:
 *
 *   - Only the exact pipeline branch `feature/<issue>` is adopted, and only at
 *     the head the PR reports (fetched and compared first).
 *   - Every check runs in git BEFORE `createWorkspace`. A mismatch refuses
 *     with an operator fix; nothing is ever cleaned up afterwards, because
 *     `removeWorktree`/`removeWorkspace` run `git branch -D`, which would
 *     destroy unpushed commits.
 *   - Adoption never pushes, forces, deletes a branch, or removes a worktree.
 *     A local branch that is not an ancestor of the PR head may hold unpushed
 *     work, so it is refused, not reset.
 *
 * Success appends `workspace.adopted`. PAN-5932: every refusal once the
 * owning project is known appends `workspace.adoption-failed` with the fix, at
 * the moment of the refusal, to the canonical workspace path; when no
 * workspace exists the entry creates a metadata-only directory to hold it.
 * Review requests and `workspaceNeedsSetup` treat that directory as missing,
 * and `createWorkspace` (adoption or `pan workspace create`) stages it around
 * the new worktree, so the entry survives and the PAN-4786 no-plan exemption
 * applies. Refusals before a project is known have nowhere to journal; the
 * derived `pr-outside-pipeline` attention surfaces them, and
 * `pr-adoption-review.ts` comments them on the PR (PAN-4785).
 *
 * PAN-4785: the checks that need no network (`preflightPrAdoption`) run first,
 * both here and synchronously in `pan review request`, so a request that
 * adoption would refuse is answered with the refusal instead of "queued".
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { findBranchWorktree, pipelineBranchFor, prOutsidePipelineFix } from '../overdeck/pr-outside-pipeline.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { spanningExclusion } from '../workspace-manager/spanning-exclusion.js';

const execFileAsync = promisify(execFile);

export interface AdoptablePr {
  /** Upper-case issue id. */
  readonly issueId: string;
  readonly number: number;
  readonly headRef: string;
  readonly headSha: string | undefined;
  /** owner/name, for messages. */
  readonly repo: string;
}

export type AdoptionRefusal =
  | 'not-feature-branch' | 'head-unknown' | 'no-project' | 'polyrepo' | 'member-projects'
  | 'fetch-failed' | 'head-moved' | 'checked-out-elsewhere'
  | 'local-branch-diverged' | 'create-failed' | 'workspace-head-mismatch';

/** An adoption refusal, as {@link adoptPrWorkspace} and {@link preflightPrAdoption} answer it. */
export type AdoptionRefusalOutcome = Extract<AdoptionOutcome, { adopted: false }>;

export type AdoptionOutcome =
  | { readonly adopted: true; readonly workspacePath: string }
  | {
    readonly adopted: false;
    readonly reason: AdoptionRefusal;
    readonly detail: string;
    readonly fix: string;
    readonly worktreePath?: string;
    readonly workspacePath?: string;
  };

export interface AdoptionDeps {
  /** Runs git with argv; resolves trimmed stdout; rejects on non-zero exit. */
  git(args: readonly string[], cwd: string): Promise<string>;
  createWorkspace(issueId: string, project: { name: string; path: string }):
    Promise<{ success: boolean; workspacePath: string; errors: string[] }>;
  resolveProject(issueId: string):
    { projectPath: string; projectName: string; polyrepo: boolean } | null;
}

/** What a refusal's fix text may need. */
export interface AdoptionFixContext {
  readonly issueId: string;
  readonly prNumber: number;
  readonly projectPath: string;
  readonly headRef?: string;
  readonly headSha?: string;
  readonly localSha?: string;
  readonly detail?: string;
  readonly worktreePath?: string;
  readonly workspacePath?: string;
}

/** The operator-facing fix for one refusal. Never suggests a destructive git command. */
export function adoptionRefusalFix(reason: AdoptionRefusal, ctx: AdoptionFixContext): string {
  const id = ctx.issueId.toUpperCase();
  const branch = pipelineBranchFor(ctx.issueId);
  switch (reason) {
    case 'checked-out-elsewhere':
      return prOutsidePipelineFix({
        issueId: ctx.issueId, prNumber: ctx.prNumber, projectPath: ctx.projectPath,
        ...(ctx.worktreePath ? { worktreePath: ctx.worktreePath } : {}),
      });
    case 'head-moved':
      return `The PR head moved while Overdeck was adopting it. Run \`pan review request ${id}\` to adopt the current head.`;
    case 'local-branch-diverged':
      return `Local branch ${branch} (${(ctx.localSha ?? '').slice(0, 7)}) has commits that are not in PR #${ctx.prNumber}, and they may be unpushed work. Inspect them with \`git -C ${ctx.projectPath} log ${ctx.headSha ?? ''}..${branch}\`, then either push them to the PR or move them to another branch, so ${branch} matches the PR head. Then run \`pan review request ${id}\`.`;
    case 'fetch-failed':
      return `Overdeck could not fetch ${branch} from origin (${ctx.detail ?? 'unknown error'}). Check the remote, then run \`pan review request ${id}\`.`;
    case 'create-failed':
      return `Creating the pipeline workspace failed: ${ctx.detail ?? 'unknown error'}. Fix the cause, run \`pan workspace create ${id}\` (it resumes an unfinished setup), then run \`pan review request ${id}\`.`;
    case 'workspace-head-mismatch':
      return `The new workspace ${ctx.workspacePath ?? ''} is not at PR #${ctx.prNumber}'s head. Inspect it, then run \`pan review request ${id}\`.`;
    case 'polyrepo':
      return `Overdeck does not adopt polyrepo branches automatically. Run \`pan workspace create ${id}\`, then \`pan review request ${id}\`.`;
    case 'member-projects':
      return `${id} has attached member projects, so Overdeck does not adopt its PRs one at a time. Run \`pan review request ${id}\` to review its whole merge set.`;
    case 'head-unknown':
      return `The webhook did not carry the PR head commit. Run \`pan review request ${id}\`.`;
    case 'no-project':
      return `No project in projects.yaml owns ${id}. Add it, then run \`pan review request ${id}\`.`;
    case 'not-feature-branch':
      return `Only ${branch} is reviewed by the pipeline; PR #${ctx.prNumber} is on ${ctx.headRef ?? 'another branch'}.`;
  }
}

async function defaultGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, env: await hostGitEnv(cwd) });
  return stdout.trim();
}

async function defaultCreateWorkspace(
  issueId: string,
  project: { name: string; path: string },
): Promise<{ success: boolean; workspacePath: string; errors: string[] }> {
  const { createWorkspace } = await import('../workspace-manager.js');
  return createWorkspace({ projectConfig: findProjectByPath(project.path) ?? project, featureName: issueId.toLowerCase() });
}

function defaultResolveProject(issueId: string): { projectPath: string; projectName: string; polyrepo: boolean } | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (!resolved) return null;
  return {
    projectPath: resolved.projectPath,
    projectName: resolved.projectName,
    polyrepo: findProjectByPath(resolved.projectPath)?.workspace?.type === 'polyrepo',
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function refusalFor(
  pr: AdoptablePr,
  projectPath: string,
  reason: AdoptionRefusal,
  detail: string,
  extra: Omit<AdoptionFixContext, 'issueId' | 'prNumber' | 'projectPath'> = {},
): AdoptionRefusalOutcome {
  const issueId = pr.issueId.toUpperCase();
  const fix = adoptionRefusalFix(reason, {
    issueId, prNumber: pr.number, projectPath, headRef: pr.headRef, ...(pr.headSha ? { headSha: pr.headSha } : {}), detail, ...extra,
  });
  return {
    adopted: false, reason, detail, fix,
    ...(extra.worktreePath ? { worktreePath: extra.worktreePath } : {}),
    ...(extra.workspacePath ? { workspacePath: extra.workspacePath } : {}),
  };
}

/**
 * PAN-5932: journal a refusal at the moment it happens, in `workspacePath`
 * (created, holding only the journal, when no workspace exists yet).
 */
function journalRefusal<T extends { reason: string; detail: string; fix: string }>(
  workspacePath: string, issueId: string, prNumber: number, refusal: T,
): T {
  try {
    mkdirSync(workspacePath, { recursive: true });
  } catch (err) {
    console.warn(`[pr-adoption] Could not create ${workspacePath} to journal the ${issueId} refusal: ${errorMessage(err)}`);
  }
  appendPipelineEntry(workspacePath, {
    type: 'workspace.adoption-failed',
    issueId,
    source: 'pr-adoption',
    data: { prNumber, reason: refusal.reason, detail: refusal.detail, fix: refusal.fix },
  });
  return refusal;
}

export type AdoptionPreflight =
  | {
    readonly ok: true;
    readonly headSha: string;
    readonly project: { projectPath: string; projectName: string; polyrepo: boolean };
    readonly canonical: string;
  }
  | { readonly ok: false; readonly refusal: AdoptionRefusalOutcome };

/**
 * PAN-4785: the adoption checks that need no network: the pipeline branch, a
 * known head, an owning non-polyrepo project, and the branch not checked out
 * in another worktree. Cheap enough to run inside `POST /api/review/:id/request`
 * before it answers. `adoptPrWorkspace` runs it first, so the two never drift.
 * Only `git worktree prune` and `git worktree list` run. A refusal once the
 * project is known is journaled, and so is a failing prune or list before it
 * rejects (PAN-5932).
 */
export async function preflightPrAdoption(
  pr: AdoptablePr,
  deps: Partial<Pick<AdoptionDeps, 'git' | 'resolveProject'>> = {},
): Promise<AdoptionPreflight> {
  const git = deps.git ?? defaultGit;
  const resolveProject = deps.resolveProject ?? defaultResolveProject;
  const issueId = pr.issueId.toUpperCase();
  const branch = pipelineBranchFor(issueId);
  const refuse = (projectPath: string, ...args: [AdoptionRefusal, string, Omit<AdoptionFixContext, 'issueId' | 'prNumber' | 'projectPath'>?]) =>
    ({ ok: false as const, refusal: refusalFor(pr, projectPath, ...args) });

  if (pr.headRef !== branch) return refuse('', 'not-feature-branch', `PR #${pr.number} is on ${pr.headRef}, not ${branch}`);
  const headSha = pr.headSha;
  if (!headSha) return refuse('', 'head-unknown', `PR #${pr.number} has no head commit in the payload`);

  const project = resolveProject(issueId);
  if (!project) return refuse('', 'no-project', `no project owns ${issueId}`);
  const { projectPath } = project;
  const canonical = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  const refuseJournaled = (...args: [AdoptionRefusal, string, Omit<AdoptionFixContext, 'issueId' | 'prNumber' | 'projectPath'>?]) =>
    ({ ok: false as const, refusal: journalRefusal(canonical, issueId, pr.number, refusalFor(pr, projectPath, ...args)) });
  if (project.polyrepo) return refuseJournaled('polyrepo', `${project.projectName} is a polyrepo project`);
  const spanning = spanningExclusion(issueId, 'PR workspace adoption'); // PAN-6944: before any git
  if (spanning) return refuseJournaled('member-projects', spanning);

  let listing: string;
  try {
    await git(['worktree', 'prune'], projectPath);
    listing = await git(['worktree', 'list', '--porcelain'], projectPath);
  } catch (err) {
    // An unreadable worktree list is not a refusal; callers still see the error, journaled first.
    const detail = errorMessage(err);
    journalRefusal(canonical, issueId, pr.number, {
      reason: 'worktree-list-failed',
      detail,
      fix: `Overdeck could not list the git worktrees of ${projectPath} (${detail}). Check that repository with \`git -C ${projectPath} worktree list\`, then run \`pan review request ${issueId}\`.`,
    });
    throw err;
  }
  const worktreePath = findBranchWorktree(listing, branch, canonical);
  if (worktreePath) return refuseJournaled('checked-out-elsewhere', `${branch} is checked out in ${worktreePath}`, { worktreePath });

  return { ok: true, headSha, project, canonical };
}

/**
 * Create the pipeline workspace on an outside PR's head, or refuse with a fix.
 * Never throws for an expected refusal; an unexpected git error rejects.
 */
export async function adoptPrWorkspace(pr: AdoptablePr, deps: Partial<AdoptionDeps> = {}): Promise<AdoptionOutcome> {
  const git = deps.git ?? defaultGit;
  const createWorkspace = deps.createWorkspace ?? defaultCreateWorkspace;
  const resolveProject = deps.resolveProject ?? defaultResolveProject;

  const issueId = pr.issueId.toUpperCase();
  const branch = pipelineBranchFor(issueId);

  const preflight = await preflightPrAdoption(pr, { git, resolveProject });
  if (!preflight.ok) return preflight.refusal;
  const { headSha, project, canonical } = preflight;
  const projectPath = project.projectPath;
  // PAN-5932: every refusal is journaled at the moment it happens (see the header).
  const refuse = (
    reason: AdoptionRefusal,
    detail: string,
    extra: Omit<AdoptionFixContext, 'issueId' | 'prNumber' | 'projectPath'> = {},
    journalIn: string = canonical,
  ): AdoptionOutcome => journalRefusal(journalIn, issueId, pr.number, refusalFor(pr, projectPath, reason, detail, extra));

  const adoptAtHead = async (): Promise<AdoptionOutcome> => {
    try {
      await git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], projectPath);
    } catch (err) {
      return refuse('fetch-failed', errorMessage(err));
    }

    const remote = await git(['rev-parse', `refs/remotes/origin/${branch}`], projectPath);
    if (remote !== headSha) return refuse('head-moved', `origin/${branch} is at ${remote}, PR #${pr.number} reports ${headSha}`);

    const localSha = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectPath).catch(() => null);
    if (!localSha) {
      // PAN-6734: `--no-track`; `--track` replaces the shared config file. createWorkspace below
      // sets the same upstream in place (configureFeatureBranchUpstream).
      await git(['branch', '--no-track', branch, `refs/remotes/origin/${branch}`], projectPath);
    } else if (localSha !== headSha) {
      const isAncestor = await git(['merge-base', '--is-ancestor', localSha, headSha], projectPath).then(() => true, () => false);
      if (!isAncestor) {
        return refuse('local-branch-diverged', `local ${branch} at ${localSha} is not an ancestor of ${headSha}`, { localSha });
      }
      // Compare-and-swap: only moves the ref if it is still at localSha.
      await git(['update-ref', `refs/heads/${branch}`, headSha, localSha], projectPath);
    }

    const created = await createWorkspace(issueId, { name: project.projectName, path: projectPath });
    const workspacePath = created.workspacePath || canonical;
    if (!created.success) {
      const leftBehind = existsSync(join(workspacePath, '.git'));
      return refuse('create-failed', created.errors.join('; '), leftBehind ? { workspacePath } : {}, workspacePath);
    }

    const head = await git(['rev-parse', 'HEAD'], workspacePath);
    const current = await git(['branch', '--show-current'], workspacePath);
    if (head !== headSha || current !== branch) {
      return refuse(
        'workspace-head-mismatch',
        `workspace is on ${current || '(detached)'} at ${head}, PR #${pr.number} is ${branch} at ${headSha}`,
        { workspacePath },
        workspacePath,
      );
    }

    appendPipelineEntry(workspacePath, {
      type: 'workspace.adopted',
      issueId,
      source: 'pr-adoption',
      data: { prNumber: pr.number, headSha, repo: pr.repo },
    });
    return { adopted: true, workspacePath };
  };

  try {
    return await adoptAtHead();
  } catch (err) {
    // An unexpected git or create error still rejects, but is journaled first.
    refuse('create-failed', errorMessage(err));
    throw err;
  }
}
