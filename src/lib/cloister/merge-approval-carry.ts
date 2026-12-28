/**
 * PAN-7238: keep an approval valid when the merge door brings a branch up to
 * date. The door pushes a new head, and the merge gate accepts only an approval
 * of the exact head. When the pull request's own patch is the same before and
 * after (`git patch-id --stable`), the approval is posted for the new head with
 * the merge train's carry (PAN-4801). Anything else answers false, and the
 * approval stays where it was.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { buildRealReconcileDeps, gitPatchId } from './merge-train-deps.js';
import type { ApprovalCarry } from './merge-train-reconciler.js';
import { getPrFacts } from './pr-facts.js';
import { fetchAgain } from '../git/fetch-again.js';

const execFileAsync = promisify(execFile);

/** GitHub can name the old head for some seconds after a push (PAN-6527). */
const HEAD_READ_ATTEMPTS = 5;
const HEAD_READ_DELAY_MS = 3_000;

export interface CarryAcrossCatchUpInput {
  issueId: string;
  /** The approved head, and the head the door pushed. */
  from: string;
  to: string;
  targetBranch: string;
  /** The workspace, and the trusted git environment it is read through. */
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface CarryAcrossCatchUpDeps {
  git?: (args: string[]) => Promise<string>;
  patchId?: (base: string, head: string) => Promise<string>;
  readHead?: () => Promise<string | null>;
  carry?: (issueId: string, carry: ApprovalCarry) => Promise<boolean>;
}

/** Never throws: false means that the new head has no approval. */
export async function carryApprovalAcrossCatchUp(input: CarryAcrossCatchUpInput, deps: CarryAcrossCatchUpDeps = {}): Promise<boolean> {
  const { issueId, from, to, cwd, env } = input;
  const git = deps.git ?? (async (args: string[]) => (await execFileAsync('git', args, { cwd, env, encoding: 'utf-8', timeout: 30_000 })).stdout.trim());
  const patchId = deps.patchId ?? ((base: string, head: string) => gitPatchId(cwd, base, head, env));
  const readHead = deps.readHead
    ?? (async () => (await getPrFacts(issueId, {}, { preferBranch: `feature/${issueId.toLowerCase()}`, fresh: true })).headSha);
  const carry = deps.carry ?? ((id, value) => buildRealReconcileDeps().carryApproval!(id, value));
  try {
    await fetchAgain(() => git(['fetch', 'origin', input.targetBranch]));
    const target = await git(['rev-parse', 'FETCH_HEAD']);
    const before = await patchId(await git(['merge-base', from, target]), from);
    const after = await patchId(await git(['merge-base', to, target]), to);
    if (!before || before !== after) {
      console.log(`[merge] ${issueId}: the patch changed between ${from.slice(0, 12)} and ${to.slice(0, 12)}, so its approval is not carried`);
      return false;
    }
    for (let attempt = 1; (await readHead())?.toLowerCase() !== to.toLowerCase(); attempt += 1) {
      if (attempt >= HEAD_READ_ATTEMPTS) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, HEAD_READ_DELAY_MS));
    }
    return await carry(issueId, { from, to, patchId: after });
  } catch (error) {
    console.warn(`[merge] ${issueId}: approval not carried to ${to.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
