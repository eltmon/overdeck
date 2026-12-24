/** The issue branches of a project's checkout, for resource discovery. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createRefStoreMemo } from '../../../lib/git/ref-store-memo.js';
import { isDeterministicGitFailure } from '../../../lib/overdeck/feature-branch-cache.js';

const execFileAsync = promisify(execFile);

const PROJECT_BRANCH_PATTERNS = [
  'refs/heads/feature/*',
  'refs/remotes/origin/feature/*',
  'refs/heads/bypass/*',
  'refs/remotes/origin/bypass/*',
];

interface ProjectBranchSnapshot {
  local: string[];
  remote: string[];
  ahead: ReadonlySet<string>;
  /** False when a listing failed for now (a timeout) and reads as empty. A refusal such as no `main` lasts until a ref changes. */
  complete: boolean;
}

/** PAN-5972: every refresh asked git twice for each project; now only after a branch moved. */
const projectBranchSnapshots = createRefStoreMemo<ProjectBranchSnapshot>({ keep: (snapshot) => snapshot.complete });

export function loadProjectBranchSnapshot(projectPath: string): Promise<ProjectBranchSnapshot> {
  return projectBranchSnapshots(projectPath, 'project-branches', () => listProjectBranches(projectPath));
}

async function listProjectBranches(projectPath: string): Promise<ProjectBranchSnapshot> {
  let complete = true;
  const run = (extraArgs: string[] = []) => execFileAsync('git', [
    'for-each-ref',
    '--format=%(refname:short)',
    ...extraArgs,
    ...PROJECT_BRANCH_PATTERNS,
  ], {
    cwd: projectPath,
    encoding: 'utf-8',
    timeout: 10000,
  }).catch((error: unknown) => {
    if (!isDeterministicGitFailure(error)) complete = false;
    return { stdout: '' };
  });

  const [allRefs, unmergedRefs] = await Promise.all([
    run(),
    run(['--no-merged=main']),
  ]);
  const branches = allRefs.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const ahead = new Set(unmergedRefs.stdout.split('\n').map((line) => line.trim()).filter(Boolean));

  return {
    local: branches.filter((branch) => !branch.startsWith('origin/')),
    remote: branches.filter((branch) => branch.startsWith('origin/')),
    ahead,
    complete,
  };
}
