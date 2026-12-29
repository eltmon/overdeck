/**
 * Strike workspace reaper (PAN-1882, PAN-2359) — the FALLBACK.
 *
 * A merged strike cleans up after itself: the merged-PR webhook runs
 * `finishStrike` (`strike-completion.ts`, PAN-3981), which stops the strike
 * agent through the terminal backend, removes the `feature-<id>-strike`
 * worktree and deletes the `strike/<id>` branch. This patrol catches what that
 * missed (a dropped webhook, a restart mid-run) and logs every reap as a miss,
 * so a completion path that stops working shows up.
 *
 * Each patrol it removes a `strike/<id>` worktree when its branch's content is
 * on `origin/main` AND the terminal backend confirms no live `strike-<id>`
 * agent. "On main" is squash-aware (`isStrikeBranchMerged`): strikes land by
 * squash merge, and a squashed branch stays commits-ahead of main forever.
 *
 * Safety: only `strike/*` worktrees are eligible (never `feature/*`, the active
 * pipeline); a worktree is reaped only when its branch AUTHORED commits
 * (walk-reflogs > 1) whose content is all on origin/main, and liveness answered
 * a confirmed death — an indeterminate probe never reaps. A freshly-created
 * strike branch sits at origin/main's HEAD with a single reflog entry, so the
 * reflog guard prevents reaping a workspace before the agent has committed.
 */

import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { emitActivityEntry } from '../activity-logger.js';
import { pathResponsibility } from '../projects/responsible.js';
import { deleteLocalBranch } from '../git/branch-delete.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { reportKeptWorkspace, workLostByRemoval } from '../workspaces/removal-guard.js';
import { isStrikeBranchMerged, parseWorktreePorcelain } from './strike-completion.js';

const execAsync = promisify(exec);
// PAN-5702 (F-15): branch names and paths go to git as argv, never through a shell.
const execFileAsync = promisify(execFile);

export async function reapMergedStrikeWorkspaces(projectRoot: string = process.cwd()): Promise<string[]> {
  const actions: string[] = [];
  if (!pathResponsibility(projectRoot).ours) return actions; // PAN-7850

  let porcelain: string;
  try {
    const { stdout } = await execAsync('git worktree list --porcelain', { cwd: projectRoot, encoding: 'utf-8' });
    porcelain = stdout;
  } catch {
    return actions; // not a git repo / no worktrees — nothing to do
  }

  for (const { path, branch } of parseWorktreePorcelain(porcelain)) {
    if (!branch.startsWith('strike/')) continue; // strike worktrees only — never feature/*
    const issueId = branch.slice('strike/'.length); // e.g. "pan-1864"
    if (!issueId) continue;

    // A live strike is using this worktree — leave it alone. Ask the selected
    // terminal backend: on Herdr a strike has no tmux session, so a tmux probe
    // would call every live strike dead. Only a confirmed death reaps.
    const verdict = await isAlive(`strike-${issueId}`).catch(
      (): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }),
    );
    if (!isConfirmedDead(verdict)) continue;

    // Reap only when the branch's content is on origin/main (squash-aware), so
    // unmerged strike work is never lost.
    const merged = await isStrikeBranchMerged(projectRoot, branch);
    if (!merged.merged) continue;

    // A fresh strike branch is created at origin/main's HEAD and is also
    // 0 commits ahead, but it has not authored any commits yet. Only reap
    // branches that actually authored commits and are now fully merged.
    let reflogCount: number;
    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--walk-reflogs', '--count', branch, '--'], { cwd: projectRoot, encoding: 'utf-8' });
      reflogCount = Number(stdout.trim());
      if (Number.isNaN(reflogCount)) continue;
    } catch {
      continue; // can't determine authorship — leave it for a future patrol
    }
    if (reflogCount <= 1) continue; // never-committed branch (fresh strike) — don't reap

    // PAN-7304: a merged branch says nothing about files that were never committed.
    const lost = await workLostByRemoval(path, issueId.toUpperCase(), 'judged');
    if (lost) {
      await reportKeptWorkspace(issueId, path, lost);
      continue;
    }

    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', '--', path], { cwd: projectRoot });
      // Branch content is on origin/main (verified above) — safe to delete.
      // PAN-6734: deleteLocalBranch, since `git branch -D` replaces the shared config file.
      await deleteLocalBranch(projectRoot, branch, { force: true }).catch(() => {});
      const action = `Reaped merged strike workspace ${path} (branch ${branch}; ${merged.reason}) — `
        + 'strike completion (finishStrike) should have cleaned this up when the PR merged';
      actions.push(action);
      console.warn(`[deacon] ${action}`);
      emitActivityEntry({ source: 'cloister', level: 'warn', audience: 'diagnostic', message: `[deacon] ${action}` });
    } catch {
      // worktree busy / already gone — retry next patrol
    }
  }

  return actions;
}
