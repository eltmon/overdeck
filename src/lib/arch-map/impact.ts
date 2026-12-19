/**
 * The impact engine (PAN-6658 FR-10): gathers changes from every requested
 * source, collapses them, and projects them onto an architecture map.
 *
 * - Issues: the plan's `files_scope` (`proposed`) plus the workspace diff and
 *   PRs (`in_progress` / `made`), per repo with the issue's own branch names.
 * - Plan files: `files_scope` (`proposed`).
 * - Ranges and `since`: one `made` change per (commit, file).
 *
 * Changes from one issue or plan for the same (repo, path) collapse to the
 * highest-precedence state (D-10); commit changes never collapse. Each
 * surviving `absolutePath` is checked on disk (D-17), then `assignChanges`
 * places changes in boxes. Local compute only: the CLI calls this in its own
 * process (D-2), and nothing here fetches.
 */
import { access } from 'node:fs/promises';

import { IMPACT_STATE_ORDER } from '@overdeck/contracts';
import type { ArchMap, ImpactChange, ImpactResult } from '@overdeck/contracts';

import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import type { ResolvedProjectRepo } from '../project-repos.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import type { ProjectConfig } from '../projects.js';
import { assignChanges } from './match.js';
import type { ProjectRepoRef, SourceResult } from './match.js';
import { rangeChanges, sinceChanges } from './source-history.js';
import { issueChanges } from './source-issue.js';
import type { ForgeLookup } from './source-issue.js';
import { planChanges, readIssuePlan, readPlanFile } from './source-plan.js';

export interface ImpactRequest {
  projectKey: string;
  projectPath: string;
  projectConfig: ProjectConfig;
  /** The project's repos; each issue recomputes them so `sourceBranch` is its own. */
  repos: readonly ResolvedProjectRepo[];
  map: ArchMap;
  mapFile: string;
  planHome: string;
  issues: string[];
  /** Absolute plan file paths. */
  plans: string[];
  ranges: string[];
  repo: string | null;
  since: { raw: string; iso: string } | null;
  forge?: ForgeLookup;
  now?: () => Date;
}

const MAX_EXISTENCE_CHECKS_IN_FLIGHT = 32;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** D-6 repo references: `workspace.repos[]` names and paths, or the project itself at '.'. */
export function projectRepoRefs(projectKey: string, projectConfig: ProjectConfig): ProjectRepoRef[] {
  const repos = projectConfig.workspace?.repos;
  if (!repos || repos.length === 0) return [{ key: projectKey, path: '.' }];
  return repos.map((repo) => ({ key: repo.name, path: repo.path }));
}

function rank(change: ImpactChange): number {
  return IMPACT_STATE_ORDER.indexOf(change.state);
}

/** D-10: per issue (else plan label), one change per (repo, path), highest precedence first-wins; commits pass through. */
function collapse(changes: readonly ImpactChange[]): ImpactChange[] {
  const kept = new Map<string, ImpactChange>();
  const commits: ImpactChange[] = [];
  for (const change of changes) {
    const { source } = change;
    if (source.kind === 'commit') {
      commits.push(change);
      continue;
    }
    const group = source.issueId ?? (source.kind === 'plan-item' ? `plan:${source.plan}` : '');
    const key = `${group}\u0000${change.repo}\u0000${change.path}`;
    const existing = kept.get(key);
    if (!existing || rank(change) < rank(existing)) kept.set(key, change);
  }
  return [...kept.values(), ...commits];
}

/** D-17: null every `absolutePath` that does not exist on disk, at most 32 checks in flight. */
async function checkExistence(changes: ImpactChange[]): Promise<ImpactChange[]> {
  const out = changes.map((change) => ({ ...change }));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < out.length) {
      const change = out[next++];
      if (change.absolutePath === null) continue;
      try {
        await access(change.absolutePath);
      } catch {
        change.absolutePath = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_EXISTENCE_CHECKS_IN_FLIGHT, out.length) }, worker));
  return out;
}

export async function computeImpact(request: ImpactRequest): Promise<ImpactResult> {
  const { projectKey, projectPath, projectConfig, planHome } = request;
  if (request.issues.length === 0 && request.plans.length === 0 && request.ranges.length === 0 && request.since === null) {
    throw new Error('nothing to compute: name an issue, a plan file or a range, or pass --since');
  }
  // D-16: every issue must belong to this project.
  for (const issueId of request.issues) {
    const owner = resolveProjectFromIssueSync(issueId)?.projectKey;
    if (owner !== projectKey) {
      throw new Error(`${issueId} belongs to project ${owner ?? '(none)'}, not ${projectKey}`);
    }
  }

  const refs = projectRepoRefs(projectKey, projectConfig);
  const repoDirs = new Map(request.repos.map((repo) => [repo.repoKey, repo.repoPath]));
  const changes: ImpactChange[] = [];
  const warnings: string[] = [];
  const take = (result: SourceResult): void => {
    changes.push(...result.changes);
    warnings.push(...result.warnings);
  };

  for (const issueId of request.issues) {
    const repos = resolveConfiguredRepos(projectKey, projectPath, projectConfig, issueId);
    const workspacePath = getIssueWorkspacePath(issueId);
    try {
      const plan = await readIssuePlan(issueId, planHome, workspacePath);
      if (plan) take(planChanges(plan.doc, plan.label, refs, repoDirs, projectKey));
      else warnings.push(`${issueId} has no plan`);
    } catch (err) {
      warnings.push(`${issueId}: cannot read its plan: ${errorMessage(err)}`);
    }
    take(await issueChanges({ issueId, repos, workspacePath, forge: request.forge }));
  }

  for (const file of request.plans) {
    const plan = await readPlanFile(file);
    take(planChanges(plan.doc, plan.label, refs, repoDirs, projectKey));
  }

  for (const range of request.ranges) take(await rangeChanges(range, request.repo, request.repos));

  if (request.since) {
    const repos = request.repo === null ? request.repos : request.repos.filter((repo) => repo.repoKey === request.repo);
    take(await sinceChanges(request.since.iso, repos));
  }

  const { boxes, unmapped } = assignChanges(request.map, await checkExistence(collapse(changes)));
  return {
    projectKey,
    map: { name: request.map.name, title: request.map.title, file: request.mapFile },
    generatedAt: (request.now ?? (() => new Date()))().toISOString(),
    inputs: {
      issues: request.issues,
      plans: request.plans,
      ranges: request.ranges,
      repo: request.repo,
      since: request.since?.raw ?? null,
    },
    boxes,
    unmapped,
    warnings,
  };
}
