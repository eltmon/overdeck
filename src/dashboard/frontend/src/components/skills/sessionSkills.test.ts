/**
 * PAN-6239 WI-9: the Skills panel client module. Paths, the fetch error,
 * the query key, the panel store, and every label helper.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentSavedSentence,
  agentSkillSavedSentence,
  fetchSessionSkills,
  liveLabel,
  originLabel,
  outcomeSentence,
  SessionSkillsError,
  sessionSkillsPath,
  sessionSkillsQueryKey,
  skillOutcomeSentence,
  sourceLabel,
  useSkillsPanelStore,
  whoRunsLabel,
} from './sessionSkills';

afterEach(() => {
  vi.unstubAllGlobals();
  useSkillsPanelStore.getState().close();
});

describe('session skills requests', () => {
  it('builds the conversation and agent paths, encoded', () => {
    expect(sessionSkillsPath({ kind: 'conversation', name: 'conv a', label: 'A' })).toBe('/api/conversations/conv%20a/skills');
    expect(sessionSkillsPath({ kind: 'agent', id: 'agent-pan-1', label: 'work' })).toBe('/api/agents/agent-pan-1/skills');
  });

  it('keys the query by target kind and name', () => {
    expect(sessionSkillsQueryKey({ kind: 'agent', id: 'agent-pan-1', label: 'work' })).toEqual(['session-skills', 'agent', 'agent-pan-1']);
  });

  it('throws an error that carries the status on a non-2xx answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Agent not found' }), { status: 404 })));
    const error = await fetchSessionSkills({ kind: 'agent', id: 'x', label: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionSkillsError);
    expect((error as SessionSkillsError).status).toBe(404);
    expect((error as SessionSkillsError).message).toBe('Agent not found');
  });

  // A stub or an older server can answer 200 with something else (Playwright fixtures answer []).
  it('rejects a 2xx body that is not a skill set', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    const error = await fetchSessionSkills({ kind: 'conversation', name: 'lead', label: 'lead' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionSkillsError);
    expect((error as SessionSkillsError).message).toBe('The server did not answer with a skill set');
  });

  it('opens and closes the panel through the store', () => {
    const target = { kind: 'conversation' as const, name: 'lead', label: 'lead' };
    useSkillsPanelStore.getState().open(target);
    expect(useSkillsPanelStore.getState().target).toEqual(target);
    useSkillsPanelStore.getState().close();
    expect(useSkillsPanelStore.getState().target).toBeNull();
  });
});

describe('outcomeSentence', () => {
  it('words every add outcome as the Add skills dialog did', () => {
    expect(outcomeSentence('hot', 1, 'Alpha')).toBe('Added 1 skill to Alpha. They are available now.');
    expect(outcomeSentence('sent', 2, 'Alpha')).toBe('Added 2 skills to Alpha and sent /reload-plugins; the reload was not confirmed. Check the conversation.');
    expect(outcomeSentence('queued', 2, 'Alpha')).toBe('Added 2 skills to Alpha. The reload runs when its current turn ends.');
    expect(outcomeSentence('needs-restart', 2, 'Alpha')).toBe('Saved 2 skills on Alpha. This conversation must restart to load them; Restart and load resumes it with its history.');
    expect(outcomeSentence('restarted', 2, 'Alpha')).toBe('Added 2 skills to Alpha and resumed it.');
    expect(outcomeSentence('next-launch', 2, 'Alpha')).toBe('Saved 2 skills on Alpha. They load when it resumes.');
    expect(outcomeSentence('unchanged', 0, 'Alpha')).toBe('Alpha already has these skills.');
  });

  it('words removals and Apply now as the approved mockup does', () => {
    expect(outcomeSentence('hot', 1, 'lead', 'off')).toBe('Turned off 1 skill in lead. They are unloaded now.');
    expect(outcomeSentence('needs-restart', 1, 'lead', 'off')).toBe('Saved 1 skill as off on lead. This conversation must restart to unload them; Restart and load resumes it with its history.');
    expect(outcomeSentence('next-launch', 1, 'lead', 'off')).toBe('Saved 1 skill as off on lead. They stay off when it resumes.');
    expect(outcomeSentence('hot', 2, 'lead', 'refresh')).toBe('Reloaded 2 skills in lead. They match its settings now.');
    expect(outcomeSentence('unchanged', 0, 'lead', 'refresh')).toBe('lead already matches its settings.');
    expect(agentSavedSentence('PAN-6239', 'work agent')).toBe('Saved for every agent on PAN-6239. The work agent loads it at its next launch.');
  });

  it('names the skill for one switch, on or off', () => {
    expect(skillOutcomeSentence('hot', 'acestep', 'lead', 'add')).toBe('Added acestep to lead. It is available now.');
    expect(skillOutcomeSentence('sent', 'acestep', 'lead', 'add')).toBe(
      'Added acestep to lead and sent /reload-plugins; the reload was not confirmed. Check the conversation.',
    );
    expect(skillOutcomeSentence('queued', 'acestep', 'lead', 'add')).toBe('Added acestep to lead. The reload runs when its current turn ends.');
    expect(skillOutcomeSentence('needs-restart', 'acestep', 'lead', 'add')).toBe(
      'Saved acestep on lead. This conversation must restart to load it; Restart and load resumes it with its history.',
    );
    expect(skillOutcomeSentence('restarted', 'acestep', 'lead', 'add')).toBe('Added acestep to lead and resumed it.');
    expect(skillOutcomeSentence('next-launch', 'acestep', 'lead', 'add')).toBe('Saved acestep on lead. It loads when the conversation resumes.');
    expect(skillOutcomeSentence('unchanged', 'acestep', 'lead', 'add')).toBe('lead already has acestep.');

    expect(skillOutcomeSentence('hot', 'acestep', 'lead', 'off')).toBe('Turned off acestep in lead. It is unloaded now.');
    expect(skillOutcomeSentence('sent', 'acestep', 'lead', 'off')).toBe(
      'Turned off acestep in lead and sent /reload-plugins; the reload was not confirmed. Check the conversation.',
    );
    expect(skillOutcomeSentence('queued', 'acestep', 'lead', 'off')).toBe('Turned off acestep in lead. The reload runs when its current turn ends.');
    expect(skillOutcomeSentence('needs-restart', 'acestep', 'lead', 'off')).toBe(
      'Saved acestep as off on lead. This conversation must restart to unload it; Restart and load resumes it with its history.',
    );
    expect(skillOutcomeSentence('restarted', 'acestep', 'lead', 'off')).toBe('Turned off acestep in lead and resumed it.');
    expect(skillOutcomeSentence('next-launch', 'acestep', 'lead', 'off')).toBe('Saved acestep as off on lead. It stays off when the conversation resumes.');
    expect(skillOutcomeSentence('unchanged', 'acestep', 'lead', 'off')).toBe('lead already has acestep off.');

    expect(agentSkillSavedSentence('acestep', true, 'PAN-6239', 'work agent')).toBe(
      'Saved acestep as on for every agent on PAN-6239. The work agent loads it at its next launch.',
    );
    expect(agentSkillSavedSentence('acestep', false, 'PAN-6239', 'work agent')).toBe(
      'Saved acestep as off for every agent on PAN-6239. The work agent starts without it at its next launch.',
    );
  });
});

describe('label helpers', () => {
  it('names the origin', () => {
    expect(originLabel({ origin: 'overdeck', packName: null })).toBe('Overdeck skill');
    expect(originLabel({ origin: 'personal', packName: null })).toBe('Your skill');
    expect(originLabel({ origin: 'project', packName: null })).toBe('Project skill');
    expect(originLabel({ origin: 'pack', packName: 'pstack' })).toBe('Pack pstack');
  });

  it('says why a skill is on', () => {
    expect(sourceLabel({ source: 'core', kind: 'native' })).toBe('Always on');
    expect(sourceLabel({ source: 'conversation', kind: 'pack' })).toBe('This conversation');
    expect(sourceLabel({ source: 'issue', kind: 'native' })).toBe('Issue setting');
    expect(sourceLabel({ source: 'project', kind: 'native' })).toBe('Project setting');
    expect(sourceLabel({ source: 'global', kind: 'native' })).toBe('Machine setting');
    expect(sourceLabel({ source: 'issue-pack', kind: 'pack' })).toBe('Pack on for this issue');
    expect(sourceLabel({ source: 'project-pack', kind: 'pack' })).toBe('Pack on for this project');
    expect(sourceLabel({ source: 'global-pack', kind: 'pack' })).toBe('Pack on for this machine');
    expect(sourceLabel({ source: 'default', kind: 'native' })).toBe('On by default');
    expect(sourceLabel({ source: 'default', kind: 'pack' })).toBe('Off by default');
  });

  it('words every live state', () => {
    const label = (live: Parameters<typeof liveLabel>[0]['live'], hiddenBy: 'deft' | 'semgrep' | null = null) => liveLabel({ live, hiddenBy });
    expect(label('loaded')).toBe('Loaded');
    expect(label('loads-on-reload')).toBe('On · loads after a reload');
    expect(label('reload-sent')).toBe('Reload sent, not confirmed');
    expect(label('loads-on-restart')).toBe('On · loads after a restart');
    expect(label('unloads-on-reload')).toBe('Off · still loaded until a reload');
    expect(label('unloads-on-restart')).toBe('Off · still loaded until a restart');
    expect(label('hidden-at-launch', 'deft')).toBe('Hidden at launch by Deft');
    expect(label('hidden-at-launch', 'semgrep')).toBe('Hidden at launch by Semgrep');
    expect(label('next-launch')).toBe('On · loads at next launch');
    expect(label('off')).toBe('Off');
    expect(label('unknown')).toBe('Live state unknown');
  });

  it('says who can run a skill', () => {
    expect(whoRunsLabel({ userInvoked: true, invocation: '/pstack:unslop' })).toBe('You run this: type /pstack:unslop in the conversation');
    expect(whoRunsLabel({ userInvoked: true, invocation: null })).toBe('You run this; this harness has no typed skill command');
    expect(whoRunsLabel({ userInvoked: false, invocation: '/grilling' })).toBe('The agent can use this skill');
  });
});
