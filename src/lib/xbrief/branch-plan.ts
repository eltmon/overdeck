/**
 * An issue's plan as its feature branch holds it (PAN-8011).
 *
 * `pan plan finalize` commits the plan to `feature/<issue>`, so a planned issue
 * without a workspace has its plan there and on no disk. The local branch is
 * asked first, then `origin/feature/<issue>` as the last fetch left it. These
 * reads never fetch.
 *
 * Polled routes ask this for many issues, so one listing of the branch tips
 * serves them all until a branch moves, and each branch's answer is kept until
 * its tip changes.
 */
import { createRefStoreMemo } from '../git/ref-store-memo.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { isIssueSpecPath, SPECS_DIR } from './issue-plan-lookup.js';
import { readPlanAt, runPlanGit, type OriginPlan } from './origin-plans.js';

/** `unknown`: git could not answer, or the file is not a plan. */
export type BranchPlanRead = { kind: 'found'; plan: OriginPlan } | { kind: 'none' } | { kind: 'unknown' };

/** Full ref name → commit, for every feature branch of a repository. */
const tipListings = createRefStoreMemo<ReadonlyMap<string, string>>();
/** Repository and branch → what its tip held. */
const answers = new Map<string, { tip: string; read: BranchPlanRead }>();

async function listTips(repo: string): Promise<ReadonlyMap<string, string>> {
  const out = await runPlanGit(repo, [
    'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/feature/', 'refs/remotes/origin/feature/',
  ]);
  return new Map(out.split('\n').filter(Boolean).map((line) => {
    const space = line.indexOf(' ');
    return [line.slice(space + 1), line.slice(0, space)] as const;
  }));
}

async function readTip(repo: string, branch: string, tip: string, issueId: string): Promise<BranchPlanRead> {
  const key = `${repo}\0${branch}`;
  const kept = answers.get(key);
  if (kept?.tip === tip) return kept.read;
  const listed = await runPlanGit(repo, ['ls-tree', '-z', '--name-only', '--full-tree', tip, '--', SPECS_DIR]);
  const path = listed.split('\0').filter((name) => isIssueSpecPath(name, issueId)).sort()[0];
  const read: BranchPlanRead = path
    ? { kind: 'found', plan: { ...await readPlanAt(repo, tip, path, issueId), path: `${branch}:${path}` } }
    : { kind: 'none' };
  answers.set(key, { tip, read });
  return read;
}

/** `from: 'origin'` asks the fetched branch alone. */
export async function readBranchPlan(projectPath: string, issueId: string, from: 'any' | 'origin' = 'any'): Promise<BranchPlanRead> {
  try {
    const repo = resolvePlanHome(projectPath);
    const tips = await tipListings(repo, 'feature-tips', () => listTips(repo));
    const name = `feature/${issueId.toLowerCase()}`;
    for (const [ref, branch] of [[`refs/heads/${name}`, name], [`refs/remotes/origin/${name}`, `origin/${name}`]] as const) {
      const tip = tips.get(ref);
      if (!tip || (from === 'origin' && branch === name)) continue;
      const read = await readTip(repo, branch, tip, issueId);
      if (read.kind === 'found') return read;
    }
    return { kind: 'none' };
  } catch {
    return { kind: 'unknown' };
  }
}

export function _resetBranchPlansForTests(): void {
  tipListings.clear();
  answers.clear();
}
