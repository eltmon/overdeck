/**
 * PAN-1999 D-8: which project a backlog route acts on.
 *
 * Project-level routes take an explicit key (`?project=` or body `project`);
 * an unknown key is a 404. With no key they act on the dashboard project,
 * rooted at the dashboard's own directory, which is exactly what they did
 * before PAN-1999 (NFR-5). Issue-keyed routes resolve the issue's own project.
 */
import { stat } from 'node:fs/promises';
import {
  listProjectsSync,
  resolveProjectFromIssueSync,
  resolveProjectKeyForCwdAsync,
  resolveProjectPath,
} from '../../../lib/projects.js';

export type BacklogProject = { ok: true; key: string | null; root: string };
export type BacklogProjectResult = BacklogProject | { ok: false; status: 404; error: string };

/** The status route is polled every few seconds by each open tab; the cwd never changes while the server runs. */
const DASHBOARD_KEY_TTL_MS = 30_000;
let dashboardKeyMemo: { cwd: string; at: number; key: Promise<string | null> } | null = null;

function dashboardProjectKey(cwd: string): Promise<string | null> {
  const now = Date.now();
  if (!dashboardKeyMemo || dashboardKeyMemo.cwd !== cwd || now - dashboardKeyMemo.at > DASHBOARD_KEY_TTL_MS) {
    dashboardKeyMemo = { cwd, at: now, key: resolveProjectKeyForCwdAsync(cwd).catch(() => null) };
  }
  return dashboardKeyMemo.key;
}

/** The dashboard project: its registered key (null when the directory is not registered), rooted at the cwd. */
export async function dashboardBacklogProject(): Promise<BacklogProject> {
  const root = process.cwd();
  return { ok: true, key: await dashboardProjectKey(root), root };
}

export async function resolveBacklogProject(projectKey: string | undefined): Promise<BacklogProjectResult> {
  if (!projectKey) return dashboardBacklogProject();
  const entry = listProjectsSync().find((candidate) => candidate.key === projectKey);
  if (!entry) return { ok: false, status: 404, error: `Project ${projectKey} is not registered.` };
  return { ok: true, key: entry.key, root: resolveProjectPath(entry.config) };
}

/** The issue's own project when its checkout exists on disk, otherwise the dashboard project. */
export async function resolveBacklogProjectForIssue(issueId: string): Promise<BacklogProject> {
  const resolved = issueId ? resolveProjectFromIssueSync(issueId) : null;
  if (resolved && await stat(resolved.projectPath).then(() => true, () => false)) {
    return { ok: true, key: resolved.projectKey, root: resolved.projectPath };
  }
  return dashboardBacklogProject();
}

/** Test seam: forget the memoized dashboard project key. */
export function _resetBacklogProjectForTests(): void {
  dashboardKeyMemo = null;
}
