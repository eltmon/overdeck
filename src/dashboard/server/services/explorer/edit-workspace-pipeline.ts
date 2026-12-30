/**
 * Send an edit workspace through the pipeline (PAN-5191 WI-F8, D-F2, D-F3).
 *
 * The order is fixed: commit, create the GitHub issue, push the commit as
 * `feature/<issue-lower>`, open its PR, remove the edit workspace, adopt.
 * A PR is never opened against an unpushed head, and the edit workspace is
 * removed only after its commit is on the remote, so nothing is lost.
 *
 * Adoption (PAN-4605) builds the pipeline workspace through the paved
 * creation path and starts review. It runs in the background. The webhook
 * for the new PR may adopt it first; `adoptPrAndStartReview` coalesces
 * concurrent calls, and when the workspace already exists this service skips
 * the call.
 *
 * `deps.ensurePr` is required: the route passes `ensurePRExists`, because a
 * service never imports a route module.
 */
import { access } from 'node:fs/promises';
import type { EditWorkspaceCreatePrResult } from '@overdeck/contracts';
import { hostGitEnv } from '../../../../lib/git/folder-git.js';
import { adoptPrAndStartReview } from '../../../../lib/cloister/pr-adoption-review.js';
import { getIssuePrefix } from '../../../../lib/projects.js';
import { isSplitProject, ticketsRepositoryOf } from '../../../../lib/projects/issues-repo.js';
import { getWorkspacePathForIssue } from '../../workspace-paths.js';
import { EditWorkspaceError } from './edit-workspace-errors.js';
import { commitAll, headSha, pushHead, tail } from './edit-workspace-git.js';
import { createGitHubIssue, defaultGh, findBranchPr } from './edit-workspace-gh.js';
import { baseRefFor, type EditWorkspacePrDeps } from './edit-workspace-pr.js';
import { removeEditWorkspace } from './edit-workspace-remove.js';
import { editSupport, resolveEditWorkspace, withEditWorkspaceLock } from './edit-workspace.js';
import { runGit } from './git-exec.js';

export const PIPELINE_ISSUE_FOOTER = 'Created from the Overdeck file explorer.';

export type EnsurePr = (
  issueId: string,
  options: { cwd: string; branchName: string; targetBranch: string; issueTitle?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ created: boolean; prUrl?: string; error?: string }>;

export interface EditWorkspacePipelineDeps extends EditWorkspacePrDeps {
  ensurePr: EnsurePr;
  adopt?: typeof adoptPrAndStartReview;
  pathExists?: (path: string) => Promise<boolean>;
  runGit?: typeof runGit;
}

async function defaultPathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

async function linesOf(cwd: string, args: string[], deps: EditWorkspacePipelineDeps): Promise<string[]> {
  const { code, stdout, stderr } = await (deps.runGit ?? runGit)(cwd, args);
  if (code !== 0) throw new EditWorkspaceError('COMMIT_REFUSED', 422, `Reading the changes failed: ${tail(stderr)}`);
  return stdout.toString('utf8').split(/[\0\n]/).filter(Boolean);
}

/** The person's title becomes the one of the private ticket, so the commit in the code repository only names the change. */
async function publicSubject(cwd: string, deps: EditWorkspacePipelineDeps): Promise<string> {
  const files = [...await linesOf(cwd, ['diff', '--name-only', '-z', 'HEAD'], deps), ...await linesOf(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], deps)].sort();
  return `Edit ${files[0] ?? 'files'}${files.length > 1 ? ` and ${files.length - 1} more` : ''}`;
}

export function sendThroughPipeline(
  workspaceId: string,
  input: { title: string; body: string },
  deps: EditWorkspacePipelineDeps,
): Promise<Extract<EditWorkspaceCreatePrResult, { mode: 'pipeline' }>> {
  return withEditWorkspaceLock(workspaceId, () => sendThroughPipelineLocked(workspaceId, input, deps));
}

async function sendThroughPipelineLocked(
  workspaceId: string,
  input: { title: string; body: string },
  deps: EditWorkspacePipelineDeps,
): Promise<Extract<EditWorkspaceCreatePrResult, { mode: 'pipeline' }>> {
  const { root, row, project } = await resolveEditWorkspace(workspaceId, deps);
  const support = editSupport(project.config);
  const prefix = getIssuePrefix(project.config)?.trim() ?? '';
  if (!support.pipelineSupport.available || !support.repo || prefix === '') {
    throw new EditWorkspaceError('PIPELINE_UNSUPPORTED', 409, support.pipelineSupport.reason ?? 'Pipeline support is unavailable.');
  }
  const repo = support.repo;
  const tickets = ticketsRepositoryOf(project.config);
  const gh = deps.gh ?? defaultGh;
  const editBranch = row.branchName as string;

  const existing = await findBranchPr(gh, repo, editBranch, root.absPath);
  if (existing?.state === 'OPEN') {
    throw new EditWorkspaceError('PR_EXISTS', 409, `This edit workspace already has PR #${existing.number}. Merge or discard it instead.`);
  }

  const isPrivate = isSplitProject(project.config);
  const baseRef = baseRefFor(root.defaultBranch);
  const { committed } = await (deps.commitAll ?? commitAll)(root.absPath, isPrivate ? await publicSubject(root.absPath, deps) : input.title, baseRef);
  // PAN-8090: a failed direct pull request can have left a commit with the title that now becomes the one of the ticket.
  if (isPrivate && !committed && (await linesOf(root.absPath, ['log', '--format=%s', `${baseRef}..HEAD`], deps)).includes(input.title.trim())) {
    throw new EditWorkspaceError('COMMIT_REFUSED', 409, 'An earlier commit of this workspace already has this title, and the title of the ticket stays out of the code repository. Use another title.');
  }

  let issue: { number: number; url: string };
  try {
    issue = await createGitHubIssue(gh, {
      repo: tickets ? `${tickets.owner}/${tickets.repo}` : repo,
      title: input.title,
      body: `${input.body.trimEnd()}\n\n${PIPELINE_ISSUE_FOOTER}`,
      cwd: root.absPath,
    });
  } catch (error) {
    if (error instanceof EditWorkspaceError) throw error;
    throw new EditWorkspaceError('ISSUE_CREATE_FAILED', 502, `Creating the GitHub issue failed: ${messageOf(error)}`);
  }
  const issueId = `${prefix.toUpperCase()}-${issue.number}`;
  const featureBranch = `feature/${issueId.toLowerCase()}`;

  try {
    await (deps.pushHead ?? pushHead)(root.absPath, featureBranch, { setUpstream: false });
  } catch (error) {
    throw new EditWorkspaceError('PUSH_FAILED', 502, `Created ${issueId} (${issue.url}), but ${lowerFirst(messageOf(error))}`);
  }

  const pr = await deps.ensurePr(issueId, { cwd: root.absPath, branchName: featureBranch, targetBranch: root.defaultBranch, issueTitle: input.title, env: await hostGitEnv(root.absPath) });
  const prNumberMatch = pr.prUrl ? /\/pull\/(\d+)/.exec(pr.prUrl) : null;
  if (pr.error || !pr.prUrl || !prNumberMatch) {
    throw new EditWorkspaceError('PR_CREATE_FAILED', 502, `Created ${issueId}, but opening its PR failed: ${pr.error ?? 'no PR URL'}`);
  }
  const prUrl = pr.prUrl;
  const prNumber = Number(prNumberMatch[1]);
  const sha = await (deps.headSha ?? headSha)(root.absPath);

  try {
    await (deps.removeEditWorkspace ?? removeEditWorkspace)(
      { row, primaryPath: project.config.path },
      { force: false, deleteRemoteBranch: false },
    );
  } catch (error) {
    console.warn(`[explorer-edit] removing ${row.name} after pipeline send failed: ${messageOf(error)}`);
  }

  const { workspacePath } = getWorkspacePathForIssue(project.config.path, issueId);
  if (await (deps.pathExists ?? defaultPathExists)(workspacePath)) {
    console.log(`[explorer-edit] ${issueId} already adopted`);
  } else {
    const adopt = deps.adopt ?? adoptPrAndStartReview;
    void adopt({ issueId, number: prNumber, headRef: featureBranch, headSha: sha, repo }, { source: 'api' })
      .then((outcome) => console.log(`[explorer-edit] adoption for ${issueId}: ${outcome.kind}`))
      .catch((error: unknown) => console.warn(`[explorer-edit] adoption for ${issueId} failed: ${messageOf(error)}`));
  }

  return { mode: 'pipeline', issueId, issueUrl: issue.url, prUrl, prNumber };
}
