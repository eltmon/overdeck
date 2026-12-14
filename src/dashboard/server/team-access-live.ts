/**
 * The live `TeamAccessDeps` for `authorizeWorkspace` (PAN-630 D-23).
 *
 * `team-access.ts` stays pure and takes its deps as a parameter; this module
 * binds them to the running system: the membership snapshot, `projects.yaml`,
 * the issue-prefix project resolver and each agent's `state.json` (through the
 * leaf `agent-state-read.js`). It is a separate module so no import cycle forms
 * between the contract and the membership service (`lint:circular`).
 */
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../lib/projects.js';
import { teamMembership } from './services/team-membership.js';
import type { TeamAccessDeps } from './team-access.js';

export function liveTeamAccessDeps(): TeamAccessDeps {
  return {
    effectiveRole: (orgId, userId, projectKey) => teamMembership().effectiveRole(orgId, userId, projectKey),
    projectExists: (projectKey) => getProjectSync(projectKey) !== null,
    issueProject: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
    agentIssue: (agentId) => {
      try {
        return getAgentState(agentId)?.issueId || null;
      } catch {
        // An unreadable or unsafe agent id resolves to no agent: the request is denied (D-7).
        return null;
      }
    },
  };
}
