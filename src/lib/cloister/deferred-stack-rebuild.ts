/**
 * PAN-5950: whether a deferred verification rebuilds the workspace stack.
 *
 * A required gate that could not run (`infraUnavailable`, PAN-2461) defers the
 * verification. The runner used to answer every deferral with
 * `rebuildWorkspaceStack`, so a container the PAN-5809 readiness door had just
 * started still got its whole stack torn down and rebuilt. The runner now
 * rebuilds only when the gate reports a broken stack (`stackBroken`): the
 * gate's container does not exist, or a start was attempted and it still is
 * not running. A stopped container is started by the door, never rebuilt.
 *
 * The rebuild never asks for `wipeVolumes`, so named volumes (a workspace's
 * database data) survive it. Only an operator's explicit
 * `pan workspace rebuild --wipe-volumes` deletes them.
 */
import { Effect } from 'effect';

import type { RebuildWorkspaceStackResult } from '../workspace/rebuild-stack.js';
import type { StackRebuildDecision } from './deferred-verification.js';

export type DeferredStackRebuild = 'not-needed' | 'rebuilt' | 'rebuild-failed';

export interface DeferredStackRebuildDeps {
  rebuild: (issueId: string, onProgress: (message: string) => void) => Promise<RebuildWorkspaceStackResult>;
}

const defaultDeps: DeferredStackRebuildDeps = {
  rebuild: async (issueId, onProgress) => {
    const { rebuildWorkspaceStack } = await import('../workspace/rebuild-stack.js');
    return Effect.runPromise(rebuildWorkspaceStack(issueId, { onProgress }));
  },
};

/** Whether a deferral rebuilds: only a gate that found its stack broken does. Journaled before the rebuild runs. */
export function stackRebuildDecision(gate: { stackBroken?: boolean }): StackRebuildDecision {
  return gate.stackBroken === true ? 'rebuilding' : 'not-needed';
}

/** Rebuilds the issue's workspace stack only when the deferred gate reports it broken. Never throws. */
export async function rebuildStackAfterDeferral(
  issueId: string,
  gate: { name: string; stackBroken?: boolean },
  logPrefix: string,
  deps: Partial<DeferredStackRebuildDeps> = {},
): Promise<DeferredStackRebuild> {
  if (stackRebuildDecision(gate) === 'not-needed') {
    console.warn(`[${logPrefix}] ${issueId}: gate "${gate.name}" could not run, but its stack is not broken; no stack rebuild`);
    return 'not-needed';
  }
  const d: DeferredStackRebuildDeps = { ...defaultDeps, ...deps };
  console.warn(`[${logPrefix}] ${issueId}: gate "${gate.name}" found its stack broken; rebuilding the workspace stack (volumes kept)`);
  try {
    const result = await d.rebuild(issueId, (message) => console.log(`[${logPrefix}] ${issueId} stack rebuild: ${message}`));
    if (result.success) return 'rebuilt';
    console.warn(`[${logPrefix}] Stack rebuild for ${issueId} failed: ${result.error}`);
  } catch (err) {
    console.warn(`[${logPrefix}] Could not settle stack rebuild for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return 'rebuild-failed';
}
