/** Workers that somebody still waits for (PAN-7712): they run and have not reported. */
import { listWorkers } from './list.js';

/** The parents, in lower case, of every open worker. `live` holds the live terminal sessions of this machine. */
export async function listOpenWorkerParents(live: ReadonlySet<string>): Promise<Set<string>> {
  const parents = new Set<string>();
  for (const { id, facts, latestReport, standIn, queued } of await listWorkers()) {
    if (latestReport) continue;
    // One that waits for a place at its target has no session yet (PAN-8212).
    // A worker on another machine has no session here; its stand-in says whether it runs.
    const parentId = facts ? live.has(id) && facts.parentId : queued ? queued.parentId : standIn?.state === 'running' && standIn.parentId;
    if (parentId) parents.add(parentId.toLowerCase());
  }
  return parents;
}
