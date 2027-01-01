/**
 * PAN-8191: which project and which issue of Overdeck an address belongs to. Part of `work-dispatch.ts`.
 *
 * It answers one project or a reason, and never the first of several that fit:
 *
 * - A GitHub issue and a row of a GitHub project: the project that keeps its issues in that repository (`mapGitHubIssue`).
 * - A Linear or Jira ticket, and an Overdeck id: the home of the ticket. The site of a Jira address has to be the project's.
 * - A pull request or a merge request: a project with that repository. Its issue is the one its branch is named for, and only
 *   when the branch is in that repository: anybody can name a branch of a fork.
 * - A GitLab issue: a project with that repository. Overdeck cannot start work on GitLab issues, so it is read only.
 *
 * What could not be read is `unreadable`, because "no issue stands behind it" would be a guess.
 */
import {
  isConfiguredPullRequestRepo,
  type ManagedBotWorkMode,
  type ManagedBotWorkProvider,
  type ManagedBotWorkRef,
  type ManagedBotWorkTarget,
  parseManagedBotWorkTarget,
  type ParsedPullRequestRef,
  type PullRequestRepo,
  repoFromRemoteUrl,
  resolveTrackerIssueId,
} from '@overdeck/contracts';

import { viewGitLabIssue, viewGitLabMr } from '../../../../lib/cloister/gitlab-mr-readers.js';
import { withGitHubEvent } from '../../../../lib/github-quota/event.js';
import { runGh } from '../../../../lib/github-quota/run-gh.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { issueHomeStatus, type IssueHomeStatus } from '../../../../lib/issue-home.js';
import { resolveConversationPullRequestRepos } from '../../../../lib/overdeck/conversation-pull-request-commands.js';
import { issueIdFromBranch } from '../../../../lib/overdeck/derived-issue-state.js';
import { issueTrackerOf, projectIssuePrefixes } from '../../../../lib/project-tracker-type.js';
import { getProjectSync, listProjectsSync, type ProjectConfig } from '../../../../lib/projects.js';
import { jiraSiteOf } from '../../../../lib/tracker/jira-config.js';
import { githubProjectLookups, type GitHubProjectLookups, mapGitHubIssue } from '../factory-github.js';
import { resolveMissingIssue } from '../issue-title-fallback.js';

export interface ManagedBotWorkText {
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
}

/** What a target is looked up in. */
export interface ManagedBotWorkSources {
  projects: () => ReadonlyArray<{ readonly key: string; readonly config: ProjectConfig }>;
  github: GitHubProjectLookups;
  home: (issueId: string) => IssueHomeStatus;
  repositoriesOf: (projectKey: string) => Promise<readonly PullRequestRepo[]>;
  /** `branch` is null for one in a fork. Null when it could not be read now. */
  pullRequest: (ref: ParsedPullRequestRef) => Promise<{ readonly title: string; readonly branch: string | null } | null>;
  /** Null when it could not be read now. */
  issueText: (issueId: string) => Promise<ManagedBotWorkText | null>;
  gitLabIssueText: (host: string, repository: string, number: number) => Promise<Omit<ManagedBotWorkText, 'url'> | null>;
}

export interface ResolvedManagedBotWork {
  readonly target: ManagedBotWorkTarget;
  /** The provider with the repository or the site and the number. */
  readonly targetKey: string;
  /** The project here. */
  readonly projectKey: string;
  readonly issueId: string | null;
  readonly mode: ManagedBotWorkMode;
  /** What the target says. It was written outside. */
  readonly text: () => Promise<ManagedBotWorkText | null>;
}

export type ManagedBotWorkUnresolved = 'unknown-target' | 'row-without-issue' | 'no-project' | 'ambiguous-project' | 'unreadable';

type Result = ResolvedManagedBotWork | { readonly unresolved: ManagedBotWorkUnresolved };

const no = (unresolved: ManagedBotWorkUnresolved): Result => ({ unresolved });

/** Whether the settings of a project name the repository, on whatever host. It saves asking git for every project. */
function names({ github_repo, gitlab_repo, workspace }: ProjectConfig, repository: string): boolean {
  return [github_repo, gitlab_repo, ...(workspace?.repos ?? []).map(({ remote }) => repoFromRemoteUrl(remote)?.repository)]
    .some((name) => name?.toLowerCase() === repository);
}

export async function resolveManagedBotWork(input: string, sources: ManagedBotWorkSources): Promise<Result> {
  const ref: ManagedBotWorkRef | null = parseManagedBotWorkTarget(input);
  if (!ref) return no('unknown-target');

  async function projectsWith(repo: PullRequestRepo): Promise<string[]> {
    const named = sources.projects().filter(({ config }) => names(config, repo.repository));
    const found = await Promise.all(named.map(async ({ key }) => (isConfiguredPullRequestRepo({ ...repo, number: 1 }, await sources.repositoriesOf(key)) ? [key] : [])));
    return found.flat();
  }

  /** An issue whose home is known. */
  function ticket(issueId: string, provider: ManagedBotWorkProvider, targetKey: string, name: string, url: string | null): Result {
    const home = sources.home(issueId);
    if (home.kind !== 'home') return no(home.kind === 'missing' ? 'ambiguous-project' : 'no-project');
    return { target: { provider, kind: 'issue', ref: name, url }, targetKey, projectKey: home.project.projectKey, issueId, mode: 'change', text: () => sources.issueText(issueId) };
  }

  switch (ref.kind) {
    case 'row-without-issue': return no('row-without-issue');
    case 'id': {
      const home = sources.home(ref.issueId);
      if (home.kind !== 'home') return no(home.kind === 'missing' ? 'ambiguous-project' : 'no-project');
      const config = sources.projects().find(({ key }) => key === home.project.projectKey)?.config;
      const provider = config ? issueTrackerOf(config) : null;
      if (provider === null) return no('no-project');
      const github = provider === 'github' ? sources.github.repoOf(ref.issueId) : null;
      if (github) return gitHubIssue(`${github.owner}/${github.repo}`.toLowerCase(), github.number);
      const text = await sources.issueText(ref.issueId);
      return ticket(ref.issueId, provider, `${provider}:${ref.issueId}`, ref.issueId, text?.url ?? null);
    }
    case 'issue': {
      const { issue } = ref;
      if (issue.tracker === 'github') return gitHubIssue(issue.repository, issue.number);
      const home = sources.home(issue.identifier);
      if (home.kind !== 'home') return no(home.kind === 'missing' ? 'ambiguous-project' : 'no-project');
      const known = sources.projects().filter(({ key }) => key === home.project.projectKey)
        .map(({ key, config }) => ({ key, issuePrefixes: projectIssuePrefixes(key, config), issueTracker: issueTrackerOf(config), jiraSite: jiraSiteOf(config) }));
      // The same key at another site is another ticket.
      if (resolveTrackerIssueId(issue, known) !== issue.identifier) return no('no-project');
      const url = issue.tracker === 'jira' ? `${issue.site}/browse/${issue.identifier}` : input.trim();
      return ticket(issue.identifier, issue.tracker, `${issue.tracker}:${issue.identifier}`, issue.identifier, url);
    }
    case 'gitlab-issue': {
      const { host, repository, number } = ref;
      const [projectKey, ...more] = await projectsWith({ host, repository, forge: 'gitlab' });
      if (projectKey === undefined || more.length > 0) return no(projectKey === undefined ? 'no-project' : 'ambiguous-project');
      const url = `https://${host}/${repository}/-/issues/${number}`;
      return {
        target: { provider: 'gitlab', kind: 'issue', ref: `${repository}#${number}`, url }, targetKey: `gitlab:${host}/${repository}#${number}`, projectKey, issueId: null, mode: 'investigate',
        text: async () => {
          const text = await sources.gitLabIssueText(host, repository, number);
          return text && { ...text, url };
        },
      };
    }
    case 'pull-request': {
      const { pullRequest } = ref;
      const { host, repository, number, forge, url } = pullRequest;
      const projects = await projectsWith(pullRequest);
      if (projects.length === 0) return no('no-project');
      const known = await sources.pullRequest(pullRequest);
      if (!known) return no('unreadable');
      const named = known.branch === null ? null : issueIdFromBranch(known.branch);
      const home = named === null ? null : sources.home(named);
      if (home?.kind === 'missing') return no('ambiguous-project');
      const isLinked = home?.kind === 'home' && projects.includes(home.project.projectKey);
      if (!isLinked && projects.length > 1) return no('ambiguous-project');
      return {
        target: { provider: forge, kind: 'pull-request', ref: `${repository}${forge === 'gitlab' ? '!' : '#'}${number}`, url },
        targetKey: `${forge}:${host}/${repository}!${number}`, projectKey: isLinked ? home.project.projectKey : projects[0]!,
        issueId: isLinked ? named : null, mode: isLinked ? 'change' : 'investigate',
        text: async () => ({ title: known.title, body: '', url }),
      };
    }
  }

  function gitHubIssue(repository: string, number: number): Result {
    const mapped = mapGitHubIssue(repository, number, sources.github);
    if (!mapped.ok) return no(mapped.note === 'no_home' || mapped.note === 'repo_mismatch' ? 'ambiguous-project' : 'no-project');
    return ticket(mapped.issueId, 'github', `github:github.com/${repository}#${number}`, `${repository}#${number}`, `https://github.com/${repository}/issues/${number}`);
  }
}

async function readPullRequest({ host, repository, number, forge }: ParsedPullRequestRef): Promise<{ title: string; branch: string | null } | null> {
  if (forge === 'gitlab') {
    const { title = '', source_branch, source_project_id, target_project_id } = await viewGitLabMr(repository, number, host);
    // Without both ids nobody can tell a fork.
    const isOwn = source_project_id != null && source_project_id === target_project_id;
    return { title, branch: isOwn ? source_branch ?? null : null };
  }
  const known = host === 'github.com' ? gitHubLocalState()?.pullRequest(repository, number)?.value : undefined;
  if (known) return { title: known.title, branch: known.fromFork ? null : known.headBranch };
  const { stdout } = await withGitHubEvent('advisory', `${repository}#${number}`, () => runGh(
    ['pr', 'view', String(number), '--repo', `${host}/${repository}`, '--json', 'title,headRefName,isCrossRepository'],
    { fallbackCaller: 'cli', timeout: 15_000 },
  ));
  const { title, headRefName, isCrossRepository } = JSON.parse(stdout) as { title: string; headRefName: string; isCrossRepository?: boolean };
  return { title, branch: isCrossRepository === false ? headRefName : null };
}

export function defaultManagedBotWorkSources(): ManagedBotWorkSources {
  return {
    projects: listProjectsSync,
    github: githubProjectLookups,
    home: issueHomeStatus,
    async repositoriesOf(projectKey) {
      const project = getProjectSync(projectKey);
      return project?.path ? (await resolveConversationPullRequestRepos({ cwd: project.path, projectKey })).repos : [];
    },
    pullRequest: (ref) => readPullRequest(ref).catch(() => null),
    async issueText(issueId) {
      const issue = await resolveMissingIssue(issueId).catch(() => null);
      return issue && { title: issue.title, body: issue.description, url: issue.url };
    },
    gitLabIssueText: (host, repository, number) =>
      viewGitLabIssue(repository, number, host).then(({ title = '', description }) => ({ title, body: description ?? '' }), () => null),
  };
}
