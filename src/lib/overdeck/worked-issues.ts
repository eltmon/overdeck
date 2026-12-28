/**
 * The issues each live conversation worked on (PAN-7562).
 *
 * A conversation builds many issues and is linked to one of them at most, so the
 * issue link does not tell what it builds now. `issue-conversations.ts` answers
 * "who worked on this issue" for one issue page; this read answers the reverse
 * for a page of conversation rows, by the same rule:
 *
 * - `commits`: it signed a commit that a branch of the issue holds, pushed or not.
 * - `pull-request`: it opened the issue's pull request or was given it.
 * - `workspace`: it ran `pan workspace create` for the issue (PAN-7582), which
 *   names it before its first commit.
 * - `issue`: it is linked to the issue.
 *
 * A message that names an issue is no evidence: many are about the work of
 * somebody else. Git runs only after a branch moved (`ref-store-memo.ts`), and
 * nothing here opens a transcript or asks the forge.
 */
import type { PullRequestLink, WorkedIssue } from '@overdeck/contracts';

import { isFlywheelConversationName } from '../flywheel/constants.js';
import { createRefStoreMemo } from '../git/ref-store-memo.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import { expandHome } from '../projects/path-containment.js';
import { findProjectByPath, getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { listWorkspaceCreators } from '../workspaces/resolver.js';
import type { LegacyConversation } from './conversations.js';
import { gitRefusalLasts } from './feature-branch-cache.js';
import { git } from './issue-conversations.js';
import { RALLY_ID } from '../issue-id-pattern.js';

/** By conversation name, newest first. A conversation without evidence is absent. */
export type WorkedIssuesByConversation = Map<string, WorkedIssue[]>;

interface Clone {
  repoPath: string;
  targetBranch: string;
}

/** The newest commit that a session signed on a branch of the issue. */
interface SignedWork {
  session: string;
  issueId: string;
  atMs: number;
}

/** Strongest first. */
const KINDS: readonly WorkedIssue['by'][] = ['commits', 'pull-request', 'workspace', 'issue'];
/** Like a commit, a workspace counts for 30 days: one given up is no work. */
const WORKSPACE_COUNTS_MS = 30 * 24 * 60 * 60 * 1000;
/** The refs that the stamp of `createRefStoreMemo` covers. A wider pattern would keep an old answer. */
const BRANCH_PATTERNS = ['refs/heads', 'refs/remotes/origin'].flatMap((base) => [`${base}/*`, `${base}/feature/`, `${base}/strike/`]);

const signedWork = createRefStoreMemo<readonly SignedWork[]>();

export function _resetWorkedIssuesForTests(): void {
  signedWork.clear();
}

const RALLY_BRANCH = new RegExp(`^(?:feature|strike)/(${RALLY_ID})(?:-|$)`, 'i');
const ISSUE_BRANCH = /^(?:(?:feature|strike)\/)?([a-z][a-z0-9]*-\d+)(?:-|$)/i;

/**
 * The issue of a branch: `feature/<id>`, `strike/<id>` or `<id>`, each also with `-<anything>` after it.
 * A Rally id counts only behind `feature/` or `strike/`: `f5-key-handling` is no issue.
 */
export function issueOfBranch(branch: string): string | null {
  return (RALLY_BRANCH.exec(branch) ?? ISSUE_BRANCH.exec(branch))?.[1]?.toUpperCase() ?? null;
}

/**
 * The signed commits on the clone's branches that the target branch does not have.
 *
 * A commit counts for every issue whose branch holds it. The issue whose newest tip
 * holds fewer commits comes first: that is the base of a stack. An older tip does not
 * count, because `origin` keeps the commits from before a rebase until the next push.
 */
async function readSignedWork({ repoPath, targetBranch }: Clone): Promise<SignedWork[]> {
  const target = `refs/remotes/origin/${targetBranch}`;
  const refs = await git(repoPath, [
    'for-each-ref', '--sort=-committerdate', '--count=500', `--no-merged=${target}`, '--format=%(objectname) %(refname)', ...BRANCH_PATTERNS,
  ]);
  const tipsByIssue = new Map<string, Set<string>>();
  for (const line of refs.split('\n')) {
    const [tip = '', ref = ''] = line.split(' ');
    const issueId = issueOfBranch(ref.replace(/^refs\/(?:heads|remotes\/origin)\//, ''));
    if (issueId) tipsByIssue.set(issueId, (tipsByIssue.get(issueId) ?? new Set()).add(tip));
  }
  if (tipsByIssue.size === 0) return [];

  // By object name, so that a branch that moves between the two gits changes nothing.
  // The merges stay in, because the walk below needs their parents.
  const log = await git(repoPath, [
    'log', ...new Set([...tipsByIssue.values()].flatMap((tips) => [...tips])), '--not', target, '--since=30.days', '--max-count=4000',
    '--format=%H%x1f%P%x1f%ct%x1f%(trailers:key=Overdeck-Conversation,valueonly,separator=%x2C)', '--',
  ]);
  const commits = new Map<string, { parents: string[]; atMs: number; signers: string[] }>();
  for (const line of log.split('\n')) {
    const [hash = '', parents = '', seconds = '', signers = ''] = line.split('\x1f');
    if (!hash) continue;
    commits.set(hash, {
      parents: parents.split(' ').filter(Boolean),
      atMs: Number(seconds) * 1000,
      signers: signers.split(',').map((signer) => signer.trim()).filter(Boolean),
    });
  }

  const byIssue = [...tipsByIssue].map(([issueId, tips]) => {
    const newest = new Map<string, number>();
    const visited = new Set<string>();
    let held: number | undefined;
    // `for-each-ref` gave the newest tip first.
    for (const tip of tips) {
      const open = [tip];
      for (let hash = open.pop(); hash !== undefined; hash = open.pop()) {
        const commit = commits.get(hash);
        if (!commit || visited.has(hash)) continue;
        visited.add(hash);
        open.push(...commit.parents);
        if (commit.parents.length > 1) continue;
        for (const session of commit.signers) newest.set(session, Math.max(commit.atMs, newest.get(session) ?? 0));
      }
      held ??= visited.size;
    }
    return { held: held ?? 0, work: [...newest].map(([session, atMs]): SignedWork => ({ session, issueId, atMs })) };
  });
  return byIssue.sort((a, b) => a.held - b.held).flatMap(({ work }) => work);
}

/** A clone that git cannot read has no signed work. */
async function signedWorkOf(clone: Clone): Promise<readonly SignedWork[]> {
  try {
    return await signedWork(clone.repoPath, `worked-issues ${clone.targetBranch}`, () => readSignedWork(clone).catch((error: unknown) => {
      // No target branch, for one: kept like an answer, or git would run for every list.
      if (gitRefusalLasts(error)) return [];
      throw error;
    }));
  } catch {
    return [];
  }
}

function clonesOf(row: LegacyConversation): Clone[] {
  const project = (row.projectKey ? getProjectSync(row.projectKey) : null) ?? findProjectByPath(row.cwd);
  if (!project) return [];
  // `~` is expanded here, because the memo reads the path too. The issue ID only names a source branch, which is not used here.
  return resolveConfiguredRepos(row.projectKey ?? project.name, expandHome(project.path), project, row.issueId ?? '');
}

/** The issues that the live conversations among `rows` worked on. `links` holds their pull requests, by name. */
export async function readWorkedIssues(
  rows: readonly LegacyConversation[],
  links: ReadonlyMap<string, readonly PullRequestLink[]>,
): Promise<WorkedIssuesByConversation> {
  const reads = new Map<string, Promise<readonly SignedWork[]>>();
  const known = new Map<string, boolean>();
  const isKnown = (issueId: string): boolean => {
    if (!known.has(issueId)) known.set(issueId, resolveProjectFromIssueSync(issueId) !== null);
    return known.get(issueId)!;
  };

  const creators = listWorkspaceCreators().filter(({ createdAt }) => Date.now() - createdAt < WORKSPACE_COUNTS_MS);

  // The Flywheel and the sequencer touch every issue and build none.
  const live = rows.filter((row) => row.status === 'active' && !isFlywheelConversationName(row.name) && !row.name.startsWith('sequencer-'));
  const found = await Promise.all(live.map(async (row): Promise<[string, WorkedIssue[]]> => {
    const byIssue = new Map<string, { atMs: number; by: WorkedIssue['by'] }>();
    const add = (issueId: string | null | undefined, atMs: number, by: WorkedIssue['by']): void => {
      const id = issueId?.toUpperCase();
      if (!id || !Number.isFinite(atMs) || !isKnown(id)) return;
      const held = byIssue.get(id);
      byIssue.set(id, {
        atMs: Math.max(atMs, held?.atMs ?? 0),
        by: held && KINDS.indexOf(held.by) < KINDS.indexOf(by) ? held.by : by,
      });
    };

    const sessions = new Set([row.tmuxSession, row.name, `conv-${row.name}`]);
    const signed = await Promise.all(clonesOf(row).map((clone) => {
      const read = reads.get(clone.repoPath) ?? signedWorkOf(clone);
      reads.set(clone.repoPath, read);
      return read;
    }));
    for (const work of signed.flat()) if (sessions.has(work.session)) add(work.issueId, work.atMs, 'commits');
    // A lane's parent owns the work, unless the lane wrote commits itself.
    if (!row.laneRole) {
      for (const link of links.get(row.name) ?? []) {
        // A `branch` link only says that a folder had the branch checked out.
        if (link.dismissedAt !== null || link.source === 'branch') continue;
        add(issueOfBranch(link.snapshot?.headBranch ?? ''), Date.parse(link.linkedAt), 'pull-request');
      }
      for (const made of creators) if (sessions.has(made.createdBy)) add(made.issueId, made.createdAt, 'workspace');
      add(row.issueId, Date.parse(row.createdAt), 'issue');
    }

    const issues = [...byIssue]
      .sort(([, a], [, b]) => b.atMs - a.atMs || KINDS.indexOf(a.by) - KINDS.indexOf(b.by))
      .map(([issueId, { atMs, by }]): WorkedIssue => ({ issueId, at: new Date(atMs).toISOString(), by }));
    return [row.name, issues];
  }));
  return new Map(found.filter(([, issues]) => issues.length > 0));
}
