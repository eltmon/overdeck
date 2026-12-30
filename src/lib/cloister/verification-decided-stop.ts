/**
 * PAN-4531: when a verification run's outcome is already decided, it must stop
 * before its next local gate asks for the single CPU admission slot
 * (cloister/quality-gate-admission.ts). Decided means, in this order:
 *
 * 1. the PR merged (the existing merged skip);
 * 2. the agent committed past the head under verification — review
 *    verification only, by the one same-head rule in verification-head.ts;
 * 3. in `ci` tests mode, the CI test job for the verified head is red.
 *
 * The runner asks before its first local gate, before each quality gate, and
 * once after the last one. See docs/PIPELINE-GATES.md.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { snapshotWorkspaceHeads, type HeadAnchor } from '../git-utils.js';
import { resolveTrustedWorkspaceRepoRoots, workspacePathGitEnv } from '../git/trusted-git-env.js';
import type { WorkspaceRepoRoot } from '../project-repos.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { readLatestCiTestResult } from './verification-cycles.js';
import { skipMergedVerification } from './verification-escalation.js';
import { classifyVerificationHead, isSameVerificationHead, type VerificationHeadRelation } from './verification-head.js';
import type { VerificationRunnerOutcome } from './verification-types.js';
import { ciVerdictHead8 } from './verified-head.js';

const execAsync = promisify(exec);

/**
 * The workspace's current HEAD, eight chars, or undefined when git cannot say. PAN-6772: read
 * through the workspace's trusted git dir (`workspacePathGitEnv`); undefined when it is refused.
 */
export async function readWorkspaceHeadShort(workspacePath: string, issueId: string): Promise<string | undefined> {
  try {
    const env = await workspacePathGitEnv(issueId, workspacePath);
    const { stdout } = await execAsync('git rev-parse --short=8 HEAD', { cwd: workspacePath, encoding: 'utf-8', timeout: 10_000, ...(env ? { env } : {}) });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * PAN-4527: where HEAD stands against the launch head, and the eight-char head
 * a verdict belongs to: the launch head while HEAD is still that head or the
 * worker's own sync merge of it, otherwise the workspace's current HEAD (in a
 * polyrepo, the primary member repo's current head, PAN-4624).
 */
export async function readVerifiedHead(
  repoRoots: WorkspaceRepoRoot[],
  launchHead: HeadAnchor | undefined,
  launchHeadShort: string | undefined,
  issueId: string,
  workspacePath: string,
): Promise<{ relation: VerificationHeadRelation; short: string | undefined }> {
  // PAN-6944: a members snapshot throws on a missing member; that reads as an unreadable head here.
  const current = await snapshotWorkspaceHeads(issueId, workspacePath).catch((err: unknown) => {
    if (repoRoots.some((root) => root.layout === 'members')) return undefined;
    throw err;
  });
  // PAN-6772: the classification's git runs through each root's registered git dir.
  const trusted = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath).catch(() => null);
  const relation = trusted ? await classifyVerificationHead(trusted, launchHead, current, { ownSync: !issueStaysLocal(issueId) }) : 'unknown';
  if (isSameVerificationHead(relation)) return { relation, short: launchHeadShort };
  return { relation, short: ciVerdictHead8(repoRoots, current, await readWorkspaceHeadShort(workspacePath, issueId)) ?? launchHeadShort };
}

/** Why a run stopped before its remaining local gates. */
export type DecidedStop =
  | { kind: 'merged'; outcome: VerificationRunnerOutcome }
  | { kind: 'superseded'; head: string | undefined }
  | { kind: 'ci-red' };

export interface DecidedStopCheck {
  /** Re-check until a stop is found; once decided, stays decided. */
  isDecided(): Promise<boolean>;
  readonly stop: DecidedStop | undefined;
}

export function createDecidedStopCheck(input: {
  issueId: string;
  workspacePath: string;
  logPrefix: string;
  repoRoots: WorkspaceRepoRoot[];
  launchHead: HeadAnchor | undefined;
  launchHeadShort: string | undefined;
  testsMode: 'ci' | 'local';
  /** Merge verification never syncs and owns its workspace, so it is never superseded. */
  checkSuperseded: boolean;
}): DecidedStopCheck {
  let stop: DecidedStop | undefined;
  return {
    get stop() { return stop; },
    async isDecided() {
      if (stop) return true;
      const merged = await skipMergedVerification(input.issueId, input.logPrefix, input.workspacePath);
      if (merged) {
        stop = { kind: 'merged', outcome: merged };
        return true;
      }
      const verified = await readVerifiedHead(input.repoRoots, input.launchHead, input.launchHeadShort, input.issueId, input.workspacePath);
      if (input.checkSuperseded && verified.relation === 'moved') {
        stop = { kind: 'superseded', head: verified.short };
      } else if (input.testsMode === 'ci' && readLatestCiTestResult(input.workspacePath, verified.short) === 'failed') {
        stop = { kind: 'ci-red' };
      }
      return stop !== undefined;
    },
  };
}

/**
 * The CI test job's part in the run's verdict (PAN-3965): `red` fails the
 * `test` gate, `clear` leaves the verdict to the local gates. PAN-6178: the
 * newest CI test result for the verified head decides, not the one the sticky
 * ci-red stop saw. A failed job re-run green since the stop is `clear` when
 * every local gate ran, and `rerun` when the stop skipped gates: nothing
 * proved them, so the run restarts on the same head. Without a stop, red CI
 * only replaces a clean local run.
 */
export function ciTestGateVerdict(input: {
  stoppedCiRed: boolean;
  newestCiTestFailed: boolean;
  notRunCount: number;
  localFailed: boolean;
}): 'red' | 'clear' | 'rerun' {
  if (input.stoppedCiRed) {
    if (input.newestCiTestFailed) return 'red';
    return input.notRunCount > 0 ? 'rerun' : 'clear';
  }
  return input.newestCiTestFailed && !input.localFailed ? 'red' : 'clear';
}
