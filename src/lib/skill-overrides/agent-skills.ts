/**
 * PAN-6239: `GET /api/agents/:id/skills`, an issue agent's effective skill set
 * for the dashboard Skills panel. The agent's state names its workspace,
 * issue, role and harness; the set is built read-only by
 * `loadEffectiveSkills`. A change from the panel writes the issue level
 * (`PUT /api/skills/overrides`), so `effective.changeTarget` names the issue.
 *
 * The issue id is passed explicitly: review and test agents run from the
 * project root, where the workspace path names no issue.
 */
import type { LivenessVerdict } from '../agents/liveness.js';
import { assertSafeAgentId, getAgentState, type AgentState } from '../agents/agent-state-read.js';
import type { EffectiveSkillSet, EffectiveSkillsInput } from './effective-skills.js';

export interface AgentSkillsBody {
  agent: string;
  issueId: string;
  role: string;
  harness: string;
  running: boolean;
  effective: EffectiveSkillSet;
}

export type AgentSkillsResponse =
  | { status: 200; body: AgentSkillsBody }
  | { status: 400 | 404 | 500; body: { error: string } };

export interface AgentSkillsDeps {
  getAgentState: (agentId: string) => AgentState | null;
  isAlive: (session: string) => Promise<LivenessVerdict>;
  loadEffective: (input: EffectiveSkillsInput) => Promise<EffectiveSkillSet>;
}

const defaultDeps: AgentSkillsDeps = {
  getAgentState,
  isAlive: async (session) => (await import('../agents/liveness.js')).isAlive(session),
  loadEffective: async (input) => (await import('./effective-skills.js')).loadEffectiveSkills(input),
};

export async function readAgentSkills(agentId: string, depsOverride: Partial<AgentSkillsDeps> = {}): Promise<AgentSkillsResponse> {
  const deps = { ...defaultDeps, ...depsOverride };
  try {
    assertSafeAgentId(agentId);
  } catch {
    return { status: 400, body: { error: 'invalid agent id' } };
  }
  const state = deps.getAgentState(agentId);
  if (!state) return { status: 404, body: { error: 'Agent not found' } };
  // The state's id is the normalized one (`PAN-1` reads agent-pan-1): the tmux session and the launch key.
  const id = state.id || agentId;
  const running = (await deps.isAlive(id)).alive;
  const harness = state.harness ?? 'claude-code';
  let effective: EffectiveSkillSet;
  try {
    effective = await deps.loadEffective({
      cwd: state.workspace,
      issueId: state.issueId,
      harness,
      launchKey: id,
      running,
      target: 'agent',
      name: id,
    });
  } catch (error) {
    // A failed resolution answers a plain 500, never an unhandled route defect.
    return { status: 500, body: { error: `Could not read the skills: ${error instanceof Error ? error.message : String(error)}` } };
  }
  return { status: 200, body: { agent: id, issueId: state.issueId, role: state.role, harness, running, effective } };
}
