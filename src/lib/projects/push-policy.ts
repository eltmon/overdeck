/**
 * Push policy (PAN-7128).
 *
 * `projects.<key>.push_policy: operator` says only the operator pushes an
 * issue's branch or opens its pull request; nothing Overdeck or its agents run
 * may. The value is read only from `projects.yaml` (no verb, route or setting
 * writes it). `never` (PAN-8021) is `operator` at every push door here; what such
 * an issue does instead of waiting for a push is asked in `stays-local.ts`.
 * Absent, `null` and `agent` mean today's behavior; every other
 * value, and a `projects.yaml` that cannot be read, means `operator`, so a typo
 * fails towards "do not push". One operator project (home or member) makes the
 * whole issue operator-push. `operatorPushRefusal` is the one sentence every
 * push door uses; `resolveOperatorPushRepos` lists the canonical repo roots the
 * agent shims match against, like `commit-trailers.ts`.
 */
import { isAbsolute, join } from 'node:path';
import type { ProjectConfig, ProjectsConfig } from '../projects.js';
import { getProjectSync, loadProjectsConfigSync, resolveProjectFromIssueSync } from '../projects.js';
import { readIssueMembersSync } from '../workspace-manager/issue-members.js';
import { canonicalPath } from './path-containment.js';
import { issueStaysLocal, projectStaysLocal } from './stays-local.js';

export type PushPolicy = 'agent' | 'operator';

/** Canonical repo roots of operator projects, or 'all' when projects.yaml cannot be read. */
export type OperatorPushRepos = readonly string[] | 'all';

const warned = new Set<string>();

/** undefined, null and 'agent' → 'agent'; anything else → 'operator' (warns once when it is neither 'operator' nor 'never'). */
export function parsePushPolicy(value: unknown, projectKey?: string): PushPolicy {
  if (value === undefined || value === null || value === 'agent') return 'agent';
  if (value !== 'operator' && value !== 'never') {
    const shown = typeof value === 'string' ? `'${value}'` : JSON.stringify(value) ?? String(value);
    const key = `${projectKey ?? ''}\u0000${shown}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(
        `PAN-7128: projects.yaml${projectKey ? ` project ${projectKey}` : ''} has push_policy ${shown}; only 'agent', 'operator' and 'never' are valid, so Overdeck treats it as 'operator' and will not push.`,
      );
    }
  }
  return 'operator';
}

export interface PushPolicyDeps {
  load?: () => ProjectsConfig;
  readMembers?: typeof readIssueMembersSync;
}

/**
 * 'operator' when the home project or any member project says so, or when projects.yaml cannot be read.
 * Reads through `resolveProjectFromIssueSync` and `getProjectSync`, which load projects.yaml and throw
 * when it does not parse; `deps.load` replaces that file with a fixed config (tests).
 */
export function issuePushPolicy(issueId: string, deps: PushPolicyDeps = {}): PushPolicy {
  // No issue id names no project, so no project's push_policy applies.
  if (typeof issueId !== 'string' || issueId.trim() === '') return 'agent';
  try {
    const config = deps.load?.();
    const home = config ? resolveProjectFromIssueSync(issueId, [], config) : resolveProjectFromIssueSync(issueId);
    if (!home) return 'agent';
    // resolveProjectFromIssueSync has just loaded projects.yaml (an unreadable file throws there, above), and
    // getProjectSync reads that same cached copy, so a lookup that throws here names no readable project.
    const project = (key: string): ProjectConfig | null => {
      if (config) return config.projects?.[key] ?? null;
      try {
        return getProjectSync(key);
      } catch {
        return null;
      }
    };
    if (parsePushPolicy(project(home.projectKey)?.push_policy, home.projectKey) === 'operator') return 'operator';
    // A membership record that cannot be read leaves the home project's answer; every spanning-issue door
    // reads the same record and refuses on it (`hasRegisteredMembers`), so nothing pushes through that gap.
    let memberKeys: string[] = [];
    try {
      memberKeys = ((deps.readMembers ?? readIssueMembersSync)(issueId)?.members ?? []).map((member) => member.key);
    } catch (error) {
      console.warn(`PAN-7128: could not read the member projects of ${issueId}; using the home project's push policy: ${error instanceof Error ? error.message : String(error)}`);
    }
    return memberKeys.some((key) => parsePushPolicy(project(key)?.push_policy, key) === 'operator') ? 'operator' : 'agent';
  } catch (error) {
    // A projects.yaml that does not exist registers no project, so none says operator.
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'agent';
    console.warn(
      `PAN-7128: could not read the push policy of ${issueId} (projects.yaml or its member projects), treating it as push_policy operator: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'operator';
  }
}

/** `issueStaysLocal`, with the fixed config of a test. */
function homeStaysLocal(issueId: string, deps: PushPolicyDeps): boolean {
  if (!deps.load) return issueStaysLocal(issueId);
  try {
    const config = deps.load();
    return projectStaysLocal(config.projects?.[resolveProjectFromIssueSync(issueId, [], config)?.projectKey ?? '']);
  } catch {
    return false;
  }
}

/** The one refusal sentence every push door uses, or null when Overdeck may push. */
export function operatorPushRefusal(issueId: string, deps: PushPolicyDeps = {}): string | null {
  if (issuePushPolicy(issueId, deps) !== 'operator') return null;
  if (homeStaysLocal(issueId, deps)) {
    return `push_policy is never for ${issueId}: this project stays on this computer, so nothing pushes its branch or opens a pull request. Commit locally, close items with \`pan task done\`, and finish with \`pan done ${issueId}\`.`;
  }
  return `push_policy is operator for ${issueId}: only the operator pushes its branch or opens its pull request. Commit locally, close items with \`pan task done\`, and finish with \`pan done ${issueId}\`.`;
}

/** PAN-7128: the refusal of a workflow that depends on pushing (remote start, swarm, strike), or null. */
export function operatorPushWorkflowRefusal(issueId: string, deps: PushPolicyDeps = {}): string | null {
  const refusal = operatorPushRefusal(issueId, deps);
  return refusal ? `${refusal} Start it with pan start ${issueId} on this machine.` : null;
}

/** Canonical repo roots of operator projects, polyrepo members included; 'all' when projects.yaml cannot be read. */
export function resolveOperatorPushRepos(load: () => ProjectsConfig = loadProjectsConfigSync): OperatorPushRepos {
  try {
    const paths = new Set<string>();
    for (const [key, project] of Object.entries(load().projects ?? {})) {
      if (parsePushPolicy(project.push_policy, key) !== 'operator' || !project.path) continue;
      const root = canonicalPath(project.path);
      paths.add(root);
      for (const repo of project.workspace?.repos ?? []) {
        if (!repo.path) continue;
        paths.add(canonicalPath(isAbsolute(repo.path) ? repo.path : join(root, repo.path)));
      }
    }
    return [...paths].sort();
  } catch (error) {
    console.warn(
      `PAN-7128: failed to load projects.yaml, refusing agent pushes in every repository: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'all';
  }
}
