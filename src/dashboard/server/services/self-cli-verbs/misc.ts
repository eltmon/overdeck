/**
 * PAN-5754 WI-19: worker delegation, the sequencer's backlog write and the knowledge agent.
 * worker run's --parent (another agent), --model/--harness and the linked-machine flags are not
 * forwarded; the server injects --issue=<caller issue>.
 */
import type { SelfCliVerb } from './types.js';

export const VERBS: readonly SelfCliVerb[] = [
  {
    prefix: ['worker', 'run'], roles: ['work', 'plan'], positionals: 0, issueFlag: 'issue', longRunning: true,
    flags: {
      prompt: 'value', brief: 'workspacePath', effort: 'value', 'read-only': 'switch', cwd: 'workspacePath', name: 'value',
      detach: 'switch', timeout: 'value', 'stop-after-report': 'switch',
    },
  },
  { prefix: ['worker', 'wait'], roles: ['work', 'plan'], positionals: 1, longRunning: true, flags: { after: 'value', timeout: 'value' } },
  // The pan-worker skill stops a worker with pan kill; only a worker this caller spawned.
  { prefix: ['kill'], roles: ['work', 'plan'], positionals: 1, ownWorkerPositional: 0, flags: {} },
  { prefix: ['backlog', 'write-sequence'], roles: ['sequencer'], positionals: 1, pathPositionals: [0], flags: { 'project-root': 'workspacePath' } },
  { prefix: ['knowledge'], roles: ['knowledge'], positionals: 1, issuePositional: 0, flags: { focus: 'value', retro: 'switch', effort: 'value' } },
];
