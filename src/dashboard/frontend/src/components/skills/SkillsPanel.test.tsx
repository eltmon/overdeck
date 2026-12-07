/** PAN-6239 WI-10/WI-11: the Skills panel renders the effective set and changes it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { NO_RECORD_BANNER, SkillsPanel } from './SkillsPanel';
import type { EffectiveSkill, EffectiveSkillSet, SkillsTarget } from './sessionSkills';
import styles from './SkillsPanel.module.css';

function skill(id: string, overrides: Partial<EffectiveSkill> = {}): EffectiveSkill {
  const pack = id.includes('/') ? id.split('/')[0]! : null;
  return {
    id,
    name: pack ? id.split('/')[1]! : id,
    description: `${id} description.`,
    kind: pack ? 'pack' : 'native',
    packId: pack,
    packName: pack,
    origin: pack ? 'pack' : 'overdeck',
    core: false,
    optIn: false,
    on: true,
    source: pack ? 'global-pack' : 'default',
    live: 'loaded',
    hiddenBy: null,
    userInvoked: false,
    invocation: pack ? `/${pack}:${id.split('/')[1]}` : `/${id}`,
    inheritedOn: null,
    notCached: false,
    ...overrides,
  };
}

function effectiveSet(overrides: Partial<EffectiveSkillSet> = {}): EffectiveSkillSet {
  return {
    harness: 'claude-code',
    running: true,
    appliesSkills: true,
    liveKnown: true,
    changeTarget: { kind: 'conversation', name: 'lead' },
    count: 4,
    skills: [
      skill('pan', { core: true, source: 'core' }),
      skill('code-review'),
      skill('pstack/unslop', { userInvoked: true }),
      skill('pstack/grill-me'),
    ],
    packs: [{ id: 'pstack', name: 'pstack', cached: true, on: true, source: 'global', skillCount: 2, onCount: 2, inheritedOn: null }],
    ...overrides,
  };
}

let effective: EffectiveSkillSet;
let answers: Array<{ status: number; body: unknown }>;
let writes: Array<{ url: string; method: string; body: unknown }>;

function stubFetch() {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' || init?.method === 'PUT') {
      writes.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
      const answer = answers.shift() ?? { status: 200, body: { outcome: 'hot', added: [], warnings: [] } };
      return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
    }
    if (url.endsWith('/skills')) {
      return { ok: true, status: 200, json: async () => ({ harness: effective.harness, running: effective.running, effective }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: `unexpected ${url}` }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPanel(target: SkillsTarget = { kind: 'conversation', name: 'lead', label: 'lead' }) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SkillsPanel target={target} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

beforeEach(() => {
  effective = effectiveSet();
  answers = [];
  writes = [];
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SkillsPanel read view', () => {
  it('renders the target line, both groups and one row per skill', async () => {
    renderPanel();
    expect(await screen.findByText('Changes apply to this conversation.')).toBeTruthy();
    expect(screen.getByText('Native skills')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'pstack' })).getByText('2 of 2 on')).toBeTruthy();
    expect(screen.getAllByTestId('skills-panel-row')).toHaveLength(4);
    expect(screen.getByText('Overdeck skill · Always on ·', { exact: false })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'pan' })).toHaveProperty('disabled', true);
  });

  it('fetches the agent route and names the issue for an agent target', async () => {
    effective = effectiveSet({ changeTarget: { kind: 'issue', issueId: 'PAN-6239' } });
    const fetchMock = stubFetch();
    renderPanel({ kind: 'agent', id: 'agent-pan-6239', label: 'work agent' });
    expect(await screen.findByText('Changes apply to issue PAN-6239: every agent on it, at its next launch.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-6239/skills');
  });

  it('keeps only the rows whose name, id or description match the search', async () => {
    renderPanel();
    await screen.findByText('Native skills');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search skills' }), { target: { value: 'UNSLOP' } });
    const rows = screen.getAllByTestId('skills-panel-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText('pstack/unslop')).toBeTruthy();
    expect(screen.queryByText('Native skills')).toBeNull();
  });

  it('copies a user-invoked skill command', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy /pstack:unslop' }));
    expect(writeText).toHaveBeenCalledWith('/pstack:unslop');
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('Copied /pstack:unslop'));
    expect(screen.getAllByText('The agent can use this skill')).toHaveLength(3);
  });

  it('shows the banner for a running session launched before records', async () => {
    effective = effectiveSet({ liveKnown: false });
    renderPanel();
    expect(await screen.findByText(NO_RECORD_BANNER)).toBeTruthy();
  });

  it('says no project owns the issue when an agent has no change target', async () => {
    effective = effectiveSet({ changeTarget: null });
    renderPanel({ kind: 'agent', id: 'agent-x-1', label: 'work agent' });
    expect(await screen.findByText("No registered project owns this agent's issue, so changes here do nothing.")).toBeTruthy();
    for (const toggle of screen.getAllByRole('switch')) expect(toggle).toHaveProperty('disabled', true);
  });

  it('says a harness without skill settings takes no changes', async () => {
    effective = effectiveSet({ harness: 'opencode', appliesSkills: false, liveKnown: false, changeTarget: null });
    renderPanel();
    expect(await screen.findByText('opencode does not take Overdeck skill settings, so changes here do nothing.')).toBeTruthy();
    expect(screen.queryByText(NO_RECORD_BANNER)).toBeNull();
  });

  it('mutes the name and description of an off row only', async () => {
    effective = effectiveSet({
      skills: [skill('pan', { core: true, source: 'core' }), skill('code-review', { on: false, live: 'off' })],
    });
    renderPanel();
    const rows = await screen.findAllByTestId('skills-panel-row');
    expect(rows[0]?.className).not.toContain(styles.rowOff);
    expect(rows[1]?.className).toContain(styles.rowOff);
  });
});

describe('SkillsPanel changes', () => {
  it('posts every on skill of a pack as off when the pack switch turns off', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('switch', { name: 'pstack pack' }));
    await waitFor(() => expect(writes).toEqual([
      { url: '/api/conversations/lead/skills', method: 'POST', body: { off: ['pstack/unslop', 'pstack/grill-me'] } },
    ]));
    expect(await screen.findByText('Turned off 2 skills in lead. They are unloaded now.')).toBeTruthy();
  });

  it('posts one skill on or off per click', async () => {
    effective = effectiveSet({ skills: [skill('code-review', { on: false, live: 'off' }), skill('pstack/unslop')] });
    renderPanel();
    answers = [{ status: 200, body: { outcome: 'needs-restart', added: ['code-review'], warnings: ['Native skills load at launch.'] } }];
    fireEvent.click(await screen.findByRole('switch', { name: 'code-review' }));
    await waitFor(() => expect(writes[0]?.body).toEqual({ skills: ['code-review'] }));
    expect(await screen.findByText('Native skills load at launch.')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'pstack/unslop' }));
    await waitFor(() => expect(writes[1]?.body).toEqual({ off: ['pstack/unslop'] }));
    expect(await screen.findByText('Turned off pstack/unslop in lead. It is unloaded now.')).toBeTruthy();
  });

  it('names the skill when one switch turns off and the conversation needs a restart', async () => {
    renderPanel();
    answers = [{ status: 200, body: { outcome: 'needs-restart', added: [], warnings: [] } }];
    fireEvent.click(await screen.findByRole('switch', { name: 'code-review' }));
    await waitFor(() => expect(writes[0]?.body).toEqual({ off: ['code-review'] }));
    expect(
      await screen.findByText('Saved code-review as off on lead. This conversation must restart to unload it; Restart and load resumes it with its history.'),
    ).toBeTruthy();
  });

  it('offers Restart and load after needs-restart and re-posts the same body with restart: true', async () => {
    effective = effectiveSet({ skills: [skill('code-review', { on: false, live: 'off' })] });
    renderPanel();
    answers = [
      { status: 200, body: { outcome: 'needs-restart', added: ['code-review'], warnings: [] } },
      { status: 200, body: { outcome: 'restarted', added: ['code-review'], warnings: [] } },
    ];
    fireEvent.click(await screen.findByRole('switch', { name: 'code-review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Restart and load' }));
    await waitFor(() => expect(writes[1]?.body).toEqual({ skills: ['code-review'], restart: true }));
    expect(await screen.findByText('Added code-review to lead and resumed it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restart and load' })).toBeNull();
  });

  it('offers Apply now only while a skill waits on a reload, and posts a refresh', async () => {
    renderPanel();
    await screen.findByText('Native skills');
    expect(screen.queryByRole('button', { name: 'Apply now' })).toBeNull();
    cleanup();
    effective = effectiveSet({ skills: [skill('pstack/unslop', { live: 'loads-on-reload' })] });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply now' }));
    await waitFor(() => expect(writes[0]?.body).toEqual({ refresh: true }));
    expect(await screen.findByText('Reloaded 1 skill in lead. They match its settings now.')).toBeTruthy();
  });

  it('writes the issue level for an agent, clearing it when the new value equals the inherited one', async () => {
    effective = effectiveSet({
      changeTarget: { kind: 'issue', issueId: 'PAN-1' },
      skills: [skill('code-review', { on: false, live: 'off', source: 'issue', inheritedOn: true }), skill('pstack/unslop', { inheritedOn: true })],
      packs: [{ id: 'pstack', name: 'pstack', cached: true, on: true, source: 'global', skillCount: 1, onCount: 1, inheritedOn: true }],
    });
    renderPanel({ kind: 'agent', id: 'agent-pan-1', label: 'work agent' });
    fireEvent.click(await screen.findByRole('switch', { name: 'code-review' }));
    await waitFor(() => expect(writes[0]).toEqual({
      url: '/api/skills/overrides', method: 'PUT', body: { level: 'issue', issueId: 'PAN-1', skill: 'code-review', enabled: null },
    }));
    expect(await screen.findByText('Saved code-review as on for every agent on PAN-1. The work agent loads it at its next launch.')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'pstack/unslop' }));
    await waitFor(() => expect(writes[1]?.body).toEqual({ level: 'issue', issueId: 'PAN-1', skill: 'pstack/unslop', enabled: false }));
    fireEvent.click(screen.getByRole('switch', { name: 'pstack pack' }));
    await waitFor(() => expect(writes[2]?.body).toEqual({ level: 'issue', issueId: 'PAN-1', pack: 'pstack', enabled: false }));
    expect(screen.queryByRole('button', { name: 'Apply now' })).toBeNull();
  });

  it('turns off an agent pack and every skill a per-skill value keeps on', async () => {
    effective = effectiveSet({
      changeTarget: { kind: 'issue', issueId: 'PAN-1' },
      skills: [
        skill('pstack/unslop', { source: 'issue', inheritedOn: false }),
        skill('pstack/reflect', { source: 'project', inheritedOn: true }),
        skill('pstack/grill-me', { source: 'global-pack', inheritedOn: true }),
      ],
      packs: [{ id: 'pstack', name: 'pstack', cached: true, on: false, source: 'default', skillCount: 3, onCount: 3, inheritedOn: false }],
    });
    renderPanel({ kind: 'agent', id: 'agent-pan-1', label: 'work agent' });
    fireEvent.click(await screen.findByRole('switch', { name: 'pstack pack' }));
    await waitFor(() => expect(writes.map((w) => w.body)).toEqual([
      { level: 'issue', issueId: 'PAN-1', pack: 'pstack', enabled: null },
      { level: 'issue', issueId: 'PAN-1', skill: 'pstack/unslop', enabled: null },
      { level: 'issue', issueId: 'PAN-1', skill: 'pstack/reflect', enabled: false },
    ]));
    expect(await screen.findByText('Saved for every agent on PAN-1. The work agent loads it at its next launch.')).toBeTruthy();
  });

  it('says why an on skill of an uncached pack cannot load', async () => {
    effective = effectiveSet({ skills: [skill('pstack/unslop', { notCached: true })] });
    renderPanel();
    expect(await screen.findByText('Pack not cached, so nothing can load it: run pan skills pack sync pstack')).toBeTruthy();
  });

  it('shows an error answer in the outcome line and stays open', async () => {
    const onClose = renderPanel();
    answers = [{ status: 409, body: { error: 'Another skill change is being applied to this conversation' } }];
    fireEvent.click(await screen.findByRole('switch', { name: 'code-review' }));
    expect(await screen.findByText('Another skill change is being applied to this conversation')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('disables every switch when the harness takes no skill settings', async () => {
    effective = effectiveSet({ harness: 'opencode', appliesSkills: false, liveKnown: false, changeTarget: null });
    renderPanel();
    await screen.findByText('opencode does not take Overdeck skill settings, so changes here do nothing.');
    for (const toggle of screen.getAllByRole('switch')) expect(toggle).toHaveProperty('disabled', true);
  });

  it('keeps a row in place and mutes it after its switch turns off', async () => {
    renderPanel();
    const rowIds = (): Array<string | null> =>
      screen.getAllByTestId('skills-panel-row').map((row) => row.querySelector(`.${styles.rowName}`)?.textContent ?? null);
    await screen.findByText('Native skills');
    expect(rowIds()).toEqual(['pan', 'code-review', 'pstack/unslop', 'pstack/grill-me']);

    effective = effectiveSet({
      skills: [
        skill('pan', { core: true, source: 'core' }),
        skill('code-review', { on: false, live: 'off' }),
        skill('pstack/unslop', { userInvoked: true }),
        skill('pstack/grill-me'),
      ],
    });
    fireEvent.click(screen.getByRole('switch', { name: 'code-review' }));
    await waitFor(() => expect(writes[0]?.body).toEqual({ off: ['code-review'] }));
    await waitFor(() => {
      expect(rowIds()).toEqual(['pan', 'code-review', 'pstack/unslop', 'pstack/grill-me']);
      expect(screen.getAllByTestId('skills-panel-row')[1]?.className).toContain(styles.rowOff);
    });

    effective = effectiveSet();
    fireEvent.click(screen.getByRole('switch', { name: 'code-review' }));
    await waitFor(() => expect(writes[1]?.body).toEqual({ skills: ['code-review'] }));
    await waitFor(() => {
      expect(rowIds()).toEqual(['pan', 'code-review', 'pstack/unslop', 'pstack/grill-me']);
      expect(screen.getAllByTestId('skills-panel-row')[1]?.className).not.toContain(styles.rowOff);
    });
  });
});
