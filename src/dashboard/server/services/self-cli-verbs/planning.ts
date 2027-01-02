/** PAN-5754 WI-18: plan finalize, plan done and plan next-part. */
import type { SelfCliVerb } from './types.js';

export const VERBS: readonly SelfCliVerb[] = [
  // plan finalize finds the plan from the workspace and takes no argument: commander refuses one (PAN-7812).
  // The command reads --issue (PAN-6991); issueFlag binds the plan to the caller by refusing another
  // issue's --issue and always appending the caller's own. --no-quality-lint (an emergency bypass) is not forwarded.
  // PAN-7326: a work agent finalizes its own provisional plan on the small path. The job runs with the
  // dashboard's rights, so the once-only rule is the command's own (`plan-finalize.ts`), keyed on the
  // OVERDECK_AGENT_ID that `selfJobEnv` sets from the token. A swarm slot has role `work` too; the
  // command refuses it.
  {
    prefix: ['plan', 'finalize'], roles: ['plan', 'work'], positionals: 0, issueFlag: 'issue',
    flags: { workspace: 'workspacePath', json: 'switch', 'no-promote': 'switch', 'no-prd': 'switch', critic: 'switch' }, aliases: { w: 'workspace' },
  },
  { prefix: ['plan', 'done'], roles: ['plan'], positionals: 1, issuePositional: 0, defaultIssuePositional: true, flags: { 'no-prd': 'switch' } },
  // PAN-8466: the job has the dashboard's rights, so the row binds it to the caller's own ticket. A swarm slot has
  // role `work` too; the door refuses it by the OVERDECK_AGENT_ID that `selfJobEnv` sets from the token.
  { prefix: ['plan', 'next-part'], roles: ['work'], positionals: 1, issuePositional: 0, defaultIssuePositional: true, flags: { json: 'switch' } },
];
