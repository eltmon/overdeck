/** PAN-6239 WI-8: an issue agent's effective skill set. Every effect is injected. */
import { describe, expect, it, vi } from 'vitest';
import type { AgentState } from '../../agents/agent-state-read.js';
import { readAgentSkills } from '../agent-skills.js';
import type { EffectiveSkillSet, EffectiveSkillsInput } from '../effective-skills.js';

function effectiveFor(input: EffectiveSkillsInput): EffectiveSkillSet {
  return {
    harness: input.harness, running: input.running, appliesSkills: true, liveKnown: false,
    changeTarget: input.issueId ? { kind: 'issue', issueId: input.issueId } : null, count: 0, skills: [], packs: [],
  };
}

function state(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/repo/workspaces/feature-pan-1', harness: 'claude-code', role: 'work',
    ...overrides,
  } as AgentState;
}

function deps(found: AgentState | null) {
  return {
    getAgentState: vi.fn(() => found),
    isAlive: vi.fn(async () => ({ alive: true, paneAlive: true }) as const),
    loadEffective: vi.fn(async (input: EffectiveSkillsInput) => effectiveFor(input)),
  };
}

describe('readAgentSkills', () => {
  it('answers 404 for an unknown agent', async () => {
    const injected = deps(null);
    expect(await readAgentSkills('agent-nope', injected)).toEqual({ status: 404, body: { error: 'Agent not found' } });
    expect(injected.loadEffective).not.toHaveBeenCalled();
  });

  it('answers 400 for an unsafe id without reading state', async () => {
    const injected = deps(state());
    expect(await readAgentSkills('..', injected)).toEqual({ status: 400, body: { error: 'invalid agent id' } });
    expect(await readAgentSkills('a/b', injected)).toEqual({ status: 400, body: { error: 'invalid agent id' } });
    expect(injected.getAgentState).not.toHaveBeenCalled();
  });

  it('builds a work agent set whose change target is its issue', async () => {
    const injected = deps(state());
    const result = await readAgentSkills('agent-pan-1', injected);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      agent: 'agent-pan-1', issueId: 'PAN-1', role: 'work', harness: 'claude-code', running: true,
      effective: { changeTarget: { kind: 'issue', issueId: 'PAN-1' } },
    });
    expect(injected.loadEffective).toHaveBeenCalledWith({
      cwd: '/repo/workspaces/feature-pan-1', issueId: 'PAN-1', harness: 'claude-code', launchKey: 'agent-pan-1',
      running: true, target: 'agent', name: 'agent-pan-1',
    });
  });

  it('passes the issue of a review agent that runs from the project root', async () => {
    const injected = deps(state({ id: 'agent-pan-1-review', workspace: '/repo', role: 'review', harness: undefined }));
    await readAgentSkills('agent-pan-1-review', injected);
    expect(injected.loadEffective).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/repo', issueId: 'PAN-1', harness: 'claude-code' }));
  });

  it('answers 500 with the message when the effective set cannot be built', async () => {
    const injected = { ...deps(state()), loadEffective: vi.fn(async () => { throw new Error('boom'); }) };
    expect(await readAgentSkills('agent-pan-1', injected)).toEqual({ status: 500, body: { error: 'Could not read the skills: boom' } });
  });

  it('uses the normalized state id as the session and launch key', async () => {
    const injected = deps(state());
    await readAgentSkills('PAN-1', injected);
    expect(injected.isAlive).toHaveBeenCalledWith('agent-pan-1');
    expect(injected.loadEffective).toHaveBeenCalledWith(expect.objectContaining({ launchKey: 'agent-pan-1' }));
  });
});
