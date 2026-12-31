/**
 * Let a project join the issue prefix of another one (PAN-7807 FR-7).
 *
 * The tickets of one Jira, Linear or Rally project can belong to several repositories, each a
 * registered project. `sharePrefix` is the one door that writes this: `pan project share-prefix`
 * and the Add-project core both use it. It copies what belongs to the prefix (tracker, Jira site,
 * Rally project, status owner) from the project that has it, and before that it stores the home of
 * every ticket that project already works on, so that no ticket loses its project.
 *
 * GitHub and GitLab are refused: their issue numbers belong to one repository.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { parseIssueId } from '../issue-id.js';
import { listNames } from '../issue-home-record.js';
import { keepIssueHome } from '../issue-home.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import {
  issueTrackerOf,
  prefixFacts,
  projectIssuePrefixes,
  tryResolveProjectTrackerType,
  type PrefixFacts,
  type WorkflowTracker,
} from '../project-tracker-type.js';
import { getIssuePrefix, loadProjectsConfigSync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';

export const TRACKER_NAME = { jira: 'Jira', linear: 'Linear', rally: 'Rally', github: 'GitHub', gitlab: 'GitLab' } as const;

export class SharePrefixRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharePrefixRefusedError';
  }
}

export interface SharePrefixResult {
  prefix: string;
  tracker: WorkflowTracker;
  /** The projects that had the prefix before. */
  sharedWith: string[];
  /** Tickets that were given the first project as their stored home. */
  homes: string[];
}

interface SharePlan {
  updated: ProjectConfig;
  tracker: WorkflowTracker;
  others: PrefixFacts['claimants'];
  /** Prefixes the project gives up. */
  dropped: string[];
}

/** What the change would write, or a refusal. Pure: it runs once on the config that was read and once inside the write. */
function planShare(projects: Record<string, ProjectConfig>, key: string, prefix: string, switchTracker: boolean): SharePlan {
  const project = projects[key];
  if (!project) throw new SharePrefixRefusedError(`Unknown project: ${key}`);
  const { [key]: _joining, ...rest } = projects;
  const facts = prefixFacts(rest, prefix);
  // A prefix that comes only from a project's key is not one that it can share.
  const others = (facts?.claimants ?? []).filter((claimant) => getIssuePrefix(claimant.project) || claimant.project.issue_prefixes);
  if (!facts || others.length === 0) throw new SharePrefixRefusedError(`No other project has the issue prefix ${prefix} in projects.yaml.`);

  const tracker = issueTrackerOf(facts.project);
  if (tracker === null || tracker === 'github') {
    const place = tracker === 'github' || tryResolveProjectTrackerType(facts.project) === 'github' ? 'GitHub' : 'GitLab';
    throw new SharePrefixRefusedError(`${facts.key} reads the issues of ${prefix} from ${place}, and ${place} issue numbers belong to one repository. Only a Jira, Linear or Rally prefix can be shared.`);
  }
  if (tracker !== 'jira' && project.github_repo && facts.statusOwner !== 'tracker') {
    throw new SharePrefixRefusedError(
      `The code of ${key} is on GitHub, and Overdeck reads such a project's issues from GitHub unless ${TRACKER_NAME[tracker]} owns the ticket status. Run "pan project status-owner ${facts.key} tracker" first.`,
    );
  }

  const has = projectIssuePrefixes(key, project);
  const named = getIssuePrefix(project) || project.issue_prefixes ? has : [];
  const reads = tryResolveProjectTrackerType(project);
  const sameTracker = reads === tracker && (tracker !== 'rally' || project.rally_project === facts.project.rally_project);
  const staysThere = sameTracker && (named.includes(prefix) || tracker === 'rally');
  if (reads !== null && !staysThere && !switchTracker) {
    throw new SharePrefixRefusedError(`${key} reads its issues from ${TRACKER_NAME[reads]} (${has.join(', ')}). Add --switch-tracker to read them from ${TRACKER_NAME[tracker]} (${prefix}) instead.`);
  }

  const { issue_prefix, issue_prefixes, tracker: _tracker, jira: _jira, rally_project: _rally, status_owner: _owner, ...kept } = project;
  const prefixes = staysThere
    ? {
        ...(issue_prefix ? { issue_prefix } : {}),
        ...(issue_prefixes || !named.includes(prefix) ? { issue_prefixes: named.includes(prefix) ? issue_prefixes : [...(issue_prefixes ?? []), prefix] } : {}),
      }
    : tracker === 'rally' ? { issue_prefixes: [prefix] } : { issue_prefix: prefix };
  return {
    updated: {
      ...kept,
      ...prefixes,
      tracker,
      ...(facts.project.jira ? { jira: facts.project.jira } : {}),
      ...(facts.project.rally_project ? { rally_project: facts.project.rally_project } : {}),
      ...(facts.statusOwner === 'tracker' ? { status_owner: 'tracker' as const } : {}),
    },
    tracker,
    others,
    dropped: staysThere ? [] : named.filter((one) => one !== prefix),
  };
}

const namesIn = (dir: string): Promise<string[]> => readdir(dir).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return [];
  throw error;
});

/** The tickets of `prefixes` that have a workspace folder in the project. */
async function workspaceTickets(project: ProjectConfig, prefixes: readonly string[]): Promise<string[]> {
  const names = await namesIn(join(project.path, project.workspace?.workspaces_dir || 'workspaces'));
  return names.flatMap((name) => (name.startsWith('feature-') ? [name.slice('feature-'.length).toUpperCase()] : []))
    .filter((id) => prefixes.includes(parseIssueId(id)?.prefix ?? ''));
}

/** The tickets of the prefix that the project already works on: a workspace, or a draft or spec of a ticket whose workspace is not in `joining`. */
async function ticketsAtWork(project: ProjectConfig, prefix: string, joining: ProjectConfig): Promise<string[]> {
  const { draftsDir, specsDir } = getProjectPanPaths(project.path);
  const [workspaces, elsewhere, drafts, specs] = await Promise.all([workspaceTickets(project, [prefix]), workspaceTickets(joining, [prefix]), namesIn(draftsDir), namesIn(specsDir)]);
  const planned = [
    ...drafts.flatMap((name) => (name.endsWith('.md') ? [name.slice(0, -'.md'.length)] : [])),
    ...specs.flatMap((name) => parseXBriefFilename(name)?.issueId ?? []),
  ].map((id) => id.toUpperCase()).filter((id) => parseIssueId(id)?.prefix === prefix && !elsewhere.includes(id));
  return [...new Set([...workspaces, ...planned])].sort();
}

/** Let project `key` share `prefix`. Throws `SharePrefixRefusedError`, and then projects.yaml is as it was. */
export async function sharePrefix(key: string, prefix: string, options: { switchTracker?: boolean } = {}): Promise<SharePrefixResult> {
  const wanted = prefix.trim().toUpperCase();
  const switchTracker = options.switchTracker === true;
  const { projects } = loadProjectsConfigSync();
  const plan = planShare(projects ?? {}, key, wanted, switchTracker);

  const old = await workspaceTickets(projects[key]!, plan.dropped);
  if (old.length > 0) {
    throw new SharePrefixRefusedError(`${key} has workspaces of its old prefix: ${old.join(', ')}. Finish or remove them first.`);
  }

  const homes: string[] = [];
  const [first] = plan.others;
  if (plan.others.length === 1 && first) {
    for (const id of await ticketsAtWork(first.project, wanted, projects[key]!)) if (await keepIssueHome(id, first.key)) homes.push(id);
  }

  await updateProjectsConfigAsync((config) => {
    const { updated } = planShare(config.projects, key, wanted, switchTracker);
    return { config: { ...config, projects: { ...config.projects, [key]: updated } }, result: undefined, changed: !isDeepStrictEqual(updated, config.projects[key]) };
  });
  return { prefix: wanted, tracker: plan.tracker, sharedWith: plan.others.map((other) => other.key), homes };
}

export function describeShare(key: string, { prefix, tracker, sharedWith, homes }: SharePrefixResult): string[] {
  return [
    `${key} now shares the ${TRACKER_NAME[tracker]} prefix ${prefix} with ${listNames(sharedWith)}.`,
    ...(homes.length > 0 ? [`${listNames(homes)} ${homes.length === 1 ? 'keeps' : 'keep'} the home project ${sharedWith[0]}, because it already works on ${homes.length === 1 ? 'it' : 'them'}.`] : []),
    `Every other ticket needs a home before work can start: pan project home ${prefix}-1=${key}`,
  ];
}
