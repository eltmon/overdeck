/**
 * PAN-6239 WI-6: the effective skill set. One case per row of the PRD Section 4.4
 * live-state table, invocation per harness, pack `on` from the launcher's
 * selection, agent `inheritedOn`, and a loader that only reads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MountSelection } from '../../skill-packs/mount.js';
import type { LaunchRecord } from '../launch-record.js';
import type { SkillState } from '../resolve.js';
import type { PackSkillState, PackState, SkillStateList } from '../store.js';

const mocks = vi.hoisted(() => {
  class SkillOverrideError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  const forbidden = (name: string) => vi.fn(() => { throw new Error(`${name} must not run`); });
  return {
    SkillOverrideError,
    listSkillStates: vi.fn(),
    resolveLaunchScope: vi.fn(),
    resolveLaunchPackSelection: vi.fn(),
    readLaunchRecord: vi.fn(),
    launchPackExclude: forbidden('launchPackExclude'),
    applyDeftForLaunch: forbidden('applyDeftForLaunch'),
    applyClaudePacks: forbidden('applyClaudePacks'),
    resolveSageoxLaunch: forbidden('resolveSageoxLaunch'),
    writeLaunchRecord: forbidden('writeLaunchRecord'),
    recordHotApply: forbidden('recordHotApply'),
  };
});

vi.mock('../store.js', () => ({ SkillOverrideError: mocks.SkillOverrideError, listSkillStates: mocks.listSkillStates }));
vi.mock('../launch-scope.js', () => ({ resolveLaunchScope: mocks.resolveLaunchScope }));
vi.mock('../launch.js', () => ({
  resolveLaunchPackSelection: mocks.resolveLaunchPackSelection,
  launchPackExclude: mocks.launchPackExclude,
  applyDeftForLaunch: mocks.applyDeftForLaunch,
  applyClaudePacks: mocks.applyClaudePacks,
}));
vi.mock('../../sageox/launch.js', () => ({ resolveSageoxLaunch: mocks.resolveSageoxLaunch }));
vi.mock('../launch-record.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../launch-record.js')>()),
  readLaunchRecord: mocks.readLaunchRecord,
  writeLaunchRecord: mocks.writeLaunchRecord,
  recordHotApply: mocks.recordHotApply,
}));

const { liveState, loadEffectiveSkills, resolveEffectiveSkills } = await import('../effective-skills.js');
type Parts = Parameters<typeof resolveEffectiveSkills>[0];

function native(name: string, overrides: Partial<SkillState> = {}): SkillState {
  return {
    name, description: `${name}.`, core: false, origin: 'overdeck', projectSkill: false,
    global: null, project: null, issue: null, enabled: true, source: 'default', userInvoked: false, ...overrides,
  };
}

function packSkill(packId: string, name: string, overrides: Partial<PackSkillState> = {}): PackSkillState {
  return {
    id: `${packId}/${name}`, name, description: `${name}.`, optIn: false, bundledOverlap: false,
    global: null, project: null, issue: null, enabled: true, source: 'global-pack',
    inherited: { enabled: true, source: 'global-pack' }, userInvoked: false, ...overrides,
  };
}

function pack(id: string, skills: PackSkillState[], overrides: Partial<PackState> = {}): PackState {
  return {
    id, url: `https://example.com/${id}`, ref: 'main', commit: 'c'.repeat(40), adapter: 'plain', license: 'MIT',
    cached: true, notApplied: [], disclosure: null, displayName: null, author: null, aliases: [], summary: null,
    duplicatePluginInstall: false, global: true, project: null, issue: null, enabled: true, source: 'global',
    inherited: { enabled: true, source: 'global' }, skills, ...overrides,
  };
}

function selectionOf(packs: Record<string, string[]>): MountSelection {
  return {
    packs: Object.entries(packs).map(([id, names]) => ({
      id, commit: 'c', root: '/r', skills: names.map((name) => ({ name, dir: `skills/${name}` })),
    })),
  };
}

function record(overrides: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1, harness: 'claude-code', launchedAt: '2026-12-06T00:00:00.000Z',
    hidden: [], hiddenBy: {}, packs: {}, pendingPacks: null, ...overrides,
  };
}

function list(skills: SkillState[], packs: PackState[] = [], issue: string | null = null): SkillStateList {
  return { project: 'tst', issue, skills, packs };
}

function parts(overrides: Partial<Parts> = {}): Parts {
  return {
    target: 'conversation', name: 'conv-a', harness: 'claude-code', running: true,
    list: list([]), selection: selectionOf({}), launchWiredPacks: new Set(), record: record(), ...overrides,
  };
}

function liveOf(set: ReturnType<typeof resolveEffectiveSkills>, id: string): string {
  const skill = set.skills.find((entry) => entry.id === id);
  if (!skill) throw new Error(`missing ${id}`);
  return skill.live;
}

describe('resolveEffectiveSkills live state (PRD Section 4.4)', () => {
  it('row 1: not running and on reads next-launch', () => {
    expect(liveOf(resolveEffectiveSkills(parts({ running: false, record: null, list: list([native('a')]) })), 'a')).toBe('next-launch');
  });

  it('row 2: not running and off reads off', () => {
    const set = resolveEffectiveSkills(parts({ running: false, record: null, list: list([native('a', { enabled: false })]) }));
    expect(liveOf(set, 'a')).toBe('off');
  });

  it('row 3: running with no record, or a harness that takes no skill settings, reads unknown', () => {
    expect(liveOf(resolveEffectiveSkills(parts({ record: null, list: list([native('a')]) })), 'a')).toBe('unknown');
    expect(liveOf(resolveEffectiveSkills(parts({ harness: 'opencode', list: list([native('a')]) })), 'a')).toBe('unknown');
  });

  it('row 4: a running core skill reads loaded', () => {
    const set = resolveEffectiveSkills(parts({ list: list([native('pan', { core: true, source: 'core' })]), record: record({ hidden: ['pan'] }) }));
    expect(liveOf(set, 'pan')).toBe('loaded');
  });

  it('row 5: a native skill Deft or Semgrep hid reads hidden-at-launch', () => {
    const set = resolveEffectiveSkills(parts({
      list: list([native('semgrep')]),
      record: record({ hidden: ['semgrep'], hiddenBy: { semgrep: 'semgrep' } }),
    }));
    expect(liveOf(set, 'semgrep')).toBe('hidden-at-launch');
    expect(set.skills[0]?.hiddenBy).toBe('semgrep');
  });

  it('rows 6 and 7: a native skill the launch hid reads loads-on-restart when on, off when off', () => {
    const set = resolveEffectiveSkills(parts({
      list: list([native('a'), native('b', { enabled: false })]),
      record: record({ hidden: ['a', 'b'] }),
    }));
    expect(liveOf(set, 'a')).toBe('loads-on-restart');
    expect(liveOf(set, 'b')).toBe('off');
  });

  it('rows 8 and 9: a native skill the launch kept reads loaded when on, unloads-on-restart when off', () => {
    const set = resolveEffectiveSkills(parts({ list: list([native('a'), native('b', { enabled: false })]) }));
    expect(liveOf(set, 'a')).toBe('loaded');
    expect(liveOf(set, 'b')).toBe('unloads-on-restart');
  });

  it('row 10: a pack skill an unconfirmed reload changes reads reload-sent', () => {
    const set = resolveEffectiveSkills(parts({
      list: list([], [pack('pstack', [packSkill('pstack', 'unslop'), packSkill('pstack', 'reflect')])]),
      selection: selectionOf({ pstack: ['unslop', 'reflect'] }),
      record: record({ packs: { pstack: ['reflect'] }, pendingPacks: { pstack: ['reflect', 'unslop'] } }),
    }));
    expect(liveOf(set, 'pstack/unslop')).toBe('reload-sent');
    expect(liveOf(set, 'pstack/reflect')).toBe('loaded');
  });

  it('rows 11 and 12: a mounted pack skill reads loaded when on, unloads-on-reload or -restart when off', () => {
    const fixture = {
      list: list([], [pack('pstack', [packSkill('pstack', 'unslop'), packSkill('pstack', 'reflect')])]),
      selection: selectionOf({ pstack: ['unslop'] }),
      record: record({ packs: { pstack: ['reflect', 'unslop'] } }),
    };
    const conversation = resolveEffectiveSkills(parts(fixture));
    expect(liveOf(conversation, 'pstack/unslop')).toBe('loaded');
    expect(liveOf(conversation, 'pstack/reflect')).toBe('unloads-on-reload');
    const agent = resolveEffectiveSkills(parts({ ...fixture, target: 'agent', name: 'agent-tst-1' }));
    expect(liveOf(agent, 'pstack/reflect')).toBe('unloads-on-restart');
    const wired = resolveEffectiveSkills(parts({ ...fixture, launchWiredPacks: new Set(['pstack']) }));
    expect(liveOf(wired, 'pstack/reflect')).toBe('unloads-on-restart');
  });

  it('rows 13 and 14: an unmounted pack skill reads loads-on-reload or -restart when on, off when off', () => {
    const fixture = {
      list: list([], [pack('pstack', [packSkill('pstack', 'unslop'), packSkill('pstack', 'reflect')])]),
      selection: selectionOf({ pstack: ['unslop'] }),
      record: record(),
    };
    const conversation = resolveEffectiveSkills(parts(fixture));
    expect(liveOf(conversation, 'pstack/unslop')).toBe('loads-on-reload');
    expect(liveOf(conversation, 'pstack/reflect')).toBe('off');
    const codex = resolveEffectiveSkills(parts({ ...fixture, harness: 'codex' }));
    expect(liveOf(codex, 'pstack/unslop')).toBe('loads-on-restart');
  });

  it('liveState checks the rows in order: not running wins over a missing record', () => {
    const base = { appliesSkills: false, record: null, kind: 'pack' as const, core: true, name: 'x', packId: 'p', reloadable: true };
    expect(liveState({ ...base, running: false, on: true })).toBe('next-launch');
    expect(liveState({ ...base, running: true, on: true })).toBe('unknown');
  });
});

describe('resolveEffectiveSkills fields', () => {
  it('builds the invocation from the harness skill mention', () => {
    const fixture = { list: list([native('grilling')], [pack('pstack', [packSkill('pstack', 'unslop', { userInvoked: true })])]) };
    const invocation = (harness: string) =>
      resolveEffectiveSkills(parts({ ...fixture, harness })).skills.find((skill) => skill.id === 'pstack/unslop')?.invocation;
    expect(invocation('claude-code')).toBe('/pstack:unslop');
    expect(invocation('codex')).toBe('$pstack:unslop');
    expect(invocation('opencode')).toBeNull();
    const nativeSkill = resolveEffectiveSkills(parts({ ...fixture, harness: 'codex' })).skills.find((skill) => skill.id === 'grilling');
    expect(nativeSkill?.invocation).toBe('$grilling');
    expect(resolveEffectiveSkills(parts(fixture)).skills.find((skill) => skill.id === 'pstack/unslop')?.userInvoked).toBe(true);
  });

  it('turns off a pack skill the launcher selection leaves out, even when its state resolves enabled', () => {
    const set = resolveEffectiveSkills(parts({
      list: list([], [pack('mattpocock', [packSkill('mattpocock', 'tdd', { enabled: true }), packSkill('mattpocock', 'grilling')])]),
      selection: selectionOf({ mattpocock: ['grilling'] }),
    }));
    expect(set.skills.find((skill) => skill.id === 'mattpocock/tdd')?.on).toBe(false);
    expect(set.packs).toEqual([expect.objectContaining({ id: 'mattpocock', skillCount: 2, onCount: 1 })]);
  });

  it('gives an agent target inheritedOn without the issue value, and counts the skills that are on', () => {
    const set = resolveEffectiveSkills(parts({
      target: 'agent',
      name: 'agent-tst-1',
      list: list(
        [native('a', { project: false, enabled: false, source: 'project' }), native('b'), native('pan', { core: true, source: 'core' })],
        [pack('pstack', [packSkill('pstack', 'unslop', { inherited: { enabled: false, source: 'default' } })], { inherited: { enabled: false, source: 'default' } })],
        'TST-1',
      ),
      selection: selectionOf({ pstack: ['unslop'] }),
    }));
    expect(set.skills.find((skill) => skill.id === 'a')?.inheritedOn).toBe(false);
    expect(set.skills.find((skill) => skill.id === 'b')?.inheritedOn).toBe(true);
    expect(set.skills.find((skill) => skill.id === 'pstack/unslop')?.inheritedOn).toBe(false);
    expect(set.packs[0]?.inheritedOn).toBe(false);
    expect(set.count).toBe(set.skills.filter((skill) => skill.on).length);
    expect(set.count).toBe(3);
    expect(set.changeTarget).toEqual({ kind: 'issue', issueId: 'TST-1' });
  });

  it('sorts skills by id whatever their value, names conversations as the change target, and has none for a harness without skill settings', () => {
    const fixture = { list: list([native('b'), native('a', { enabled: false }), native('c')]) };
    const set = resolveEffectiveSkills(parts(fixture));
    expect(set.skills.map((skill) => skill.id)).toEqual(['a', 'b', 'c']);
    expect(set.changeTarget).toEqual({ kind: 'conversation', name: 'conv-a' });
    expect(set.skills[0]?.inheritedOn).toBeNull();
    expect(resolveEffectiveSkills(parts({ ...fixture, harness: 'opencode' })).changeTarget).toBeNull();

    const flipped = { list: list([native('b', { enabled: false }), native('a'), native('c', { enabled: false })]) };
    expect(resolveEffectiveSkills(parts(flipped)).skills.map((skill) => skill.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('loadEffectiveSkills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveLaunchScope.mockResolvedValue({ projectKey: 'tst', issueId: 'TST-1' });
    mocks.listSkillStates.mockResolvedValue(list([native('grilling')], [pack('pstack', [packSkill('pstack', 'unslop')])], 'TST-1'));
    mocks.resolveLaunchPackSelection.mockResolvedValue({ selection: selectionOf({ pstack: ['unslop'] }), warnings: [], mcp: [], unloaded: [] });
    mocks.readLaunchRecord.mockResolvedValue(record({ packs: { pstack: ['unslop'] } }));
  });

  const input = {
    cwd: '/repo', issueId: 'TST-1', harness: 'claude-code', conversation: 'conv-a', conversationOverrides: { 'pstack/unslop': true },
    launchKey: 'conv-a', running: true, target: 'conversation' as const, name: 'conv-a',
  };

  it('reads the states, the launcher selection and the record, and never writes, spawns or wires anything', async () => {
    const set = await loadEffectiveSkills(input);
    expect(set.liveKnown).toBe(true);
    expect(set.skills.find((skill) => skill.id === 'pstack/unslop')).toMatchObject({ on: true, live: 'loaded' });
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: 'tst', issueId: 'TST-1', conversationOverrides: { 'pstack/unslop': true } });
    expect(mocks.resolveLaunchPackSelection).toHaveBeenCalledWith({
      cwd: '/repo', issueId: 'TST-1', conversation: 'conv-a', conversationLayer: { 'pstack/unslop': true },
    });
    expect(mocks.readLaunchRecord).toHaveBeenCalledWith(expect.stringMatching(/\/launch\/conv-a\/launched-skills\.json$/));
    for (const write of [mocks.launchPackExclude, mocks.applyDeftForLaunch, mocks.applyClaudePacks, mocks.resolveSageoxLaunch, mocks.writeLaunchRecord, mocks.recordHotApply]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('skips the record for a session that is not running', async () => {
    const set = await loadEffectiveSkills({ ...input, running: false });
    expect(mocks.readLaunchRecord).not.toHaveBeenCalled();
    expect(set.liveKnown).toBe(false);
    expect(set.skills.find((skill) => skill.id === 'pstack/unslop')?.live).toBe('next-launch');
  });

  it('retries at project scope when no project owns the issue', async () => {
    mocks.listSkillStates.mockRejectedValueOnce(new mocks.SkillOverrideError('unknown-issue', 'no registered project owns issue TST-1'));
    await loadEffectiveSkills(input);
    expect(mocks.listSkillStates).toHaveBeenNthCalledWith(2, { projectKey: 'tst', conversationOverrides: { 'pstack/unslop': true } });
  });

  it('treats a pack the selection gives MCP servers as launch-wired', async () => {
    mocks.resolveLaunchPackSelection.mockResolvedValue({
      selection: selectionOf({ pstack: ['unslop'] }), warnings: [], mcp: [{ packId: 'pstack', servers: {}, consented: true }], unloaded: [],
    });
    mocks.readLaunchRecord.mockResolvedValue(record());
    const set = await loadEffectiveSkills(input);
    expect(set.skills.find((skill) => skill.id === 'pstack/unslop')?.live).toBe('loads-on-restart');
  });
});
