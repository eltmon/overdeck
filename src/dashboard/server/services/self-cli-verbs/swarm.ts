/**
 * PAN-5754 WI-19: the foreman's swarm verbs, pan spawn and workspace add-repo (role work, own
 * issue). `swarm stop|reset` and `recover --operator` (an operator override) are not forwarded.
 */
import type { SelfCliVerb } from './types.js';

const WORK = ['work'] as const;
const json = { json: 'switch' } as const;

export const VERBS: readonly SelfCliVerb[] = [
  { prefix: ['swarm', 'dispatch'], roles: WORK, positionals: 1, issuePositional: 0, flags: json },
  { prefix: ['swarm', 'merge'], roles: WORK, positionals: 2, issuePositional: 0, flags: json },
  { prefix: ['swarm', 'recover'], roles: WORK, positionals: 2, issuePositional: 0, flags: { action: 'value' } },
  { prefix: ['swarm', 'freeze'], roles: WORK, positionals: 1, issuePositional: 0, flags: { reason: 'value' } },
  { prefix: ['swarm', 'resume'], roles: WORK, positionals: 1, issuePositional: 0, flags: {} },
  { prefix: ['swarm', 'status'], roles: WORK, positionals: 1, issuePositional: 0, flags: json },
  { prefix: ['swarm', 'wait'], roles: WORK, positionals: 1, issuePositional: 0, flags: { timeout: 'value', ...json }, longRunning: true },
  // --model is required by pan spawn (the child worker's model), so it is forwarded here.
  // The model must launch on a harness with an OS sandbox, so the child worker stays isolated.
  // `pan spawn` itself refuses while isolation is on: it cannot isolate its pane yet (#4511).
  { prefix: ['spawn'], roles: WORK, positionals: 0, issueFlag: 'issue', flags: { item: 'value', model: 'sandboxedModel', effort: 'value', shared: 'switch' } },
  // Writes another repository's git dir, which the sandbox denies.
  {
    prefix: ['workspace', 'add-repo'], roles: WORK, positionals: 1, issuePositional: 0, variadicRefs: true,
    flags: { 'dry-run': 'switch', group: 'value', new: 'value', project: 'value' },
  },
];
