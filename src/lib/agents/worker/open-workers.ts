/** Workers that somebody still waits for (PAN-7712): they run and have not reported. */
import { listWorkers } from './list.js';
import { readRemoteStandIn } from './remote-standin.js';

/** The parents, in lower case, of every open worker. `live` holds the live terminal sessions of this machine. */
export async function listOpenWorkerParents(live: ReadonlySet<string>): Promise<Set<string>> {
  const parents = new Set<string>();
  for (const { id, facts, latestReport } of await listWorkers()) {
    if (latestReport) continue;
    // A worker on another machine has no session here; its stand-in says whether it runs.
    const standIn = facts ? null : await readRemoteStandIn(id);
    const parentId = facts ? live.has(id) && facts.parentId : standIn?.state === 'running' && standIn.parentId;
    if (parentId) parents.add(parentId.toLowerCase());
  }
  return parents;
}
