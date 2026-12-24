/** PAN-5754 WI-18: plan finalize and plan done. */
import type { SelfCliVerb } from './types.js';

export const VERBS: readonly SelfCliVerb[] = [
  // plan finalize finds the plan from the workspace; the issue positional is optional and, when
  // absent, the server appends the caller's own. --no-quality-lint (an emergency bypass) is not forwarded.
  // The command itself ignores the positional and reads --issue instead (PAN-6991); issueFlag binds
  // the plan to the caller by refusing another issue's --issue and always appending the caller's own.
  // PAN-7326: a work agent finalizes its own provisional plan on the small path. The job runs with the
  // dashboard's rights, so the once-only rule is the command's own (`plan-finalize.ts`), keyed on the
  // OVERDECK_AGENT_ID that `selfJobEnv` sets from the token. A swarm slot has role `work` too; the
  // command refuses it.
  {
    prefix: ['plan', 'finalize'], roles: ['plan', 'work'], positionals: 1, issuePositional: 0, defaultIssuePositional: true, issueFlag: 'issue',
    flags: { workspace: 'workspacePath', json: 'switch', 'no-promote': 'switch', 'no-prd': 'switch', critic: 'switch' }, aliases: { w: 'workspace' },
  },
  { prefix: ['plan', 'done'], roles: ['plan'], positionals: 1, issuePositional: 0, defaultIssuePositional: true, flags: { 'no-prd': 'switch' } },
];
