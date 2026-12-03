/** PAN-5754 WI-18: plan finalize and plan done. */
import type { SelfCliVerb } from './types.js';

export const VERBS: readonly SelfCliVerb[] = [
  // plan finalize finds the plan from the workspace; the issue positional is optional and, when
  // absent, the server appends the caller's own. --no-quality-lint (an emergency bypass) is not forwarded.
  {
    prefix: ['plan', 'finalize'], roles: ['plan'], positionals: 1, issuePositional: 0, defaultIssuePositional: true,
    flags: { workspace: 'workspacePath', json: 'switch', 'no-promote': 'switch', 'no-prd': 'switch', critic: 'switch' }, aliases: { w: 'workspace' },
  },
  { prefix: ['plan', 'done'], roles: ['plan'], positionals: 1, issuePositional: 0, defaultIssuePositional: true, flags: { 'no-prd': 'switch' } },
];
