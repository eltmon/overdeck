/**
 * The workspace head digest a review run id embeds (`agent-<issue>-review-<head8>`).
 * A leaf module so review-convoy.ts can check a saved run's currency without
 * importing review-agent.ts, which imports review-convoy.ts (PAN-5519).
 */
import { exec } from 'child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'util';

import { hostGitEnv } from '../git/folder-git.js';

const execAsync = promisify(exec);

export async function deriveReviewRunHead8(issueId: string, workspace: string): Promise<string> {
  try {
    const { resolvePrimaryWorkspaceRepoDir, resolveWorkspaceRepoRoots } = await import('../project-repos.js');
    const { isKeyedRoot } = await import('../workspace-root-layout.js');
    const roots = resolveWorkspaceRepoRoots(issueId, workspace);
    // PAN-6944: a wrapper or members workspace digests its composite anchor (a degraded wrapper keeps the probe).
    if (roots.some(isKeyedRoot)) {
      const { snapshotWorkspaceHeads } = await import('../git-utils.js');
      const anchor = await snapshotWorkspaceHeads(issueId, workspace);
      return anchor
        ? createHash('sha1').update(anchor).digest('hex').substring(0, 8)
        : 'unknown';
    }

    // PAN-3037: the primary code repo is resolved through the shared helper —
    // the polyrepo wrapper's HEAD never moves, so a wrapper-derived runId would
    // mismatch every live run and kill a healthy convoy on each dispatch.
    const probeDir = resolvePrimaryWorkspaceRepoDir(issueId, workspace);
    const { stdout } = await execAsync(['git', 'rev-parse', 'HEAD'].join(' '), {
      cwd: probeDir,
      env: await hostGitEnv(probeDir),
      encoding: 'utf-8',
      timeout: 10_000,
    });
    // Cut here: `--short=8` answers more characters when 8 are ambiguous, and the verdict record hashes exactly 8 (PAN-8021).
    return stdout.trim().slice(0, 8) || 'unknown';
  } catch {
    return 'unknown';
  }
}
