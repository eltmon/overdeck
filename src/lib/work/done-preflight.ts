import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Cause, Effect, Exit } from 'effect';

import { sandboxMountPointPaths } from '../agent-isolation/mount-point-shape.js';
import { resolveTrustedWorkspaceRepoRoots, type TrustedWorkspaceRepoRoot } from '../git/trusted-git-env.js';
import { isOverdeckOwnedOnlyStatus, parsePorcelainStatusPaths } from '../state-plane.js';
import { readWorkspacePlan } from '../xbrief/io.js';
import { subItemsOf, type XBriefDocument } from '../xbrief/types.js';
import { runContractGateCheck } from './contract-gates.js';
import { runTestRequirementCheck } from './test-requirement-gate.js';

const execAsync = promisify(exec);
const terminal = new Set(['completed', 'cancelled']);

function displaySubItemId(itemId: string, subItemId: string): string {
  return subItemId.startsWith(`${itemId}.`) ? subItemId : `${itemId}.${subItemId}`;
}

export function evaluateIncompletePlanItems(doc: XBriefDocument | null): string[] {
  if (!doc) return ['  The required xBRIEF checklist is missing or unreadable; return the issue to planning before completion.'];
  const incomplete = doc.plan.items.flatMap((item) => {
    if (item.status === 'cancelled') return [];
    const lines: string[] = [];
    if (!terminal.has(item.status)) lines.push(`    - ${item.id} ${item.title} (${item.status})`);
    for (const child of subItemsOf(item)) {
      if (!terminal.has(child.status)) lines.push(`    - ${displaySubItemId(item.id, child.id)} ${child.title} (${child.status})`);
    }
    return lines;
  });
  return incomplete.length === 0 ? [] : [`  Incomplete plan items (${incomplete.length}):`, ...incomplete];
}

export async function checkIncompletePlanItems(workspacePath: string, _issueId?: string): Promise<string[]> {
  // Rethrow the plan reader's own error (e.g. XBriefMergeConflictError with its path and
  // fix instructions) instead of Effect.runPromise's wrapper, whose message is empty.
  const exit = await Effect.runPromiseExit(readWorkspacePlan(workspacePath));
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return evaluateIncompletePlanItems(exit.value);
}

/**
 * Generated devcontainer harness (`pan workspace render-devcontainer`):
 * reproducible runtime artifacts, never commit targets. Excluded from the
 * uncommitted-changes check unconditionally — without this, the preflight
 * fails on `?? .devcontainer/` / `?? dev` and agents infer they must delete
 * workspace infrastructure to unblock `pan done` (MIN-896/MIN-898).
 */
const GENERATED_HARNESS_PATHS = ['.devcontainer/', '.devcontainer', 'dev'];

function isGeneratedHarnessStatus(porcelain: string): boolean {
  const path = porcelain.slice(3).trim();
  return GENERATED_HARNESS_PATHS.some((p) => path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`));
}

/** Pure, exported for tests: drop Overdeck-owned (state-plane + `.pan/`/`.overdeck/` runtime) and generated-harness lines from `git status --porcelain`. */
export function filterUncommittedPorcelainLines(porcelain: string): string[] {
  return porcelain.split('\n').map((line) => line.trimEnd()).filter(Boolean)
    .filter((line) => !isOverdeckOwnedOnlyStatus(line))
    .filter((line) => !isGeneratedHarnessStatus(line));
}

/** PAN-6162: drop `pan done` lines for sandbox mount points (`sandboxMountPointPaths`). */
export async function dropSandboxMountPointLines(lines: readonly string[], repoRoot: string, gitEnv?: NodeJS.ProcessEnv): Promise<string[]> {
  const drop = new Set(await sandboxMountPointPaths(lines.join('\n'), repoRoot, gitEnv));
  // Decode with the same parser sandboxMountPointPaths uses, so a quoted or escaped path still matches.
  return lines.filter((line) => !(line.startsWith('?? ') && drop.has(parsePorcelainStatusPaths(line)[0] ?? '')));
}

async function uncommittedLines(dir: string, gitEnv?: NodeJS.ProcessEnv): Promise<string[]> {
  // -uall: list untracked files individually instead of collapsing dirs, so
  // state-plane paths (.pan/review/ etc.) inside an untracked .pan/ dir are
  // still matched and filtered — a collapsed `?? .pan/` line is not.
  const { stdout } = await execAsync('git status --porcelain -uall', { cwd: dir, ...(gitEnv ? { env: gitEnv } : {}) });
  return dropSandboxMountPointLines(filterUncommittedPorcelainLines(stdout), dir, gitEnv);
}

/**
 * PAN-6702: each registered repository root runs git through its trusted git environment, never
 * the workspace's `.git` file. The workspace root of a polyrepo workspace (the wrapper repository,
 * no registered root) keeps plain git: the agent cannot replace its `.git`, the sandbox's mount
 * point, because it cannot rename the workspace directory itself.
 */
async function checkUncommittedChanges(workspacePath: string, roots: readonly TrustedWorkspaceRepoRoot[]): Promise<string[]> {
  const top = resolve(workspacePath);
  if (existsSync(join(workspacePath, '.git'))) {
    try {
      const lines = await uncommittedLines(workspacePath, roots.find((root) => resolve(root.dir) === top)?.gitEnv);
      return lines.length === 0 ? [] : ['  Uncommitted changes:', ...lines.map((line) => `    ${line}`)];
    } catch { return []; }
  }
  const failures: string[] = [];
  for (const root of roots) {
    if (resolve(root.dir) === top) continue;
    try {
      const lines = await uncommittedLines(root.dir, root.gitEnv);
      if (lines.length > 0) failures.push(`  Uncommitted changes in ${relative(top, root.dir)}/:`, ...lines.map((line) => `    ${line}`));
    } catch { /* ignore unreadable sub-repositories */ }
  }
  return failures;
}

/**
 * Run the `pan done` preflight checks and return every failure line (empty when clean). `gitRoots`:
 * the workspace's repository roots with their trusted git environments (PAN-6702), resolved here
 * when the caller has none.
 */
export async function runPreflightChecks(
  workspacePath: string,
  issueId: string,
  testWaived?: string,
  gitRoots?: readonly TrustedWorkspaceRepoRoot[],
): Promise<string[]> {
  const roots = gitRoots ?? await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  const top = resolve(workspacePath);
  const failures = [
    ...await checkIncompletePlanItems(workspacePath, issueId),
    ...await checkUncommittedChanges(workspacePath, roots),
    ...await Effect.runPromise(runTestRequirementCheck(workspacePath, issueId, testWaived, roots.find((root) => resolve(root.dir) === top)?.gitEnv)),
  ];
  // PAN-6299: contract gates judge the committed tree, so they run only once the cheaper checks pass.
  if (failures.length > 0) return failures;
  return runContractGateCheck(roots, issueId);
}
