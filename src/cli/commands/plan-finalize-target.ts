/**
 * Resolves the workspace, issue and plan path that `pan plan finalize` should
 * act on (PAN-6991).
 *
 * The walk from the start directory upward stops at the first folder that is
 * either issue-named (`feature-<issue>`) or holds a workspace spec draft,
 * whichever comes first. In an issue-named folder the issue comes from the
 * folder name. In any other folder the issue comes from `--issue`, or from
 * the spec's `plan.id` when `--issue` is absent. When both `--issue` and a
 * folder name or `plan.id` are present and they disagree, resolution is
 * refused — no source silently wins.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { getLegacyWorkspacePanPaths, getWorkspacePanPaths } from '../../lib/pan-dir/continue.js';
import { homeWorkspacePath, resolveIssueHome } from '../../lib/workspace-manager/issue-members.js';
import { findPlanSync, findWorkspaceDraftPlanSync, issueIdFromWorkspacePath, readPlanSync } from '../../lib/xbrief/io.js';
import { RALLY_ID } from '../../lib/issue-id-pattern.js';

export type FinalizeTarget =
  | { ok: true; workspacePath: string; issueId: string; planPath: string }
  | { ok: false; error: string };

const ISSUE_ID = new RegExp(`^(?:${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)$`, 'i');
const NO_SPEC = 'No workspace spec found in current directory or any parent. Run this from a workspace where the planning agent wrote .overdeck/spec.vbrief.json (or legacy .pan/spec.vbrief.json).';

const refuse = (error: string): FinalizeTarget => ({ ok: false, error });

function draftIn(dir: string): string | null {
  return [getLegacyWorkspacePanPaths(dir).specPath, getWorkspacePanPaths(dir).specPath].find(path => existsSync(path)) ?? null;
}

export function resolveFinalizeTarget(startDir: string, issueOption?: string): FinalizeTarget {
  if (issueOption !== undefined && !ISSUE_ID.test(issueOption)) {
    return refuse(`--issue ${JSON.stringify(issueOption)} is not an issue ID (expected e.g. PAN-123)`);
  }
  const requested = issueOption?.toUpperCase();
  let dir = resolve(startDir);
  while (true) {
    const folderIssue = issueIdFromWorkspacePath(dir);
    const draft = draftIn(dir);
    if (folderIssue) {
      if (requested && requested !== folderIssue) return refuse(`--issue ${requested} does not match the workspace folder ${dir}, which belongs to ${folderIssue}`);
      const planPath = findWorkspaceDraftPlanSync(dir, 'authored-first') ?? findPlanSync(dir);
      if (planPath) return { ok: true, workspacePath: dir, issueId: folderIssue, planPath };
      if (draft) return refuse(`found ${draft}, but its plan.id is not ${folderIssue}, the issue this workspace folder belongs to; fix plan.id`);
      return refuse(NO_SPEC);
    }
    if (draft) return resolveUnnamed(dir, draft, requested);
    const parent = dirname(dir);
    if (parent === dir) return refuse(NO_SPEC);
    dir = parent;
  }
}

function resolveUnnamed(dir: string, planPath: string, requested: string | undefined): FinalizeTarget {
  let planId: unknown;
  try {
    planId = readPlanSync(planPath).plan.id;
  } catch (error) {
    return refuse(`found ${planPath}, but it could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const planIssue = typeof planId === 'string' && ISSUE_ID.test(planId) ? planId.toUpperCase() : undefined;
  if (requested && planIssue && requested !== planIssue) return refuse(`--issue ${requested} does not match plan.id ${planIssue} in ${planPath}`);
  const issueId = requested ?? planIssue;
  if (!issueId) return refuse(`found ${planPath} but can't tell which issue it belongs to: the workspace folder isn't named feature-<issue> and plan.id is not an issue ID; pass --issue <id>`);
  return { ok: true, workspacePath: dir, issueId, planPath };
}

export function canPromoteFrom(workspacePath: string, issueId: string): boolean {
  if (basename(workspacePath).toLowerCase() === `feature-${issueId.toLowerCase()}`) return true;
  try {
    return realpathSync(homeWorkspacePath(resolveIssueHome(issueId).config, issueId)) === realpathSync(workspacePath);
  } catch {
    return false;
  }
}
