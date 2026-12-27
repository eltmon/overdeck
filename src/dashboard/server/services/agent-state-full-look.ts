/**
 * The full look at the agent folders (PAN-7379). The lists of agents ask only about files with a note
 * (`src/lib/agents/agent-state-changes.ts`), so a change that left none would stay unseen: a write by an older program, or a
 * note that could not be written. This goes through all folders, a few every some seconds, also those without a state file.
 * What differs is read by the next list.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { replaceLargeAgentStateChanges } from '../../../lib/agents/agent-state-changes.js';
import { recheckAgentStateFiles } from '../../../lib/agents/agent-state-read.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { agentsWithRemoteState, recheckRemoteStateFiles } from '../../../lib/remote/remote-agent-folders.js';

export const FULL_LOOK_STEP_MS = 5_000;
/** 8,300 folders in 3.5 minutes. */
export const FULL_LOOK_FOLDERS_PER_STEP = 200;

let timer: ReturnType<typeof setTimeout> | null = null;
let left: string[] = [];

/** One step. Reads the names again when the last round is over. */
export async function agentStateFullLookStep(): Promise<void> {
  if (left.length === 0) left = await readdir(join(getOverdeckHome(), 'agents')).catch(() => []);
  const names = left.splice(0, FULL_LOOK_FOLDERS_PER_STEP);
  await recheckAgentStateFiles(names);
  await recheckRemoteStateFiles(names);
}

/**
 * The list of remote agents before the replacement reads what was noted until now, and the one after it takes the position in
 * the new file, without an `await` between (PAN-7188). Else a note written between the replacement and the next list is skipped.
 */
function replaceLargeNotes(): void {
  agentsWithRemoteState();
  replaceLargeAgentStateChanges();
  agentsWithRemoteState();
}

/**
 * Idempotent. Every process that lists agents for a long time runs it: the dashboard, a peer dashboard and the Deacon. Only the
 * primary dashboard owns the notes and replaces the file when it is large, at its start and after each step.
 */
export function startAgentStateFullLook(options: { ownsNotes: boolean }): void {
  if (timer) return;
  if (options.ownsNotes) replaceLargeNotes();
  const schedule = () => {
    timer = setTimeout(() => {
      void agentStateFullLookStep()
        .then(() => { if (options.ownsNotes) replaceLargeNotes(); })
        .catch((error: unknown) => console.warn('[agent-state] full look failed:', error instanceof Error ? error.message : String(error)))
        .finally(() => { if (timer) schedule(); });
    }, FULL_LOOK_STEP_MS);
    timer.unref?.();
  };
  schedule();
}

export function stopAgentStateFullLook(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  left = [];
}
