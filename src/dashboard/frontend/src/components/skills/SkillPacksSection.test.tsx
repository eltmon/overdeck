/**
 * PAN-4334 WI-16: the skill packs block of the skill overrides panel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { SkillPacksSection, type PackSkillState, type PackState, type SkillPacksSectionProps } from './SkillPacksSection';
import type { AvailableGroup, AvailablePack } from './availablePacks';
import { skillOverridesKey } from './skillOverridesCache';

function packSkill(overrides: Partial<PackSkillState> & { name: string }): PackSkillState {
  return {
    id: `mattpocock/${overrides.name}`,
    description: '',
    optIn: false,
    bundledOverlap: false,
    global: null,
    project: null,
    issue: null,
    enabled: false,
    source: 'default',
    inherited: { enabled: false, source: 'default' },
    ...overrides,
  };
}

function pack(overrides: Partial<PackState> = {}): PackState {
  return {
    id: 'mattpocock',
    url: 'https://github.com/mattpocock/skills',
    ref: 'v1.2.3',
    commit: 'c55ee46073ed'.padEnd(40, '0'),
    adapter: 'claude-plugin',
    license: 'MIT',
    cached: true,
    notApplied: [],
    disclosure: null,
    duplicatePluginInstall: false,
    global: null,
    project: null,
    issue: null,
    enabled: false,
    source: 'default',
    inherited: { enabled: false, source: 'default' },
    skills: [
      packSkill({ name: 'grilling', bundledOverlap: true, description: 'Grill the plan' }),
      packSkill({ name: 'setup-matt-pocock-skills', optIn: true }),
    ],
    ...overrides,
  };
}

// PAN-5540: the known packs, as GET /api/skills/packs/available reports them on a fresh machine.
const KNOWN_IDS = ['atlassian', 'deft', 'gstack', 'hyperframes', 'mattpocock', 'openmontage', 'pstack', 'remotion', 'sageox', 'video-use'];
const NEEDS_REF = new Set(['deft', 'gstack', 'mattpocock']);
const VIDEO = ['remotion', 'hyperframes', 'openmontage', 'video-use'];

function availablePack(id: string, overrides: Partial<AvailablePack> = {}): AvailablePack {
  const needsRef = NEEDS_REF.has(id);
  const reason = needsRef ? 'needs-ref' : id === 'sageox' ? 'runs-build' : null;
  return {
    id,
    url: `https://github.com/eltmon/${id}`,
    ref: needsRef ? null : 'e'.repeat(40),
    adapter: 'plain',
    disclosure: id === 'video-use' ? 'video-use sends audio to ElevenLabs Scribe for transcription.' : null,
    added: false,
    dashboardAddable: reason === null,
    reason,
    addCommand: needsRef ? `pan skills pack add ${id} --ref <ref>` : `pan skills pack add ${id}`,
    groups: VIDEO.includes(id) ? ['video'] : [],
    ...overrides,
  };
}

const VIDEO_GROUP: AvailableGroup = {
  name: 'video', packs: VIDEO, source: 'built-in', missing: VIDEO, unknown: [], dashboardAddable: true,
  addCommand: 'pan skills pack add --group video',
};

let putBodies: unknown[];
let availableBody: unknown;

beforeEach(() => {
  putBodies = [];
  availableBody = { packs: [], groups: [] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      putBodies.push(JSON.parse(String(init.body)));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === '/api/skills/packs/available') return { ok: true, status: 200, json: async () => availableBody };
    if (url === '/api/skills/packs/preview') return { ok: false, status: 502, json: async () => ({ error: 'offline', code: 'git' }) };
    return { ok: true, status: 200, json: async () => ({ packs: [] }) };
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection(props: SkillPacksSectionProps) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (next: SkillPacksSectionProps) => (
    <QueryClientProvider client={client}>
      <SkillPacksSection {...next} />
    </QueryClientProvider>
  );
  const result = render(ui(props));
  return { ...result, rerenderSection: (next: SkillPacksSectionProps) => result.rerender(ui(next)) };
}

function packRow(id: string): HTMLElement {
  const element = document.querySelector(`[data-pack="${id}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`pack ${id} not rendered`);
  return element;
}

describe('SkillPacksSection', () => {
  it('shows the pack summary and expands to its skills', () => {
    renderSection({ level: 'global', packs: [pack()] });
    const row = packRow('mattpocock');
    expect(within(row).getByText('MIT · 2 skills')).toBeTruthy();
    expect(within(row).getByText('0 of 2 on')).toBeTruthy();
    expect(document.querySelector('[data-pack-skill]')).toBeNull();

    fireEvent.click(within(row).getByRole('button', { name: 'mattpocock' }));
    expect(within(row).getByText('https://github.com/mattpocock/skills @ v1.2.3 (c55ee46)')).toBeTruthy();
    expect(within(row).getByText('1 opt-in · Not applied: none')).toBeTruthy();
    expect(document.querySelector('[data-pack-skill="mattpocock/grilling"]')).toBeTruthy();
    expect(screen.getByText('Overdeck also bundles grilling')).toBeTruthy();
  });

  it('shows the key field only on the row of a pack that needs a key (PAN-7837)', () => {
    const apiKey = { label: 'Stitch API key', getKeyUrl: 'https://stitch.withgoogle.com', saved: false };
    renderSection({ level: 'global', packs: [pack(), pack({ id: 'stitch', apiKey })] });
    expect(within(packRow('stitch')).getByTestId('pack-api-key').textContent).toContain('Key needed');
    expect(within(packRow('mattpocock')).queryByTestId('pack-api-key')).toBeNull();
  });

  it('shows the sageox disclosure and none for a pack without one', () => {
    const disclosure = 'SageOx records agent sessions on this machine. With uploads off nothing is sent.';
    renderSection({ level: 'global', packs: [pack(), pack({ id: 'sageox', disclosure, skills: [] })] });
    expect(within(packRow('sageox')).getByTestId('pack-disclosure').textContent).toBe(disclosure);
    expect(within(packRow('mattpocock')).queryByTestId('pack-disclosure')).toBeNull();
  });

  it('notes the opt-in skill', () => {
    renderSection({ level: 'global', packs: [pack()] });
    fireEvent.click(within(packRow('mattpocock')).getByRole('button', { name: 'mattpocock' }));
    const optIn = document.querySelector('[data-pack-skill="mattpocock/setup-matt-pocock-skills"]') as HTMLElement;
    expect(within(optIn).getByText('Edits repo files; not turned on by the pack.')).toBeTruthy();
  });

  it('says why an off opt-in skill in an on pack is off (PAN-6152 FR-13)', () => {
    const skills = [
      packSkill({ id: 'pstack/reflect', name: 'reflect', optIn: true, enabled: false }),
      packSkill({ id: 'pstack/unslop', name: 'unslop', enabled: true, source: 'global-pack' }),
    ];
    renderSection({ level: 'global', packs: [pack({ id: 'pstack', enabled: true, global: true, skills })] });
    fireEvent.click(within(packRow('pstack')).getByRole('button', { name: 'pstack' }));
    const reflect = document.querySelector('[data-pack-skill="pstack/reflect"]') as HTMLElement;
    const unslop = document.querySelector('[data-pack-skill="pstack/unslop"]') as HTMLElement;
    expect(within(reflect).getByTestId('opt-in-reason').textContent)
      .toBe("Opt-in: the pack switch does not turn this on. Use this skill's own switch.");
    expect(within(unslop).queryByTestId('opt-in-reason')).toBeNull();
  });

  it('shows no opt-in reason when the opt-in skill is on or the pack is off', () => {
    const on = [packSkill({ id: 'pstack/reflect', name: 'reflect', optIn: true, enabled: true, global: true, source: 'global' })];
    const { unmount } = renderSection({ level: 'global', packs: [pack({ id: 'pstack', enabled: true, global: true, skills: on })] });
    fireEvent.click(within(packRow('pstack')).getByRole('button', { name: 'pstack' }));
    expect(screen.queryByTestId('opt-in-reason')).toBeNull();
    unmount();

    const off = [packSkill({ id: 'pstack/reflect', name: 'reflect', optIn: true, enabled: false })];
    renderSection({ level: 'global', packs: [pack({ id: 'pstack', skills: off })] });
    fireEvent.click(within(packRow('pstack')).getByRole('button', { name: 'pstack' }));
    expect(screen.queryByTestId('opt-in-reason')).toBeNull();
  });

  it('shows one switch and a source per pack below global, and no Inherit buttons (PAN-6358)', () => {
    renderSection({ level: 'project', projectKey: 'tst', packs: [pack({ enabled: true, source: 'global', inherited: { enabled: true, source: 'global' } })] });
    const row = within(packRow('mattpocock'));
    expect(row.getByRole('switch', { name: 'mattpocock pack for this project' }).getAttribute('aria-checked')).toBe('true');
    expect(packRow('mattpocock').querySelector('[data-skill-source]')?.textContent).toBe('on · global');
    expect(row.getByRole('button', { name: 'Pin mattpocock pack on for this project' })).toBeTruthy();
    expect(row.queryByRole('button', { name: /^Inherit/ })).toBeNull();
    expect(row.queryByRole('group')).toBeNull();
  });

  it('turns an inherited-off pack on for the issue with the switch', async () => {
    renderSection({ level: 'issue', issueId: 'PAN-1', packs: [pack()] });
    const control = within(packRow('mattpocock')).getByRole('switch', { name: 'mattpocock pack for this issue' });
    expect(control.getAttribute('aria-checked')).toBe('false');
    expect(packRow('mattpocock').querySelector('[data-skill-source]')?.textContent).toBe('off · default');
    fireEvent.click(control);
    await waitFor(() => expect(putBodies).toEqual([{ level: 'issue', pack: 'mattpocock', enabled: true, issueId: 'PAN-1' }]));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/skills/running-conversations?issue=PAN-1'));
  });

  it('resets a pack set at this issue to the project setting', async () => {
    renderSection({ level: 'issue', issueId: 'PAN-1', packs: [pack({ issue: false, inherited: { enabled: true, source: 'project' } })] });
    expect(packRow('mattpocock').querySelector('[data-skill-source]')?.textContent).toBe('off · this issue');
    fireEvent.click(within(packRow('mattpocock')).getByRole('button', { name: 'Reset mattpocock pack to the project setting' }));
    await waitFor(() => expect(putBodies).toEqual([{ level: 'issue', pack: 'mattpocock', enabled: null, issueId: 'PAN-1' }]));
    // The reset is followed by a live-load read; wait for it so it never lands after the test's fetch mock is gone.
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/skills/running-conversations?issue=PAN-1'));
  });

  it('names the pack level a pack skill inherits from and turns it off with the switch', async () => {
    const skills = [packSkill({ name: 'tdd', enabled: true, source: 'project-pack', inherited: { enabled: true, source: 'project-pack' } })];
    renderSection({ level: 'issue', issueId: 'PAN-1', packs: [pack({ skills })] });
    fireEvent.click(within(packRow('mattpocock')).getByRole('button', { name: 'mattpocock' }));
    const skillRow = document.querySelector('[data-pack-skill="mattpocock/tdd"]') as HTMLElement;
    expect(skillRow.querySelector('[data-skill-source]')?.textContent).toBe('on · pack at project');
    expect(within(skillRow).getByRole('button', { name: 'Pin mattpocock/tdd on for this issue' }).getAttribute('title')).toContain('pack setting');
    fireEvent.click(within(skillRow).getByRole('switch', { name: 'mattpocock/tdd for this issue' }));
    await waitFor(() => expect(putBodies).toEqual([{ level: 'issue', skill: 'mattpocock/tdd', enabled: false, issueId: 'PAN-1' }]));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/skills/running-conversations?issue=PAN-1'));
  });

  it('turns the pack on at global with the switch', async () => {
    renderSection({ level: 'global', packs: [pack()] });
    fireEvent.click(within(packRow('mattpocock')).getByRole('switch', { name: 'mattpocock pack global' }));
    await waitFor(() => expect(putBodies).toEqual([{ level: 'global', pack: 'mattpocock', enabled: true }]));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/skills/running-conversations'));
  });

  it('shows the not-cached and duplicate-install notices', () => {
    renderSection({ level: 'project', projectKey: 'tst', packs: [pack({ cached: false, skills: [], duplicatePluginInstall: true })] });
    const row = packRow('mattpocock');
    expect(within(row).getByText('pan skills pack sync mattpocock')).toBeTruthy();
    expect(within(row).getByText('also installed as a Claude plugin — skills will appear twice')).toBeTruthy();
  });

  it('opens a pack whose skills match the panel search and hides packs without a match', () => {
    renderSection({ level: 'global', packs: [pack(), pack({ id: 'sageox', skills: [] })], search: 'grill' });
    expect(document.querySelector('[data-pack="sageox"]')).toBeNull();
    expect(document.querySelector('[data-pack-skill="mattpocock/grilling"]')).toBeTruthy();
    expect(document.querySelector('[data-pack-skill="mattpocock/setup-matt-pocock-skills"]')).toBeNull();
    expect(within(packRow('mattpocock')).getByText('1 match')).toBeTruthy();
  });

  describe('pack metadata search (PAN-6152)', () => {
    const pstack = () => pack({
      id: 'pstack', displayName: 'pstack', author: 'poteto', aliases: ['poteto', 'pstack'],
      summary: "poteto's pstack workflow skills.", license: 'MIT',
      skills: [
        packSkill({ id: 'pstack/poteto-mode', name: 'poteto-mode', description: 'Work like poteto' }),
        packSkill({ id: 'pstack/reflect', name: 'reflect', optIn: true }),
        packSkill({ id: 'pstack/unslop', name: 'unslop', description: 'Remove filler' }),
      ],
    });

    it('lists every skill of a pack whose author matches, expanded', () => {
      renderSection({ level: 'global', packs: [pstack(), pack()], search: 'poteto' });
      const rows = [...document.querySelectorAll('[data-pack-skill]')].map(row => row.getAttribute('data-pack-skill'));
      expect(rows).toEqual(['pstack/poteto-mode', 'pstack/reflect', 'pstack/unslop']);
      expect(document.querySelector('[data-pack="mattpocock"]')).toBeNull();
    });

    it('keeps a skill-only match to the matching skills', () => {
      renderSection({ level: 'global', packs: [pstack()], search: 'unslop' });
      const rows = [...document.querySelectorAll('[data-pack-skill]')].map(row => row.getAttribute('data-pack-skill'));
      expect(rows).toEqual(['pstack/unslop']);
    });

    it('shows the author in the hint and the summary line', () => {
      renderSection({ level: 'global', packs: [pstack()] });
      const row = packRow('pstack');
      expect(within(row).getByText('by poteto · MIT · 3 skills')).toBeTruthy();
      expect(within(row).getByTestId('pack-summary').textContent).toBe("poteto's pstack workflow skills.");
    });

    it('names the display name when it differs from the id', () => {
      renderSection({ level: 'global', packs: [pack({ displayName: "Matt Pocock's skills", author: 'Matt Pocock' })] });
      expect(within(packRow('mattpocock')).getByText("Matt Pocock's skills · by Matt Pocock · MIT · 2 skills")).toBeTruthy();
    });
  });

});

describe('Available packs (PAN-5540)', () => {
  const available = (selector: string) => document.querySelector(selector);

  it('lists the missing video group and the not-added known packs at the global level', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [VIDEO_GROUP] };
    renderSection({ level: 'global', packs: [] });

    expect(screen.getByText('No skill packs added yet.')).toBeTruthy();
    await waitFor(() => expect(available('[data-available-group="video"]')).toBeTruthy());
    const video = available('[data-available-group="video"]') as HTMLElement;
    expect(video.textContent).toContain('4 packs not added');
    expect(video.textContent).toContain('remotion, hyperframes, openmontage, video-use');
    expect(within(video).getByRole('button', { name: 'Add the video group' })).toBeTruthy();
    expect(video.textContent).not.toContain('pan skills pack add --group video');

    const gstack = available('[data-available-pack="gstack"]') as HTMLElement;
    expect(gstack.textContent).toContain('Needs a ref. Add it from the CLI:');
    expect(gstack.textContent).toContain('pan skills pack add gstack --ref <ref>');
    expect((available('[data-available-pack="sageox"]') as HTMLElement).textContent).toContain('Adding it builds code on this machine.');
    expect(within(gstack).queryByRole('button')).toBeNull();
    expect(within(available('[data-available-pack="remotion"]') as HTMLElement).getByRole('button', { name: 'Add remotion' })).toBeTruthy();
    expect((available('[data-available-pack="remotion"]') as HTMLElement).textContent).toContain('https://github.com/eltmon/remotion @ eeeeeee');
    expect(document.body.textContent).not.toContain('mattpocock https://github.com/eltmon/skills --ref v1.2.3');
  });

  it('renders one row per not-added known pack', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [] };
    renderSection({ level: 'global', packs: [] });

    await waitFor(() => expect(document.querySelectorAll('[data-available-pack]')).toHaveLength(10));
    expect([...document.querySelectorAll('[data-available-pack]')].map(row => row.getAttribute('data-available-pack'))).toEqual(KNOWN_IDS);
  });

  it('omits added packs and groups with nothing missing, and counts partly added groups', async () => {
    availableBody = {
      packs: KNOWN_IDS.map(id => availablePack(id, { added: id !== 'openmontage' })),
      groups: [
        { ...VIDEO_GROUP, missing: ['openmontage'] },
        { ...VIDEO_GROUP, name: 'done', missing: [] },
      ],
    };
    renderSection({ level: 'global', packs: [pack()] });

    await waitFor(() => expect(available('[data-available-group="video"]')).toBeTruthy());
    expect((available('[data-available-group="video"]') as HTMLElement).textContent).toContain('1 of 4 packs not added');
    expect(available('[data-available-group="done"]')).toBeNull();
    expect(document.querySelectorAll('[data-available-pack]')).toHaveLength(1);
  });

  it('names group members that are not known packs', async () => {
    availableBody = {
      packs: [],
      groups: [{ name: 'mine', packs: ['remotion', 'custom-x'], source: 'config', missing: ['custom-x'], unknown: ['custom-x'], dashboardAddable: false, addCommand: 'pan skills pack add --group mine' }],
    };
    renderSection({ level: 'global', packs: [] });

    await waitFor(() => expect(available('[data-available-group="mine"]')).toBeTruthy());
    expect((available('[data-available-group="mine"]') as HTMLElement).textContent).toContain(
      'custom-x is not a known pack; add it with pan skills pack add <id> <url> --ref <ref>',
    );
  });

  it('points to the Skills page below the global level and lists nothing', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [VIDEO_GROUP] };
    const pushState = vi.spyOn(window.history, 'pushState');
    const popstate = vi.fn();
    window.addEventListener('popstate', popstate);
    renderSection({ level: 'project', projectKey: 'tst', packs: [] });

    fireEvent.click(screen.getByRole('button', { name: 'Skills page' }));
    expect(pushState).toHaveBeenCalledWith({}, '', '/skills');
    expect(popstate).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', popstate);
    expect(screen.queryByTestId('available-packs')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/skills/packs/available')).toBe(false);
  });

  it('renders nothing when the listing body has no arrays', async () => {
    availableBody = { unexpected: true };
    renderSection({ level: 'global', packs: [] });

    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/skills/packs/available')).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByTestId('available-packs')).toBeNull();
    expect(screen.getByText('No skill packs added yet.')).toBeTruthy();
  });

  it('shows available packs matching the search when no registered pack matches', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [VIDEO_GROUP] };
    renderSection({ level: 'global', packs: [], search: 'remotion' });

    await waitFor(() => expect(available('[data-available-pack="remotion"]')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Add remotion' })).toBeTruthy();
    expect(available('[data-available-pack="gstack"]')).toBeNull();
    expect(available('[data-available-group="video"]')).toBeTruthy();
  });

  it('opens the add dialog for the missing group members and keeps it open while the list changes', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [{ ...VIDEO_GROUP, missing: ['openmontage', 'video-use'] }] };
    const { rerenderSection } = renderSection({ level: 'global', packs: [], search: 'video' });

    fireEvent.click(await screen.findByRole('button', { name: 'Add the video group' }));
    expect(screen.getByRole('dialog', { name: 'Add the video packs' })).toBeTruthy();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/skills/packs/preview')).toBe(true));
    const previewed = vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/skills/packs/preview');
    expect(JSON.parse(String(previewed[0]?.[1]?.body))).toEqual({ id: 'openmontage' });

    // An add registers video-use: the panel switches from the search-only branch to the full section.
    rerenderSection({ level: 'global', packs: [pack({ id: 'video-use', skills: [] })], search: 'video' });
    expect(document.querySelector('[data-pack="video-use"]')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Add the video packs' })).toBeTruthy();
    // The same dialog stayed mounted: its previews ran once each, not again after a remount.
    await waitFor(() => expect(document.querySelectorAll('[data-add-pack]')).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByText('preview failed')).toHaveLength(2));
    const ids = vi.mocked(fetch).mock.calls
      .filter(([url]) => url === '/api/skills/packs/preview')
      .map(([, init]) => (JSON.parse(String(init?.body)) as { id: string }).id);
    expect(ids).toEqual(['openmontage', 'video-use']);
  });

  it('filters available packs by disclosure text', async () => {
    availableBody = { packs: KNOWN_IDS.map(id => availablePack(id)), groups: [VIDEO_GROUP] };
    renderSection({ level: 'global', packs: [pack()], search: 'elevenlabs' });

    await waitFor(() => expect(available('[data-available-pack="video-use"]')).toBeTruthy());
    expect(document.querySelectorAll('[data-available-pack]')).toHaveLength(1);
    expect(available('[data-available-group="video"]')).toBeNull();
  });
});

describe('optimistic pack switches (PAN-6152 FR-10, FR-11)', () => {
  const unslopOff = () => pack({
    id: 'pstack',
    enabled: true,
    global: true,
    skills: [packSkill({ id: 'pstack/unslop', name: 'unslop', enabled: false, global: false, source: 'global' })],
  });
  const unslopOn = () => pack({
    id: 'pstack',
    enabled: true,
    global: true,
    skills: [packSkill({ id: 'pstack/unslop', name: 'unslop', enabled: true, global: null, source: 'global-pack' })],
  });

  /** Renders the section from the panel's global query, as SkillOverridesPanel does. */
  function Harness() {
    const query = useQuery({
      queryKey: skillOverridesKey('global'),
      queryFn: async () => (await (await fetch('/api/skills/overrides')).json()) as { packs: PackState[] },
    });
    return query.data ? <SkillPacksSection level="global" packs={query.data.packs} /> : null;
  }

  let releasePut: (response: { ok: boolean; status: number; body: unknown }) => void;
  let getCount: number;

  beforeEach(() => {
    getCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        const response = await new Promise<{ ok: boolean; status: number; body: unknown }>(resolve => { releasePut = resolve; });
        return { ok: response.ok, status: response.status, json: async () => response.body };
      }
      if (url === '/api/skills/overrides') {
        getCount += 1;
        return { ok: true, status: 200, json: async () => ({ project: null, issue: null, skills: [], packs: [unslopOff()] }) };
      }
      if (url === '/api/skills/packs/available') return { ok: true, status: 200, json: async () => ({ packs: [], groups: [] }) };
      return { ok: true, status: 200, json: async () => ({ packs: [] }) };
    }));
  });

  async function openUnslop(): Promise<HTMLElement> {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    await waitFor(() => expect(document.querySelector('[data-pack="pstack"]')).toBeTruthy());
    fireEvent.click(within(packRow('pstack')).getByRole('button', { name: 'pstack' }));
    return screen.getByRole('switch', { name: 'pstack/unslop global' });
  }

  it('flips at once, shows Saving…, and keeps the new state from the PUT body without a refetch', async () => {
    const toggle = await openUnslop();
    const seen: Array<string | null> = [];
    const observer = new MutationObserver(() => seen.push(screen.getByRole('switch', { name: 'pstack/unslop global' }).getAttribute('aria-checked')));
    observer.observe(packRow('pstack'), { attributes: true, subtree: true, attributeFilter: ['aria-checked'] });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    expect(screen.getByRole('switch', { name: 'pstack/unslop global' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Saving…')).toBeTruthy();
    await waitFor(() => expect(putBodies).toEqual([{ level: 'global', skill: 'pstack/unslop', enabled: true }]));

    await act(async () => {
      releasePut({ ok: true, status: 200, body: { ok: true, project: null, issue: null, skills: [], packs: [unslopOn()] } });
    });
    await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull());
    await waitFor(() => expect(within(packRow('pstack')).getByText('1 of 1 on')).toBeTruthy());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    observer.disconnect();

    expect(screen.getByRole('switch', { name: 'pstack/unslop global' }).getAttribute('aria-checked')).toBe('true');
    expect(seen.every(value => value === 'true')).toBe(true);
    expect(getCount).toBe(1);
  });

  it('offers to load a saved change into running conversations (PAN-6152 FR-16)', async () => {
    const toggle = await openUnslop();
    expect(screen.queryByTestId('live-load-notice')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(putBodies).toHaveLength(1));
    await act(async () => {
      releasePut({ ok: true, status: 200, body: { ok: true, project: null, issue: null, skills: [], packs: [unslopOn()] } });
    });
    await waitFor(() => expect(screen.getByTestId('live-load-notice')).toBeTruthy());
    expect(screen.getByText('Running conversations get this change at their next launch.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('live-load-notice')).toBeNull();
  });

  it('keeps both switches when two saves overlap and the older answer lands last', async () => {
    const twoSkills = (unslop: boolean, mode: boolean) => pack({
      id: 'pstack',
      enabled: true,
      global: true,
      skills: [
        packSkill({ id: 'pstack/poteto-mode', name: 'poteto-mode', enabled: mode, global: mode ? null : false, source: mode ? 'global-pack' : 'global' }),
        packSkill({ id: 'pstack/unslop', name: 'unslop', enabled: unslop, global: unslop ? null : false, source: unslop ? 'global-pack' : 'global' }),
      ],
    });
    const releases: Array<(response: { ok: boolean; status: number; body: unknown }) => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)));
        const response = await new Promise<{ ok: boolean; status: number; body: unknown }>(resolve => { releases.push(resolve); });
        return { ok: response.ok, status: response.status, json: async () => response.body };
      }
      if (url === '/api/skills/overrides') {
        getCount += 1;
        // The refetch after overlapping saves reads the server's final state: both on.
        const packs = getCount === 1 ? [twoSkills(false, false)] : [twoSkills(true, true)];
        return { ok: true, status: 200, json: async () => ({ project: null, issue: null, skills: [], packs }) };
      }
      return { ok: true, status: 200, json: async () => ({ packs: [], groups: [], conversations: [] }) };
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    await waitFor(() => expect(document.querySelector('[data-pack="pstack"]')).toBeTruthy());
    fireEvent.click(within(packRow('pstack')).getByRole('button', { name: 'pstack' }));
    const unslop = () => screen.getByRole('switch', { name: 'pstack/unslop global' });
    const mode = () => screen.getByRole('switch', { name: 'pstack/poteto-mode global' });

    fireEvent.click(unslop());
    fireEvent.click(mode());
    await waitFor(() => expect(putBodies).toHaveLength(2));
    // The newer save answers first with both on, then the older one with only its own change.
    await act(async () => { releases[1]!({ ok: true, status: 200, body: { ok: true, project: null, issue: null, skills: [], packs: [twoSkills(true, true)] } }); });
    await act(async () => { releases[0]!({ ok: true, status: 200, body: { ok: true, project: null, issue: null, skills: [], packs: [twoSkills(true, false)] } }); });
    await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    await waitFor(() => expect(within(packRow('pstack')).getByText('2 of 2 on')).toBeTruthy());
    expect(unslop().getAttribute('aria-checked')).toBe('true');
    expect(mode().getAttribute('aria-checked')).toBe('true');
  });

  it('reverts and shows the row error when the PUT fails', async () => {
    const toggle = await openUnslop();
    fireEvent.click(toggle);
    expect(screen.getByRole('switch', { name: 'pstack/unslop global' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(putBodies).toHaveLength(1));

    await act(async () => { releasePut({ ok: false, status: 500, body: { error: 'disk full' } }); });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'pstack/unslop global' }).getAttribute('aria-checked')).toBe('false'));
    expect(screen.getByText(/Save failed:/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(screen.queryByTestId('live-load-notice')).toBeNull();
  });
});
