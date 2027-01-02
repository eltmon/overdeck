/**
 * PAN-7580: takes care of refused merges that nobody was told about yet.
 *
 * - A workflow file that GitHub does not let Overdeck write: the issue's agent
 *   is asked once per head to merge the target branch.
 * - A workspace that is not at the reviewed head (PAN-8279): the agent is asked
 *   once per head to push its commits for a review, or to catch up.
 * - No agent, or nothing moved for 45 minutes: `merge.refusal-escalated`, which
 *   puts the issue in "Needs you".
 * - A merge that is tried again for 45 minutes: the same entry. The tries go on.
 *
 * It runs in the merge queue's tick, which no freeze of the Deacon stops, and
 * reads journals only. After one look at all journals at the start it knows the
 * issues with an open refusal, and reads no other journal.
 */
import { existsSync } from 'node:fs';

import { getIssuePause } from '../agents/agent-state.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { isIssueOurs } from '../projects/responsible.js';
import { listWorkspaces } from '../workspaces/resolver.js';
import { deliverRepair } from './conflict-repair.js';
import { resolveIssueFeedbackTarget } from './feedback-target.js';
import { type MergeRefusal, openMergeRefusal, PASSING_REASON_LIMIT_MS, shortHead } from './merge-refusal.js';
import { appendPipelineEntry, type PipelineJournalEntry, pipelineJournalPath, readPipelineJournal } from './pipeline-journal.js';

/** How long the agent has for a new head. */
export const REFUSAL_REPAIR_GRACE_MS = 45 * 60_000;
const SOURCE = 'merge-refusal';
const SCAN_PER_TURN = 50;

export interface MergeRefusalRepairDeps {
  listWorkspaces?: () => ReadonlyArray<{ issueId?: string | null; path: string }>;
  readJournal?: (workspacePath: string) => PipelineJournalEntry[];
  appendEntry?: typeof appendPipelineEntry;
  isPaused?: (issueId: string) => boolean;
  /** Whether agents may be messaged now: not while the Deacon is frozen or conflict repair is switched off. */
  mayMessage?: () => boolean;
  /** The pull request as far as it is known without asking GitHub; null when it is not. */
  knownPullRequest?: (prUrl: string | null) => { open: boolean; head: string | null } | null;
  resolveTarget?: typeof resolveIssueFeedbackTarget;
  deliver?: typeof deliverRepair;
  now?: () => number;
  log?: (message: string) => void;
}

/** Issues whose newest refusal may be open, and their workspace. Null until the journals were looked through once. */
let open: Map<string, string> | null = null;
/** Refusals journaled before that look was over. */
const early = new Map<string, string>();
let running = false;

/** A refusal was journaled: the next tick looks at it. */
export function noteMergeRefusal(issueId: string, workspacePath: string | null | undefined): void {
  if (workspacePath) (open ?? early).set(issueId.toUpperCase(), workspacePath);
}

export function resetMergeRefusalsForTests(): void {
  open = null;
  early.clear();
  running = false;
}

function knownPullRequest(prUrl: string | null): { open: boolean; head: string | null } | null {
  const [, repository, number] = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(prUrl ?? '') ?? [];
  const known = repository ? gitHubLocalState()?.pullRequest(repository, Number(number)) : null;
  return known ? { open: known.value.state === 'open', head: shortHead(known.value.headSha) } : null;
}

function pullRequestName(refusal: MergeRefusal): string {
  const pr = /\/pull\/(\d+)/.exec(refusal.prUrl ?? '')?.[1];
  return pr ? `PR #${pr}` : 'the pull request';
}

export function buildWorkflowMergePrompt(issueId: string, refusal: MergeRefusal): string {
  const files = refusal.workflowFiles?.files.join(', ') || 'a workflow file';
  const pullRequest = pullRequestName(refusal);
  const operatorPushes = issuePushPolicy(issueId) === 'operator'; // PAN-7128: only the operator pushes this branch.
  return [
    `MERGE MAIN INTO YOUR BRANCH: ${pullRequest} of ${issueId}${refusal.head ? ` (head ${refusal.head})` : ''} is approved, but GitHub refuses to merge it.`,
    `Main and your branch both changed ${files}. The merge would write a new version of it, and Overdeck's GitHub App may not do that. Once your branch contains main, the merge takes over your version, and that is allowed.`,
    '',
    '0. Commit or discard any uncommitted work first (never git stash).',
    `1. Run \`pan sync-main ${issueId}\` (it does not push).`,
    `2. Read ${files} after the merge: the changes of both sides must be in it.`,
    operatorPushes
      ? `3. Commit locally, then run \`pan done ${issueId}\`; the operator pushes the new head.`
      : `3. Push the branch, then run \`pan review request ${issueId}\`. The new head needs a fresh approval and green checks.`,
    '',
    'If GitHub refuses your push for the same reason, do not try another credential. Run:',
    `pan ask ${issueId} "${pullRequest} is approved and stuck: GitHub does not let Overdeck change ${files}. Please open it on GitHub and press Merge there." --option "I have merged it" --option "Leave it open"`,
  ].join('\n');
}

/** PAN-8279: the agent never presses Merge itself; it gets a review of its commits, or asks the operator. */
export function buildUnreviewedWorkspacePrompt(issueId: string, refusal: MergeRefusal): string {
  const pullRequest = pullRequestName(refusal);
  const operatorPushes = issuePushPolicy(issueId) === 'operator'; // PAN-7128: only the operator pushes this branch.
  const branch = 'origin/$(git branch --show-current)';
  return [
    `YOUR WORKSPACE STOPS THE MERGE: ${pullRequest} of ${issueId}${refusal.head ? ` (head ${refusal.head})` : ''} is approved, but it was not merged.`,
    `The reason: ${refusal.reason}`,
    '',
    '0. If the issue has several repositories, do this in the one that the reason names.',
    '1. Commit or discard any uncommitted work first (never git stash).',
    '2. Run `git fetch origin`, then `git status -sb`. It says whether the workspace is ahead of the pushed branch or behind it.',
    '3. Ahead: these commits need a review. First undo with `git revert` what does not belong to the issue. '
      + `If the workspace is behind as well, run \`git merge ${branch}\`. `
      + (operatorPushes
        ? `Commit locally, then run \`pan done ${issueId}\`; the operator pushes the new head.`
        : `Push the branch, then run \`pan review request ${issueId}\`. The new head needs a fresh approval and green checks.`),
    `4. Behind only, or at the same commit: run \`git merge --ff-only ${branch}\`, then:`,
    `pan ask ${issueId} "${pullRequest} is approved, and its workspace is at its head again. Please press Merge on the issue page." --option "I have merged it" --option "Leave it open"`,
  ].join('\n');
}

const sameHead = (entry: PipelineJournalEntry, head: string | null): boolean => (entry.data?.['head'] ?? null) === head;

async function settle(issueId: string, workspacePath: string, deps: MergeRefusalRepairDeps): Promise<string | null> {
  const read = deps.readJournal ?? readPipelineJournal;
  const append = deps.appendEntry ?? appendPipelineEntry;
  const now = (deps.now ?? Date.now)();
  const entries = read(workspacePath);
  const refusal = openMergeRefusal(entries);
  const known = refusal && (deps.knownPullRequest ?? knownPullRequest)(refusal.prUrl);
  if (!refusal || known?.open === false) {
    open!.delete(issueId);
    return null;
  }
  // A pause is the operator's own word that nothing happens here.
  if (refusal.escalated !== null || (deps.isPaused ?? ((id) => getIssuePause(id).status !== 'unpaused'))(issueId)) return null;
  const escalate = (reason: string): string => {
    append(workspacePath, { type: 'merge.refusal-escalated', issueId, source: SOURCE, data: { reason, ...(refusal.head ? { head: refusal.head } : {}) } });
    return `needs a person: ${reason}`;
  };

  if (refusal.passing) {
    return now - Date.parse(refusal.passing.since) >= PASSING_REASON_LIMIT_MS ? escalate(`still ${refusal.passing.reason} after 45 minutes`) : null;
  }
  if (!refusal.workflowFiles && !refusal.unreviewedWorkspace) return null; // "Needs you" shows it already.
  // The new head is there, and its review and checks are under way.
  if (known?.head && refusal.head && known.head !== refusal.head) return null;

  // An earlier refusal of the same head counts too: somebody tried the merge again.
  const asked = entries.filter((entry) => entry.type === 'merge.repair-requested' && sameHead(entry, refusal.head)).at(-1);
  if (asked) {
    const givenUp = entries.some((entry) => entry.type === 'merge.refusal-escalated' && sameHead(entry, refusal.head));
    return givenUp || now - Date.parse(asked.at) >= REFUSAL_REPAIR_GRACE_MS ? escalate('the agent was asked, and there is no new head') : null;
  }
  if (!(deps.mayMessage ?? (() => !isDeaconGloballyPaused() && process.env.OVERDECK_DISABLE_CONFLICT_REPAIR !== '1'))()) {
    return escalate('agents may not be messaged now');
  }
  const target = await (deps.resolveTarget ?? resolveIssueFeedbackTarget)(issueId);
  if ('waitsForMemory' in target) return null; // Nothing is journaled, so the next pass asks again.
  if ('needsYou' in target) return escalate('no agent can be reached');
  const prompt = refusal.workflowFiles ? buildWorkflowMergePrompt(issueId, refusal) : buildUnreviewedWorkspacePrompt(issueId, refusal);
  let failure: string | null = null;
  try {
    const key = `merge-refusal:${issueId.toLowerCase()}:${refusal.head ?? refusal.at}`;
    const outcome = await (deps.deliver ?? deliverRepair)(target.agentId, prompt, key, SOURCE);
    if (!outcome.delivered && !outcome.queuedToMail) failure = outcome.reason ?? 'delivery was not accepted';
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure !== null) {
    (deps.log ?? console.log)(`[merge-refusal] ${issueId}: the message to ${target.agentId} failed: ${failure}`);
    return escalate('no agent can be reached');
  }
  append(workspacePath, { type: 'merge.repair-requested', issueId, source: SOURCE, data: { agentId: target.agentId, ...(refusal.head ? { head: refusal.head } : {}) } });
  return `asked ${target.agentId} ${refusal.workflowFiles ? 'to merge main' : 'about its workspace, which is not at the reviewed head'}`;
}

/** Look through every journal once, a few at a time. */
async function firstLook(deps: MergeRefusalRepairDeps): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let looked = 0;
  for (const { issueId, path } of (deps.listWorkspaces ?? (() => listWorkspaces()))()) {
    if ((looked += 1) % SCAN_PER_TURN === 0) await new Promise<void>((resolve) => { setImmediate(resolve); });
    if (!issueId || (!deps.readJournal && !existsSync(pipelineJournalPath(path)))) continue;
    if (openMergeRefusal((deps.readJournal ?? readPipelineJournal)(path))) found.set(issueId.toUpperCase(), path);
  }
  for (const [issueId, path] of early) found.set(issueId, path);
  early.clear();
  return found;
}

/** One pass over the open refusals. Never throws, and one issue's failure does not stop the others. */
export async function tickMergeRefusals(deps: MergeRefusalRepairDeps = {}): Promise<string[]> {
  if (running) return [];
  running = true;
  const actions: string[] = [];
  const log = deps.log ?? console.log;
  try {
    open ??= await firstLook(deps);
    for (const [issueId, workspacePath] of [...open]) {
      if (!isIssueOurs(issueId)) continue;
      try {
        const action = await settle(issueId, workspacePath, deps);
        if (action) actions.push(`${issueId}: ${action}`);
      } catch (error) {
        log(`[merge-refusal] ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    log(`[merge-refusal] the journals could not be looked through: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    running = false;
  }
  for (const action of actions) log(`[merge-refusal] ${action}`);
  return actions;
}
