/**
 * PAN-8021: what the automatic close-out (`auto-close-out-deps.ts`) asks about an
 * issue that ends on this computer. Its merge is a record of the server, in any
 * tracker, so no list of labels or pull requests has it. Its delay counts from
 * the merge, because nothing is deployed.
 */
import { getRallyConfig } from '../../dashboard/server/services/tracker-config.js';
import type { LifecycleContext } from '../lifecycle/types.js';
import { dodRowResult, type DodRowResult } from '../lifecycle/dod.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { localLanding } from '../overdeck/derived-local-review.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { resolveGitHubIssue, resolveTrackerType } from '../tracker-utils.js';
import type { AutoCloseOutMerge, AutoCloseOutWait } from './auto-close-out-patrol.js';
import { defaultGetIssueLabels } from './auto-merge-eligibility.js';
import type { AutoCloseOutCandidate } from './closed-by-reference.js';
import { readLiveTrackerIssueState } from './issue-closed.js';
import { listLocallyMergedIssues, listLocalPipelineRecords, newestLocalMerge } from './local-pipeline-records.js';
import { readPipelineJournal } from './pipeline-journal.js';

const VERIFYING_ON_MAIN_LABEL = 'verifying-on-main';

/** Whether the issue's own records can answer for it. A look at the database, without git. */
export function mayEndHere(issueId: string): boolean {
  return issueStaysLocal(issueId) || newestLocalMerge(listLocalPipelineRecords(issueId)) !== null;
}

/** What says that an issue began something new after its merge, or that its close-out is done. */
const AFTER_MERGE: ReadonlySet<string> = new Set(['close-out.completed', 'reopen.reset', 'handoff.started', 'review.requested']);

/**
 * The issues merged here whose close-out did not run: the workspace's journal has
 * no such entry since the newest `merged` record. A finished one has no
 * workspace, or says so, and a reopened one has started again. The journal's own
 * `merge.completed` is not asked, because the dashboard writes it once per issue
 * and process, so a second merge has none. Whether the ticket is still open is
 * asked right before the close-out, so an old issue costs no question.
 */
export function listLocallyMergedCandidates(): AutoCloseOutCandidate[] {
  return listLocallyMergedIssues().flatMap((issueId): AutoCloseOutCandidate[] => {
    const workspace = getIssueWorkspacePath(issueId);
    const merge = newestLocalMerge(listLocalPipelineRecords(issueId));
    if (!workspace || !merge) return [];
    const wentOn = readPipelineJournal(workspace).some(({ type, at }) => AFTER_MERGE.has(type) && Date.parse(at) > merge.recordedAt);
    return wentOn ? [] : [{ issueId, labels: [] }];
  });
}

/** Null when the forge has to answer. */
export async function readLocalMergeTime(issueId: string): Promise<AutoCloseOutMerge | AutoCloseOutWait | null> {
  const landing = await localLanding(issueId);
  if (!landing) return null;
  if (!landing.merged || !landing.record) return { waitingOn: landing.reason };
  return { mergedAt: new Date(landing.record.recordedAt).toISOString(), ...(landing.record.mergeCommit ? { mergeCommit: landing.record.mergeCommit } : {}) };
}

/** The context `pan close` would build, for an issue in any tracker. */
export function localCloseOutContext(issueId: string): LifecycleContext | null {
  const project = resolveProjectFromIssueSync(issueId);
  if (!project) return null;
  const github = resolveGitHubIssue(issueId);
  const rally = resolveTrackerType(issueId) === 'rally' ? getRallyConfig() : null;
  return {
    issueId,
    projectPath: project.projectPath,
    projectName: project.projectName,
    ...(github.isGitHub ? { github: { owner: github.owner, repo: github.repo, number: github.number } } : {}),
    ...(rally ? { rally: { apiKey: rally.apiKey, server: rally.server, workspace: rally.workspace, project: rally.project } } : {}),
  };
}

export const localDeployRow = (): DodRowResult => dodRowResult('deploy', 'skip', 'the change was merged on this computer and is not deployed');

/**
 * The labels of the open ticket now, or null when it is closed. Without the
 * label of the phase that ends here: the candidate has no labels from a list, so
 * the patrol would read it as new work.
 */
export async function readOpenLocalLabels(issueId: string): Promise<string[] | null> {
  if (await readLiveTrackerIssueState(issueId) !== 'open') return null;
  return (await defaultGetIssueLabels(issueId)).filter((label) => label.toLowerCase() !== VERIFYING_ON_MAIN_LABEL);
}
