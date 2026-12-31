/**
 * The one door for `issues_repo` (PAN-8091): what a value may be, whether GitHub shows both repositories, and the write.
 * `pan project issues-repo`, the project's settings and the Add-project dialog use it, so they refuse the same values
 * with the same words. What the setting means afterwards is in `issues-repo.ts`.
 *
 * `issuesRepoRefusal` holds every rule that needs no GitHub. `checkRepositories` reads each repository once: a
 * repository that is not found and a read without an answer both refuse. The code repository of a project that stays on
 * this computer (`push_policy: never`) is never read.
 */
import { githubRest } from '../github-quota/github-rest.js';
import { listNames } from '../issue-home-record.js';
import { namedIssueTracker, projectIssuePrefixes } from '../project-tracker-type.js';
import { loadProjectsConfigSync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
import { codeRepositoryOf, issuesRepoProblems, openWorkspacesOf, parseIssuesRepo, ticketsNameOf } from './issues-repo.js';
import { TRACKER_NAME } from './share-prefix.js';
import { projectStaysLocal } from './stays-local.js';

/** The message is the text for a person. projects.yaml is as it was. */
export class IssuesRepoRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssuesRepoRefusedError';
  }
}

export interface IssuesRepoView {
  /** `issues_repo` as projects.yaml has it, or null. */
  value: string | null;
  /** `owner/repo` of the code, or null without one on GitHub. */
  code: string | null;
  /** Why this project cannot have the setting, or null. */
  unsupported: string | null;
  /** The tickets whose open workspaces hold the setting as it is. */
  openWorkspaces: string[];
}

export interface RepositoryCheck { refusal: string | null; warning: string | null }
export interface IssuesRepoDeps { rest?: typeof githubRest }

const same = (a: string | null, b: string | null): boolean => a?.toLowerCase() === b?.toLowerCase();

function codeNameOf(project: ProjectConfig): string | null {
  const code = codeRepositoryOf(project);
  return code && `${code.owner}/${code.repo}`;
}

function unsupportedReason(key: string, project: ProjectConfig): string | null {
  const tracker = namedIssueTracker({ ...project, issues_repo: undefined });
  if (tracker !== null && tracker !== 'github') return `The tickets of ${key} are in ${TRACKER_NAME[tracker]}, so it cannot have a tickets repository on GitHub.`;
  if (project.gitlab_repo) return `The code of ${key} is on GitLab, so it cannot have a tickets repository on GitHub.`;
  return project.workspace?.repos?.length || project.workspace?.type === 'polyrepo'
    ? `${key} has several repositories, so it cannot have a tickets repository yet.`
    : null;
}

/** The setting of a project, for a person. It asks GitHub nothing. */
export function issuesRepoView(key: string, project: ProjectConfig): IssuesRepoView {
  return {
    value: project.issues_repo ?? null,
    code: codeNameOf(project),
    unsupported: unsupportedReason(key, project),
    openWorkspaces: openWorkspacesOf(key, project),
  };
}

export const openWorkspacesRefusal = (key: string, tickets: readonly string[]): string =>
  `${key} has open workspaces: ${tickets.join(', ')}. Finish or remove them first.`;

/** Why `key` cannot have this value, or null. `projects` has the project as it is without the value. */
export function issuesRepoRefusal(projects: Record<string, ProjectConfig>, key: string, value: string): string | null {
  const project = projects[key];
  if (!project) return `Unknown project: ${key}`;
  const unsupported = unsupportedReason(key, project);
  if (unsupported) return unsupported;
  const repository = parseIssuesRepo(value);
  if (!repository) return 'Write the tickets repository as owner/repo, for example acme/web-private.';
  const name = `${repository.owner}/${repository.repo}`;
  if (same(name, codeNameOf(project))) return null; // The same as no setting.
  const others = Object.entries(projects).filter(([other, config]) => other !== key && same(ticketsNameOf(config), name)).map(([other]) => other);
  if (others.length > 0) return `${name} already holds the tickets of ${listNames(others)}. One tickets repository belongs to one project.`;
  const withValue = { ...projects, [key]: { ...project, issues_repo: name } };
  return issuesRepoProblems(withValue).find((row) => row.key === key)?.problem ?? null;
}

export interface ProposedIssuesRepo {
  /** What registration writes: null without a value, for the name of the code, and after a finding. */
  value: string | null;
  finding: { code: 'issues-repo-invalid' | 'issues-repo-unreachable'; message: string } | null;
  warning: string | null;
}

/**
 * The same rules for a project that is not registered yet (`create.ts`). `mayAskGitHub` is false while the form has
 * something else to correct.
 */
export async function proposeIssuesRepo(
  projects: Record<string, ProjectConfig>,
  key: string,
  proposed: ProjectConfig,
  typed: string,
  { mayAskGitHub, fresh }: { mayAskGitHub: boolean; fresh: boolean },
): Promise<ProposedIssuesRepo> {
  const value = typed.trim();
  const refusal = issuesRepoRefusal({ ...projects, [key]: proposed }, key, value);
  if (refusal) return { value: null, finding: { code: 'issues-repo-invalid', message: refusal }, warning: null };
  const code = codeNameOf(proposed);
  if (same(value, code)) return { value: null, finding: null, warning: null };
  if (!mayAskGitHub) return { value, finding: null, warning: null };
  const check = await checkRepositories({ tickets: value, code: projectStaysLocal(proposed) ? null : code }, { fresh });
  return check.refusal
    ? { value: null, finding: { code: 'issues-repo-unreachable', message: check.refusal }, warning: null }
    : { value, finding: null, warning: check.warning };
}

const GOOD_ANSWER_MS = 60_000;
/** Short, as for `probeRemote` in `create.ts`: a repository can be made, or the network come back, a moment later. */
const REFUSAL_MS = 5_000;
const kept = new Map<string, { until: number; answer: Promise<RepositoryCheck> }>();

/** Tests only. */
export function resetRepositoryChecksForTests(): void {
  kept.clear();
}

async function readRepository(name: string, rest: typeof githubRest): Promise<{ refusal: string } | { isPrivate: boolean }> {
  try {
    const answer = await rest<{ private?: boolean }>({ caller: 'other', repo: name, path: `repos/${name}` });
    if (answer.status === 200) return { isPrivate: answer.body.private === true };
    return { refusal: `GitHub shows no repository ${name} to this computer. Check the name and your access. Nothing was saved.` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { refusal: `GitHub did not answer about ${name}, so nothing was saved. Try again. (${reason})` };
  }
}

/** Reads both repositories at once. It keeps the answer for a short time per pair; `fresh` asks again. */
export function checkRepositories(
  pair: { tickets: string; code: string | null },
  options: { fresh?: boolean } = {},
  { rest = githubRest }: IssuesRepoDeps = {},
): Promise<RepositoryCheck> {
  const now = Date.now();
  for (const [key, entry] of kept) if (entry.until <= now) kept.delete(key);
  const key = `${pair.tickets} ${pair.code ?? ''}`;
  const known = options.fresh ? undefined : kept.get(key);
  if (known) return known.answer;

  const ask = async (): Promise<RepositoryCheck> => {
    const [tickets, code] = await Promise.all([readRepository(pair.tickets, rest), pair.code === null ? null : readRepository(pair.code, rest)]);
    const refusal = 'refusal' in tickets ? tickets.refusal : code && 'refusal' in code ? code.refusal : null;
    const isPublic = 'isPrivate' in tickets && !tickets.isPrivate;
    return { refusal, warning: refusal === null && isPublic ? `${pair.tickets} is public. Everyone can read the tickets in it.` : null };
  };
  const answer = ask();
  const entry = { until: Infinity, answer }; // While GitHub is asked, a second caller gets the same answer.
  void answer.then(({ refusal }) => {
    entry.until = Date.now() + (refusal === null ? GOOD_ANSWER_MS : REFUSAL_MS);
  });
  kept.set(key, entry);
  return answer;
}

/** What the change would write, or a refusal. It runs once on the config that was read and once inside the write. */
function planChange(projects: Record<string, ProjectConfig>, key: string, value: string | null): { project: ProjectConfig; next: string | null; changed: boolean } {
  const project = projects[key];
  if (!project) throw new IssuesRepoRefusedError(`Unknown project: ${key}`);
  const wanted = value === null ? null : value.trim();
  const refusal = wanted === null ? null : issuesRepoRefusal(projects, key, wanted);
  if (refusal) throw new IssuesRepoRefusedError(refusal);
  const next = same(wanted, codeNameOf(project)) ? null : wanted;
  const changed = !same(next, project.issues_repo ?? null);
  const open = changed ? openWorkspacesOf(key, project) : [];
  if (open.length > 0) throw new IssuesRepoRefusedError(openWorkspacesRefusal(key, open));
  return { project, next, changed };
}

/** Sets the tickets repository of a project, or removes the setting with null. Throws `IssuesRepoRefusedError`. */
export async function setIssuesRepo(key: string, value: string | null, deps: IssuesRepoDeps = {}): Promise<{ view: IssuesRepoView; warning: string | null }> {
  const { project, next, changed } = planChange(loadProjectsConfigSync().projects ?? {}, key, value);
  if (!changed) return { view: issuesRepoView(key, project), warning: null };

  let warning: string | null = null;
  if (next !== null) {
    const check = await checkRepositories({ tickets: next, code: projectStaysLocal(project) ? null : codeNameOf(project) }, { fresh: true }, deps);
    if (check.refusal) throw new IssuesRepoRefusedError(check.refusal);
    warning = check.warning;
  }

  const saved = await updateProjectsConfigAsync((config) => {
    const plan = planChange(config.projects, key, value);
    const { issues_repo: _before, ...rest } = plan.project;
    const updated: ProjectConfig = plan.next === null ? rest : { ...rest, issues_repo: plan.next };
    return { config: { ...config, projects: { ...config.projects, [key]: updated } }, result: updated, changed: plan.changed };
  });
  return { view: issuesRepoView(key, saved), warning };
}

/** What the setting means now, in one line. */
export function describeIssuesRepo(key: string, project: ProjectConfig): string {
  const { value, code } = issuesRepoView(key, project);
  const tickets = value ?? code;
  if (tickets === null) return `${key}: no tickets repository on GitHub is set.`;
  const place = value === null ? `tickets in ${tickets}, the same as the code` : `tickets in ${tickets}${code ? `, code in ${code}` : ''}`;
  return `${key}: ${place}.`;
}

/** What a number means after a change of the setting, or null without a repository. */
export function numberMeaning(key: string, project: ProjectConfig): string | null {
  const tickets = ticketsNameOf(project);
  return tickets && `${projectIssuePrefixes(key, project)[0]}-12 now means issue 12 of ${tickets}.`;
}
