/**
 * PAN-7453: tells one session, once, about a pushed branch that keeps a merged
 * issue open.
 *
 * The receiver is the conversation that signed the branch's commits, else the
 * issue's work agent, else the Flywheel, and only one that runs: nothing is
 * started for it. With nobody to tell, nothing is recorded, and the next look
 * tries again. The issue, the branch and its tip are the once-key in the event
 * store, so a restart repeats nothing and a new tip is told again.
 *
 * Only the automatic close-out calls this. `pan close` prints the same holds to
 * the person who runs it.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { emitActivityEntryOnce } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { isAlive } from '../agents/liveness.js';
import { FLYWHEEL_CONVERSATION_SESSION, isFlywheelConversationName } from '../flywheel/constants.js';
import { hostGitEnv } from '../git/folder-git.js';
import { getConversationByTmuxSession } from '../overdeck/conversations.js';
import { defaultBranchForRepo } from '../project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import type { CloseOutHold, HeldBranch } from './close-out-holds.js';

const CALLER = 'close-out:leftover-branch';
const MAX_COMMITS = 10;

export interface LeftoverCommit { sha: string; subject: string; conversation: string | null }

export interface LeftoverBranchDeps {
  /** The branch's own commits, newest first. */
  readCommits: (issueId: string, branch: HeldBranch) => Promise<LeftoverCommit[]>;
  /** The session is a conversation that is not archived. */
  isOpenConversation: (session: string) => boolean;
  isRunning: (session: string) => Promise<boolean>;
  /** False when the key was spent before, or nothing could be stored. */
  spendOnce: (key: string, issueId: string, message: string) => Promise<boolean>;
  tell: (session: string, message: string) => Promise<void>;
}

const defaultDeps: LeftoverBranchDeps = {
  readCommits: async (issueId, { repoPath, sha }) => {
    const env = await hostGitEnv(repoPath);
    const owner = resolveProjectFromIssueSync(issueId);
    const base = defaultBranchForRepo(owner && getProjectSync(owner.projectKey), repoPath);
    const { stdout } = await promisify(execFile)('git', [
      'log', '--no-merges', `--max-count=${MAX_COMMITS}`, '--format=%h%x00%s%x00%(trailers:key=Overdeck-Conversation,valueonly,separator=%x2C)',
      sha, '--not', `origin/${base}`,
    ], { cwd: repoPath, timeout: 30_000, ...(env ? { env } : {}) });
    return stdout.split('\n').filter(Boolean).map((line) => {
      const [short = '', subject = '', trailer = ''] = line.split('\0');
      return { sha: short, subject, conversation: trailer.split(',').at(-1)?.trim() || null };
    });
  },
  isOpenConversation: (session) => getConversationByTmuxSession(session) !== null,
  isRunning: async (session) => (await isAlive(session)).alive,
  spendOnce: async (key, issueId, message) =>
    ['appended', 'unconfirmed'].includes(await emitActivityEntryOnce({ id: key, source: 'cloister', level: 'info', audience: 'diagnostic', issueId, message })),
  tell: async (session, message) => {
    const delivery = await deliverAgentMessage(session, message, CALLER);
    if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
  },
};

async function receiverOf(issueId: string, commits: readonly LeftoverCommit[], deps: LeftoverBranchDeps): Promise<string | null> {
  const signed = [...new Set(commits.flatMap(({ conversation }) => conversation ?? []))]
    .filter((session) => !isFlywheelConversationName(session) && deps.isOpenConversation(session));
  for (const session of [...signed, `agent-${issueId.toLowerCase()}`, FLYWHEEL_CONVERSATION_SESSION]) {
    if (await deps.isRunning(session)) return session;
  }
  return null;
}

function messageFor(issueId: string, branch: HeldBranch, commits: readonly LeftoverCommit[]): string {
  return [
    `[Deacon] ${issueId} is merged but stays open: the pushed branch ${branch.name} has commits that are in no merged pull request of the issue.`,
    ...commits.map(({ sha, subject }) => `- ${sha} ${subject.slice(0, 120)}`),
    'If the work is still needed, open a pull request for the branch. If it is not, tell the Flywheel that the branch can go; an agent cannot delete a pushed branch.',
    'Overdeck looks again when the issue or one of its pull requests changes, otherwise after some hours, and then closes the issue by itself. You get this message once for these commits.',
  ].join('\n');
}

/** Never throws: a message that cannot be sent changes nothing about the holds. */
export async function tellAboutLeftoverBranches(issueId: string, holds: readonly CloseOutHold[], overrides: Partial<LeftoverBranchDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  for (const { branch } of holds) {
    if (!branch) continue;
    try {
      const commits = await deps.readCommits(issueId, branch).catch(() => []);
      const receiver = await receiverOf(issueId, commits, deps);
      if (!receiver) continue;
      // Spent before the message goes out, so one that fails is not sent again at every look.
      const key = `close-out-branch:${issueId}:${branch.name}:${branch.sha}`;
      if (await deps.spendOnce(key, issueId, `Told ${receiver} that ${branch.name} keeps ${issueId} open`)) await deps.tell(receiver, messageFor(issueId, branch, commits));
    } catch (error) {
      console.warn(`[close-out] could not tell anyone about ${branch.name} of ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
