/** PAN-6239 WI-10/WI-11: the Skills panel renders the effective set and changes it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { NO_RECORD_BANNER, SkillsPanel } from './SkillsPanel';
import type { EffectiveSkill, EffectiveSkillSet, SkillsTarget } from './sessionSkills';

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

function stubFetch() {
  const fetchMock = vi.fn(async (url: string) => {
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

  it('says a harness without skill settings takes no changes', async () => {
    effective = effectiveSet({ harness: 'opencode', appliesSkills: false, liveKnown: false, changeTarget: null });
    renderPanel();
    expect(await screen.findByText('opencode does not take Overdeck skill settings, so changes here do nothing.')).toBeTruthy();
    expect(screen.queryByText(NO_RECORD_BANNER)).toBeNull();
  });
});
