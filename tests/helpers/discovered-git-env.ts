/**
 * PAN-6702 test seam: host sync-main and `pan done` run git only through the git dir a project's
 * registered checkout records for the workspace (`src/lib/git/trusted-git-env.ts`). Tests whose
 * repositories are plain clones with no registered project mock `workspaceRootGitEnv` with this:
 * the git dir found by discovery, as before. Real resolution is tested in
 * `tests/unit/lib/workspace-git-dir.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export async function discoveredGitEnv(_issueId: string, root: { dir: string }): Promise<NodeJS.ProcessEnv> {
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root.dir, encoding: 'utf8' }).trim();
  return { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: resolve(root.dir) };
}
