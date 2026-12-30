/**
 * PAN-7222: who wrote the commits under review, when the issue has no live agent.
 *
 * A pull request can come from a conversation that belongs to another issue or
 * to none. Every commit such a conversation makes names it
 * (`Overdeck-Conversation: conv-…`, added by its git shim), so feedback goes
 * there. When it is gone, feedback goes to the conversation that started it.
 *
 * A trailer is text in a commit, so it proves nothing by itself: only a live
 * conversation of the issue's own project is an answer. Never throws.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { isAlive } from '../agents/liveness.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import type { RuntimeName } from '../runtimes/types.js';
import { issueStaysLocal } from '../projects/stays-local.js';

const execFileAsync = promisify(execFile);
const MAX_COMMITS = 50;
/** How many starters are asked, one after the other. */
const MAX_STARTERS = 5;

export interface AuthorConversation {
  name: string;
  tmuxSession: string | null;
  harness: RuntimeName | null;
  projectKey: string | null;
}

export interface CommitAuthorDeps {
  /** The conversation trailers of the branch's own commits, newest first. */
  readTrailers?: (issueId: string) => Promise<string[]>;
  /** The project whose conversations count; the issue's own by default. */
  projectKey?: string;
  findConversation?: (trailer: string) => Promise<AuthorConversation | null>;
  /** The conversation that started this one, or null. */
  findStarter?: (name: string) => Promise<AuthorConversation | null>;
  alive?: (session: string, harness: RuntimeName) => Promise<boolean>;
}

async function readBranchTrailers(issueId: string): Promise<string[]> {
  const [repo, ...others] = resolveProjectReposForIssue(issueId) ?? [];
  // A polyrepo issue has a branch per repository; its feedback goes to the work agent.
  if (!repo || others.length > 0) return [];
  const refs = issueStaysLocal(issueId) ? 'refs/heads' : 'refs/remotes/origin';
  const { stdout } = await execFileAsync('git', [
    'log', '--no-merges', `--max-count=${MAX_COMMITS}`, '--format=%(trailers:key=Overdeck-Conversation,valueonly)',
    `${refs}/${repo.sourceBranch}`, '--not', `${refs}/${repo.targetBranch}`, '--',
  ], { cwd: repo.repoPath, env: await hostGitEnv(repo.repoPath), encoding: 'utf-8', timeout: 15_000 });
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** The live session feedback for the issue goes to: an author of its commits, else who started that author. */
export async function findCommitAuthorConversation(issueId: string, deps: CommitAuthorDeps = {}): Promise<string | null> {
  try {
    const projectKey = deps.projectKey ?? resolveProjectFromIssueSync(issueId)?.projectKey;
    if (!projectKey) return null;
    const rows = async () => import('../overdeck/conversations.js');
    const findConversation = deps.findConversation ?? (async (trailer) => (await rows()).getConversationByTmuxSession(trailer));
    const findStarter = deps.findStarter ?? (async (name) => (await rows()).getConversationStarter(name));
    const alive = deps.alive ?? (async (session, harness) => (await isAlive(session, { readHarness: () => harness })).alive);

    const asked = new Set<string>();
    const liveSession = async (conversation: AuthorConversation): Promise<string | null> => {
      if (asked.has(conversation.name) || conversation.projectKey !== projectKey) return null;
      asked.add(conversation.name);
      const session = conversation.tmuxSession || `conv-${conversation.name}`;
      return await alive(session, conversation.harness ?? 'claude-code') ? session : null;
    };

    const authors: AuthorConversation[] = [];
    for (const trailer of new Set(await (deps.readTrailers ?? readBranchTrailers)(issueId))) {
      const author = await findConversation(trailer);
      if (!author) continue;
      const session = await liveSession(author);
      if (session) return session;
      authors.push(author);
    }
    for (const author of authors) {
      let starter = await findStarter(author.name);
      for (let step = 0; starter && step < MAX_STARTERS; step += 1) {
        const session = await liveSession(starter);
        if (session) return session;
        starter = await findStarter(starter.name);
      }
    }
  } catch (err) {
    console.warn(`[feedback-target] Could not find who wrote the commits of ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return null;
}
