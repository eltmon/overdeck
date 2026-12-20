/**
 * Proposed changes from a plan (PAN-6658 FR-6).
 *
 * Every item of an xBRIEF plan whose status is not `cancelled` proposes the
 * files in its `metadata.files_scope`, completed items included (D-11): a
 * later `in_progress` or `made` change for the same file supersedes the
 * proposal when the impact engine collapses changes (D-10).
 *
 * `planChanges` is pure. `readIssuePlan` finds an issue's spec (workspace,
 * feature-branch ref, or plan home) and overlays item statuses from the
 * continue file, because statuses live there and not in the spec.
 */
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { ImpactChange } from '@overdeck/contracts';

import { hostGitEnv } from '../git/folder-git.js';
import { isBookkeepingPath } from '../cloister/bookkeeping-paths.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { continueStatePath, readItemStatusesAsync } from '../xbrief/continue-state.js';
import { applyItemStatuses, parseXBriefDocument } from '../xbrief/io.js';
import { findIssuePlan } from '../xbrief/issue-plan-lookup.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { hasGlobChars, splitWorkspacePath } from './match.js';
import type { ProjectRepoRef, SourceResult } from './match.js';

const execFileAsync = promisify(execFile);
const REF_LOCATOR = /^(refs\/[^:]+):(.+)$/;

/** D-9: bookkeeping paths and `.overdeck/` never count as changes. */
export function isIgnoredChangePath(path: string): boolean {
  return isBookkeepingPath(path) || path.startsWith('.overdeck/');
}

/**
 * `proposed` changes for every `files_scope` entry of every non-cancelled item.
 * `repoDirs` maps a repo key to its primary checkout, for the D-17 `absolutePath` candidate.
 */
export function planChanges(
  doc: XBriefDocument,
  planLabel: string,
  repos: readonly ProjectRepoRef[],
  repoDirs: ReadonlyMap<string, string>,
  projectKey: string,
): SourceResult {
  const issueId = doc.plan.id ? doc.plan.id.toUpperCase() : null;
  const changes: ImpactChange[] = [];
  const warnings: string[] = [];
  for (const item of doc.plan.items ?? []) {
    if (item.status === 'cancelled') continue;
    for (const entry of item.metadata?.files_scope ?? []) {
      if (isIgnoredChangePath(entry)) continue;
      const split = splitWorkspacePath(entry, repos);
      if (!split) {
        warnings.push(`files_scope entry "${entry}" in item ${item.id} names no repo of project ${projectKey}`);
        continue;
      }
      if (isIgnoredChangePath(split.path)) continue;
      const dir = repoDirs.get(split.repo);
      changes.push({
        state: 'proposed',
        repo: split.repo,
        path: split.path,
        absolutePath: hasGlobChars(split.path) || !dir ? null : join(dir, split.path),
        source: { kind: 'plan-item', issueId, plan: planLabel, itemId: item.id, itemTitle: item.title },
      });
    }
  }
  return { changes, warnings };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * An issue's plan with item statuses from its continue file (D-11), or null
 * when the issue has no plan. `label` is where the plan was found: a path, or
 * `<ref>:<path>` for a spec committed only on a branch.
 */
export async function readIssuePlan(
  issueId: string,
  planHome: string,
  workspacePath: string | null,
): Promise<{ doc: XBriefDocument; label: string } | null> {
  const locator = await findIssuePlan({ issueId, projectRoot: planHome, localWorkspace: workspacePath });
  if (!locator) return null;
  const onRef = REF_LOCATOR.exec(locator);
  const raw = onRef
    ? (await execFileAsync('git', ['-C', planHome, 'show', `${onRef[1]}:${onRef[2]}`], { env: await hostGitEnv(planHome), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout
    : await readFile(locator, 'utf8');
  const workspaceHome = workspacePath ? resolvePlanHome(workspacePath) : null;
  const statusHome = workspaceHome && (await exists(continueStatePath(workspaceHome, issueId))) ? workspaceHome : planHome;
  const doc = applyItemStatuses(parseXBriefDocument(raw, locator), await readItemStatusesAsync(statusHome, issueId));
  return { doc, label: locator };
}

/** A plan file named on the command line; its own item statuses apply. */
export async function readPlanFile(file: string): Promise<{ doc: XBriefDocument; label: string }> {
  return { doc: parseXBriefDocument(await readFile(file, 'utf8'), file), label: file };
}
