/**
 * Title and text of every pull request that Overdeck opens for an issue (PAN-8090).
 *
 * The code repository can be open to people who may not read the ticket. A ticket in a repository of its own therefore
 * gives its pull request nothing but its ID: the title and the text are the subjects of the commits. Every other issue
 * gives the title and the criteria of its plan.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { closableIssueNumber, codeRepositoryIssueNumber } from './closing-reference.js';
import { issueReferenceLine } from './issue-pr-reference.js';
import { NEXT_PART_NOTES } from './planning/next-part.js';
import { splitProjectOf } from './projects/issues-repo.js';
import { findTicketText, readTicketFacts } from './projects/ticket-text.js';
import { formatReviewArtifactTitle, readPlanIssueTitle } from './review-artifact-title.js';
import { readWorkspacePlanSync } from './xbrief/io.js';

const execFileAsync = promisify(execFile);

export interface PullRequestText { title: string; body: string }

export interface PullRequestTextInput {
  /** Where the plan is, or null when there is no workspace here. */
  workspacePath: string | null;
  /** The repository with the commits. */
  dir: string | null;
  targetBranch: string;
  /** The trusted git environment of `dir`. */
  env?: NodeJS.ProcessEnv;
  /** The plan as it is in this file (null: none). Left out, it is the plan of the workspace with the state of its items. */
  planPath?: string | null;
  /** The title of the issue, when the caller knows it. Never used for a private ticket. */
  title?: string;
  /** What stands for the issue in the pull requests of its member projects. Never used for a private ticket. */
  issueRef?: string;
}

/** Plans and the commits that `pan sync-main` makes of what is left in the workspace. */
const isBookkeeping = (subject: string): boolean => /^chore\((?:plan|workspace)\)/.test(subject) || /^chore: pre-sync commit\b/.test(subject);

/**
 * The subjects of the commits that the target branch does not have, oldest first. One with ticket text is left out: the
 * push refuses such a commit, but it may have been published before the ticket was private.
 */
async function publicSubjects(issueId: string, { workspacePath, dir, targetBranch, env }: PullRequestTextInput): Promise<string[]> {
  if (!dir) return [];
  try {
    const { stdout } = await execFileAsync('git', ['log', '--reverse', '--no-merges', '--format=%s', `origin/${targetBranch}..HEAD`], {
      cwd: dir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}),
    });
    const subjects = stdout.split('\n').map((subject) => subject.trim()).filter((subject) => subject && !isBookkeeping(subject));
    const facts = subjects.length > 0 ? await readTicketFacts(issueId, workspacePath ?? dir) : null;
    return facts ? subjects.filter((subject) => findTicketText(subject, facts, 'message') === null) : [];
  } catch (error) {
    // The pull request opens all the same: its ID is enough to find the ticket.
    console.warn(`[pull-request-text] ${issueId}: the text has only the ID: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

async function planItems({ workspacePath, planPath }: PullRequestTextInput): Promise<Array<{ status: string; title: string }>> {
  if (planPath) return JSON.parse(await readFile(planPath, 'utf-8'))?.plan?.items ?? [];
  if (planPath === null || !workspacePath) return [];
  return readWorkspacePlanSync(workspacePath)?.plan.items ?? [];
}

/**
 * "Closes #n" where the merge finishes the issue (PAN-8472), and "Part of #n" where the work agent said that it does
 * not: `pan plan next-part` and the close-out read a plan pull request without that line as the finishing one.
 */
async function closingLine(issueId: string, workspacePath: string): Promise<string | null> {
  if (existsSync(join(workspacePath, NEXT_PART_NOTES))) {
    const number = codeRepositoryIssueNumber(issueId);
    return number === null ? null : `Part of #${number}`;
  }
  const number = await closableIssueNumber(issueId);
  return number === null ? null : `Closes #${number}`;
}

export async function buildPullRequestText(issueId: string, input: PullRequestTextInput): Promise<PullRequestText> {
  if (splitProjectOf(issueId)) {
    const subjects = await publicSubjects(issueId, input);
    return {
      title: formatReviewArtifactTitle(issueId.toUpperCase(), subjects[0]),
      body: [issueReferenceLine(issueId), ...(subjects.length > 0 ? ['', ...subjects.map((subject) => `- ${subject}`)] : [])].join('\n'),
    };
  }
  const title = formatReviewArtifactTitle(issueId, input.title ?? (input.workspacePath ? await readPlanIssueTitle(input.workspacePath, input.planPath) : null));
  if (!input.workspacePath) return { title, body: `Automated PR for ${issueId}` };

  const lines = [input.issueRef ? `**Issue:** ${input.issueRef}` : issueReferenceLine(issueId)];
  const closing = input.issueRef ? null : await closingLine(issueId, input.workspacePath);
  if (closing) lines.push('', closing);
  try {
    const items = await planItems(input);
    if (items.length > 0) lines.push('', '## Acceptance Criteria', '', ...items.map((item) => `- [${item.status === 'completed' ? 'x' : ' '}] ${item.title}`));
  } catch { /* body enrichment only */ }
  return { title, body: lines.join('\n') };
}
