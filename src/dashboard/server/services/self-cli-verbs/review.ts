/**
 * PAN-5754 WI-18: the review and test agents' verdict and convoy verbs. Each verdict type is its
 * own row, so a review agent can post only a review verdict, a test agent only test or uat, and a
 * work agent never records its own review verdict.
 */
import type { SelfCliVerb } from './types.js';

const VERDICT_FLAGS = {
  status: 'value', notes: 'value', 'uat-status': 'value', 'uat-notes': 'value', 'tested-sha': 'value', 'run-id': 'value',
} as const;

export const VERBS: readonly SelfCliVerb[] = [
  { prefix: ['admin', 'specialists', 'done', 'review'], roles: ['review'], positionals: 1, issuePositional: 0, flags: VERDICT_FLAGS },
  { prefix: ['admin', 'specialists', 'done', 'test'], roles: ['test'], positionals: 1, issuePositional: 0, flags: VERDICT_FLAGS },
  { prefix: ['admin', 'specialists', 'done', 'uat'], roles: ['test'], positionals: 1, issuePositional: 0, flags: VERDICT_FLAGS },
  {
    prefix: ['review', 'spawn-reviewer'], roles: ['review'], positionals: 1, issuePositional: 0,
    flags: { 'sub-role': 'value', 'run-id': 'value', workspace: 'workspacePath', output: 'workspacePath', context: 'workspacePath' },
  },
  { prefix: ['admin', 'seed-uat-fixtures'], roles: ['test'], positionals: 1, issuePositional: 0, flags: { local: 'switch' } },
];
