/** PAN-6152 WI-12: running conversations a Skills page change could load into. Every effect is injected. */
import { describe, expect, it, vi } from 'vitest';
import type { LivenessVerdict } from '../../agents/liveness.js';
import type { LegacyConversation } from '../conversations.js';
import { listRunningSkillConversations } from '../running-skill-conversations.js';

function row(overrides: Partial<LegacyConversation> & { name: string }): LegacyConversation {
  return {
    id: 1,
    tmuxSession: overrides.name,
    status: 'active',
    cwd: '/repo',
    issueId: null,
    projectKey: null,
    harness: 'claude-code',
    title: null,
    clearedToConvId: null,
    ...overrides,
  } as unknown as LegacyConversation;
}

const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };
const STOPPED: LivenessVerdict = { alive: false, reason: 'no-session' };

const ROWS = [
  row({ name: 'a-p1', title: 'Project one work', projectKey: 'p1' }),
  row({ name: 'b-p2', cwd: '/repos/p2' }),
  row({ name: 'c-codex', harness: 'codex', projectKey: 'p3', issueId: 'pan-7' }),
  row({ name: 'd-stopped', projectKey: 'p1' }),
  row({ name: 'e-ended', status: 'ended', projectKey: 'p1' }),
  row({ name: 'f-pi', harness: 'pi', projectKey: 'p1' }),
  row({ name: 'g-cleared', projectKey: 'p1', clearedToConvId: 9 }),
];

function deps() {
  return {
    listConversations: () => ROWS,
    isAlive: vi.fn(async (session: string) => (session === 'd-stopped' ? STOPPED : ALIVE)),
    resolveScope: vi.fn(async (ctx: { cwd: string }) => (ctx.cwd === '/repos/p2' ? { projectKey: 'p2' } : { projectKey: 'p1' })),
  };
}

describe('listRunningSkillConversations', () => {
  it('lists every live conversation whose harness takes pack changes, sorted, Codex as restart', async () => {
    const injected = deps();
    expect(await listRunningSkillConversations({}, injected)).toEqual([
      { name: 'a-p1', title: 'Project one work', harness: 'claude-code', apply: 'hot' },
      { name: 'b-p2', title: null, harness: 'claude-code', apply: 'hot' },
      { name: 'c-codex', title: null, harness: 'codex', apply: 'restart' },
    ]);
    expect(injected.resolveScope).not.toHaveBeenCalled();
    expect(injected.isAlive).not.toHaveBeenCalledWith('e-ended');
    expect(injected.isAlive).not.toHaveBeenCalledWith('f-pi');
  });

  it('narrows to a project, resolving rows that carry no project key from their cwd', async () => {
    const injected = deps();
    expect((await listRunningSkillConversations({ projectKey: 'p1' }, injected)).map((entry) => entry.name)).toEqual(['a-p1']);
    expect((await listRunningSkillConversations({ projectKey: 'p2' }, injected)).map((entry) => entry.name)).toEqual(['b-p2']);
    expect(injected.resolveScope).toHaveBeenCalledWith({ cwd: '/repos/p2', issueId: undefined });
  });

  it('narrows to an issue, case-insensitive', async () => {
    expect((await listRunningSkillConversations({ issueId: 'PAN-7' }, deps())).map((entry) => entry.name)).toEqual(['c-codex']);
  });
});
