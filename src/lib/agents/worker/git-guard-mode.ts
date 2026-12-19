/**
 * PAN-6872: the git guard mode of a relaunched agent.
 *
 * `worker.json` is written once `spawnRun` returns, so a first launch states its
 * mode itself; every relaunch asks here. A worker gets the default guard only
 * when its facts say `readOnly: false`: facts that are missing or unreadable
 * mean the read-only guard.
 */
import { readFileSync } from 'node:fs';

import type { GitGuardMode } from '../../launcher-git-guard.js';
import type { Role } from '../role.js';
import { isWorkerId, workerFactsPath } from './ids.js';

/** The id settles it too: the runtime adapters launch every agent with role `work`. */
export function relaunchGitGuardMode(agentId: string, role?: Role): GitGuardMode {
  if (role !== 'worker' && !isWorkerId(agentId)) return 'default';
  try {
    return JSON.parse(readFileSync(workerFactsPath(agentId), 'utf8'))?.readOnly === false ? 'default' : 'read-only';
  } catch {
    return 'read-only';
  }
}
