/**
 * PAN-3942 WI-4: `pan skills` list / set / launch-settings through Commander.
 * The store and launch library are mocked; their own tests cover persistence.
 */
import { Command } from 'commander';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class SkillOverrideError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  class PackSourceError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  class SageoxConfigError extends Error {}
  return {
    SkillOverrideError,
    PackSourceError,
    addPack: vi.fn(),
    updatePack: vi.fn(),
    removePack: vi.fn(),
    syncPack: vi.fn(),
    listPacks: vi.fn(),
    packUpdateAvailable: vi.fn(),
    writePackEntry: vi.fn(),
    listPackCatalog: vi.fn(),
    listLowerLevelPackOverrides: vi.fn(),
    gcMounts: vi.fn(),
    removePackFromMounts: vi.fn(),
    gcPackRenders: vi.fn(),
    renderRootsUsedBy: vi.fn(),
    readPackRegistry: vi.fn(),
    packsHome: vi.fn(() => '/h/.overdeck/packs'),
    listSkillStates: vi.fn(),
    setSkillOverride: vi.fn(),
    resolveLaunchDisabledSkills: vi.fn(),
    writeCodexSkillOverrides: vi.fn(),
    applyClaudePacks: vi.fn(),
    applyCodexPacks: vi.fn(),
    writeCodexPackBlock: vi.fn(),
    linkClaudeMount: vi.fn(),
    applyDeftForLaunch: vi.fn(),
    launchMountsDeft: vi.fn(),
    listSkillCatalog: vi.fn(),
    listProjectsAsync: vi.fn(),
    resolveProjectKeyForCwdAsync: vi.fn(),
    readDeftIntegration: vi.fn(),
    enableDeftManaged: vi.fn(),
    disableDeftManaged: vi.fn(),
    getPack: vi.fn(),
    resolveSageoxLaunch: vi.fn(),
    writeSageoxCodexHooks: vi.fn(),
    removeSageoxCodexHooks: vi.fn(),
    loadSkillOverrideLayers: vi.fn(),
    SageoxConfigError,
    listSageoxUploads: vi.fn(),
    setSageoxUpload: vi.fn(),
    readSageoxLinkState: vi.fn(),
    resolveSemgrepLaunchSettings: vi.fn(),
    resolveRoleLaunchSettings: vi.fn(),
    resolvePackGroup: vi.fn(),
    listPackGroups: vi.fn(),
  };
});

vi.mock('../../../lib/skill-overrides/store.js', () => ({
  SkillOverrideError: mocks.SkillOverrideError,
  listSkillStates: mocks.listSkillStates,
  setSkillOverride: mocks.setSkillOverride,
  listLowerLevelPackOverrides: mocks.listLowerLevelPackOverrides,
  loadSkillOverrideLayers: mocks.loadSkillOverrideLayers,
}));

vi.mock('../../../lib/sageox/launch.js', () => ({ SAGEOX_PACK_ID: 'sageox', resolveSageoxLaunch: mocks.resolveSageoxLaunch }));

vi.mock('../../../lib/sageox/codex-hooks.js', () => ({
  writeSageoxCodexHooks: mocks.writeSageoxCodexHooks,
  removeSageoxCodexHooks: mocks.removeSageoxCodexHooks,
}));

vi.mock('../../../lib/sageox/config.js', () => ({
  SageoxConfigError: mocks.SageoxConfigError,
  listSageoxUploads: mocks.listSageoxUploads,
  setSageoxUpload: mocks.setSageoxUpload,
}));

vi.mock('../../../lib/sageox/binding.js', () => ({ readSageoxLinkState: mocks.readSageoxLinkState }));

vi.mock('../../../lib/semgrep/in-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/semgrep/in-session.js')>()),
  resolveSemgrepLaunchSettings: mocks.resolveSemgrepLaunchSettings,
}));

vi.mock('../../../lib/skill-packs/sources.js', () => ({
  PackSourceError: mocks.PackSourceError,
  addPack: mocks.addPack,
  updatePack: mocks.updatePack,
  removePack: mocks.removePack,
  syncPack: mocks.syncPack,
  listPacks: mocks.listPacks,
  packUpdateAvailable: mocks.packUpdateAvailable,
  packsHome: mocks.packsHome,
  packExtractDir: (id: string, commit: string) => `/h/.overdeck/packs/${id}/${commit}`,
  readPackRegistry: mocks.readPackRegistry,
  writePackEntry: mocks.writePackEntry,
  getPack: mocks.getPack,
  buildsOx: (id: string) => id === 'sageox',
}));

vi.mock('../../../lib/skill-overrides/catalog.js', () => ({
  listPackCatalog: mocks.listPackCatalog,
  listSkillCatalog: mocks.listSkillCatalog,
}));

// The deft verbs must never reach the real projects.yaml.
vi.mock('../../../lib/projects.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  listProjectsAsync: mocks.listProjectsAsync,
  resolveProjectKeyForCwdAsync: mocks.resolveProjectKeyForCwdAsync,
}));

vi.mock('../../../lib/deft/project-mode.js', () => ({
  readDeftIntegration: mocks.readDeftIntegration,
  enableDeftManaged: mocks.enableDeftManaged,
  disableDeftManaged: mocks.disableDeftManaged,
}));

vi.mock('../../../lib/skill-overrides/launch.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../lib/skill-overrides/launch.js')>()),
  resolveLaunchDisabledSkills: mocks.resolveLaunchDisabledSkills,
  writeCodexSkillOverrides: mocks.writeCodexSkillOverrides,
  applyClaudePacks: mocks.applyClaudePacks,
  applyCodexPacks: mocks.applyCodexPacks,
  applyDeftForLaunch: mocks.applyDeftForLaunch,
  launchMountsDeft: mocks.launchMountsDeft,
}));

vi.mock('../../../lib/skill-overrides/role-launch.js', () => ({ resolveRoleLaunchSettings: mocks.resolveRoleLaunchSettings }));
vi.mock('../../../lib/skill-packs/render.js', () => ({ gcPackRenders: mocks.gcPackRenders }));
vi.mock('../../../lib/skill-packs/mount.js', () => ({
  writeCodexPackBlock: mocks.writeCodexPackBlock,
  linkClaudeMount: mocks.linkClaudeMount,
  gcMounts: mocks.gcMounts,
  removePackFromMounts: mocks.removePackFromMounts,
  renderRootsUsedBy: mocks.renderRootsUsedBy,
}));

// PAN-5464: groups resolve through mocks; the video packs come from the real KNOWN_PACKS.
vi.mock('../../../lib/skill-packs/groups.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../lib/skill-packs/groups.js')>()),
  resolvePackGroup: mocks.resolvePackGroup,
  listPackGroups: mocks.listPackGroups,
}));
import { KNOWN_PACKS } from '../../../lib/skill-packs/adapters.js';
import { PackGroupError } from '../../../lib/skill-packs/groups.js';
import { registerSkillsCommands } from '../skills.js';

const VIDEO = ['remotion', 'hyperframes', 'openmontage', 'video-use'];

const grilling = {
  name: 'grilling', description: 'Grill', core: false, projectSkill: false,
  global: false, project: null, issue: null, enabled: false, source: 'global',
};

let logs: string[];
let errors: string[];
let stdout: string[];

async function run(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerSkillsCommands(program);
  await program.parseAsync(['node', 'pan', 'skills', ...args]);
}

beforeEach(() => {
  logs = [];
  errors = [];
  stdout = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  mocks.listSkillStates.mockResolvedValue({ project: null, issue: null, skills: [grilling] });
  mocks.setSkillOverride.mockResolvedValue({});
  mocks.applyClaudePacks.mockResolvedValue({ warnings: [], packs: {} });
  mocks.applyCodexPacks.mockResolvedValue({ warnings: [], packs: {} });
  mocks.applyDeftForLaunch.mockResolvedValue({ hideSkills: [], deny: [], provenance: '', warnings: [] });
  mocks.launchMountsDeft.mockResolvedValue(false);
  mocks.resolveSageoxLaunch.mockResolvedValue({ active: false, warnings: [] });
  mocks.resolveSemgrepLaunchSettings.mockResolvedValue({ hideSkill: false, claudeHooks: null });
  mocks.resolvePackGroup.mockImplementation(async (name: string) => {
    if (name === 'video') return VIDEO;
    throw new PackGroupError(`unknown pack group: ${name} (known: video)`);
  });
  mocks.listPackGroups.mockResolvedValue([{ name: 'video', packs: VIDEO, source: 'built-in' }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('pan skills list', () => {
  it('bare `pan skills --json` routes to list', async () => {
    await run('--json');
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: undefined, issueId: undefined });
    expect(JSON.parse(logs.join('\n'))).toEqual([grilling]);
  });

  it('passes --project and --issue and prints a table', async () => {
    await run('list', '--project', 'tst', '--issue', 'TST-1');
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: 'tst', issueId: 'TST-1' });
    expect(logs.join('\n')).toMatch(/grilling\s+off\s+global/);
  });

  it('PAN-8199: names the starter jobs of managed bots that use a skill, and nothing when none does', async () => {
    await run('list');
    expect(logs.join('\n')).not.toContain('managed bots');
    mocks.listSkillStates.mockResolvedValue({ project: null, issue: null, skills: [grilling, { ...grilling, id: 'bug-fix', name: 'bug-fix' }] });
    await run('list');
    expect(logs.join('\n')).toMatch(/For the starter jobs of managed bots\s+bug-fix\s+Bug investigation/);
  });

  it('prints an override error and exits 1', async () => {
    mocks.listSkillStates.mockRejectedValue(new mocks.SkillOverrideError('unknown-project', 'unknown project: nope'));
    await expect(run('list', '--project', 'nope')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('unknown project: nope');
  });
});

describe('pan skills set', () => {
  it('sets a global override off', async () => {
    await run('set', 'grilling', 'off');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'global', skill: 'grilling', enabled: false });
    expect(logs).toContain('grilling: off at global');
  });

  it('maps inherit to enabled null at issue level and reports the commit', async () => {
    mocks.setSkillOverride.mockResolvedValue({ committed: true, sha: 'abc1234def', pushed: false, reason: 'no upstream' });
    await run('set', 'grilling', 'inherit', '--issue', 'tst-1');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'issue', skill: 'grilling', enabled: null, issueId: 'TST-1' });
    expect(logs).toContain('grilling: inherit at issue TST-1 (committed abc1234, push pending: no upstream)');
  });

  it('sets a project override on', async () => {
    await run('set', 'grilling', 'on', '--project', 'tst');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'project', skill: 'grilling', enabled: true, projectKey: 'tst' });
  });

  it('PAN-6945: prints a kept-local reason to stderr in addition to the usual stdout line', async () => {
    mocks.setSkillOverride.mockResolvedValue({
      committed: false,
      reason: 'Skill overrides saved in /x; not committed: main has no upstream.',
    });
    await run('set', 'grilling', 'off', '--issue', 'tst-1');
    expect(logs).toContain('grilling: off at issue TST-1');
    expect(errors).toContain('Skill overrides saved in /x; not committed: main has no upstream.');
  });

  it('rejects an invalid state with exit 1', async () => {
    await expect(run('set', 'grilling', 'maybe')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('state must be on, off, or inherit');
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  it('rejects --project with --issue', async () => {
    await expect(run('set', 'grilling', 'off', '--project', 'tst', '--issue', 'TST-1')).rejects.toThrow('exit 1');
  });

  it('reports a core-skill rejection with exit 1', async () => {
    mocks.setSkillOverride.mockRejectedValue(new mocks.SkillOverrideError('core-skill', 'core skill cannot be overridden: pan-done'));
    await expect(run('set', 'pan-done', 'off')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('core skill');
  });

  it('sets a pack toggle at issue level (PAN-4334)', async () => {
    await run('set', '--pack', 'mattpocock', 'off', '--issue', 'PAN-1');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'issue', pack: 'mattpocock', enabled: false, issueId: 'PAN-1' });
    expect(logs).toContain('mattpocock (pack): off at issue PAN-1');
  });

  it('reports a global pack on without the native default wording', async () => {
    await run('set', '--pack', 'mattpocock', 'on');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'global', pack: 'mattpocock', enabled: true });
    expect(logs).toContain('mattpocock (pack): on at global');
  });

  it('sets a pack skill by its pack/skill id', async () => {
    await run('set', 'mattpocock/tdd', 'on');
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'global', skill: 'mattpocock/tdd', enabled: true });
    expect(logs).toContain('mattpocock/tdd: on at global');
  });

  it('reports an unknown pack skill with exit 1', async () => {
    mocks.setSkillOverride.mockRejectedValue(new mocks.SkillOverrideError('unknown-skill', 'unknown skill: mattpocock/unknown'));
    await expect(run('set', 'mattpocock/unknown', 'on')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('unknown skill');
  });

  it('prints the usage line for the wrong number of positionals', async () => {
    await expect(run('set', '--pack', 'mattpocock', 'grilling', 'off')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('usage: pan skills set');
    await expect(run('set', 'grilling')).rejects.toThrow('exit 1');
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });
});

describe('pan skills set --group (PAN-5464)', () => {
  it('sets every member pack at the chosen level', async () => {
    mocks.listPacks.mockResolvedValue(VIDEO.map(id => ({ id })));
    await run('set', '--group', 'video', 'on', '--project', 'p');
    expect(mocks.setSkillOverride.mock.calls.map(([update]) => update)).toEqual(
      VIDEO.map(pack => ({ level: 'project', pack, enabled: true, projectKey: 'p' })),
    );
    expect(logs).toContain('video-use (pack): on at project p');
  });

  it('writes nothing and exits 1 when a member is not added', async () => {
    mocks.listPacks.mockResolvedValue([{ id: 'remotion' }, { id: 'hyperframes' }, { id: 'openmontage' }]);
    await expect(run('set', '--group', 'video', 'on')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('pack video-use is not added; run pan skills pack add --group video');
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  it('rejects --group with --pack', async () => {
    await expect(run('set', '--group', 'video', '--pack', 'x', 'on')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('use either --pack or --group, not both');
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  it('reports an unknown group with exit 1', async () => {
    await expect(run('set', '--group', 'nope', 'on')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('unknown pack group: nope');
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });
});

describe('pan skills pack add --group (PAN-5464)', () => {
  let isTTY: boolean | undefined;
  const previewOf = (id: string) => ({
    id, url: `https://github.com/eltmon/${id}`, ref: 'f'.repeat(40), commit: 'f'.repeat(40), adapter: 'plain',
    manifest: {
      skills: [], license: null, pluginName: null,
      capabilities: {
        hooks: false, mcpServers: false, commands: false, agents: false, contextInjection: false, gitHooks: false,
        executables: [], projectMutatingSkills: [], requiresCli: [],
      },
    },
  });

  beforeEach(() => {
    isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    mocks.addPack.mockImplementation(async (input: { id: string }, confirm: (p: unknown) => Promise<boolean>) => {
      const preview = previewOf(input.id);
      return { written: await confirm(preview), preview };
    });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
  });

  it('adds every member in order and keeps going past one that is already added', async () => {
    mocks.addPack.mockImplementationOnce(async () => {
      throw new mocks.PackSourceError('exists', 'pack remotion is already registered; use pan skills pack update remotion');
    });
    await run('pack', 'add', '--group', 'video', '--yes');
    expect(mocks.addPack.mock.calls.map(([input]) => (input as { id: string }).id)).toEqual(VIDEO);
    expect(mocks.addPack).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'hyperframes', url: KNOWN_PACKS['hyperframes']?.url, ref: KNOWN_PACKS['hyperframes']?.ref }),
      expect.any(Function),
    );
    expect(logs).toContain('remotion: already added');
    expect(logs).toContain(`Trusted video-use @ ${'f'.repeat(7)}.`);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('adds the frontend group and shows the maker, the harnesses and the disclosure (PAN-7837)', async () => {
    mocks.resolvePackGroup.mockResolvedValue(['vite', 'motion']);
    await run('pack', 'add', '--group', 'frontend', '--yes');
    expect(mocks.addPack.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ id: 'vite', ref: KNOWN_PACKS['vite']?.ref }),
      expect.objectContaining({ id: 'motion', ref: KNOWN_PACKS['motion']?.ref }),
    ]);
    const out = logs.join('\n');
    expect(out).toMatch(/^ +Maker +Anthony Fu$/m);
    expect(out).toMatch(/^ +Works in +Claude Code, Codex\. Other harnesses load no packs\.$/m);
    expect(out).toMatch(/^ +Disclosure +Free: Motion's skills.*Motion\+ \(paid\)/m);
  });

  it('exits 1 after the loop when a member is declined or fails', async () => {
    mocks.addPack.mockImplementationOnce(async () => {
      throw new mocks.PackSourceError('git', 'pack remotion: git failed');
    });
    await expect(run('pack', 'add', '--group', 'video')).rejects.toThrow('exit 1');
    expect(mocks.addPack).toHaveBeenCalledTimes(4);
    expect(errors.join('\n')).toContain('remotion: pack remotion: git failed');
  });

  it('requires exactly one of a pack id or --group', async () => {
    await expect(run('pack', 'add')).rejects.toThrow('exit 1');
    await expect(run('pack', 'add', 'remotion', '--group', 'video')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('provide a pack id or --group <name>');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });

  it('rejects --ref with --group', async () => {
    await expect(run('pack', 'add', '--group', 'video', '--ref', 'main')).rejects.toThrow('exit 1');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });
});

describe('pan skills list packs (PAN-4334)', () => {
  it('prints a Skill packs block after the native skills', async () => {
    mocks.listSkillStates.mockResolvedValue({
      project: null, issue: null, skills: [grilling],
      packs: [{
        id: 'mattpocock', cached: true, enabled: true, source: 'global',
        skills: [
          { id: 'mattpocock/grilling', enabled: true, source: 'global-pack', optIn: false },
          { id: 'mattpocock/setup-matt-pocock-skills', enabled: false, source: 'default', optIn: true },
        ],
      }],
    });
    await run('list');
    const out = logs.join('\n');
    expect(out.indexOf('Skill packs (1)')).toBeGreaterThan(out.indexOf('grilling'));
    expect(out).toMatch(/mattpocock\s+on\s+global/);
    expect(out).toMatch(/ {2}mattpocock\/grilling\s+on\s+global-pack/);
    expect(out).toMatch(/ {2}mattpocock\/setup-matt-pocock-skills\s+off\s+default\s+opt-in/);
  });

  it('keeps list --json to the native skills array', async () => {
    mocks.listSkillStates.mockResolvedValue({ project: null, issue: null, skills: [grilling], packs: [{ id: 'x', skills: [] }] });
    await run('list', '--json');
    expect(JSON.parse(logs.join('\n'))).toEqual([grilling]);
  });
});

describe('pan skills launch-settings', () => {
  it('prints the Claude Code settings JSON', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--issue', 'PAN-1');
    expect(mocks.resolveLaunchDisabledSkills).toHaveBeenCalledWith({ cwd: '/w', issueId: 'PAN-1' });
    expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
  });

  it('passes --conversation through to the launch resolution (PAN-4486)', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--conversation', 'conv-x');
    expect(mocks.resolveLaunchDisabledSkills).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined, conversation: 'conv-x' });
    expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
  });

  it('prints nothing when no skill is disabled', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w');
    expect(stdout.join('')).toBe('');
  });

  it('writes the Codex config for --harness codex', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(mocks.writeCodexSkillOverrides).toHaveBeenCalledWith('/ch', ['grilling']);
  });

  it('exits non-zero for codex without --codex-home', async () => {
    await expect(run('launch-settings', '--harness', 'codex', '--cwd', '/w')).rejects.toThrow('exit 1');
  });

  it('exits 2 for an unsupported harness', async () => {
    await expect(run('launch-settings', '--harness', 'ohmypi', '--cwd', '/w')).rejects.toThrow('exit 2');
  });

  it('applies Claude packs to --plugin-link and keeps stdout to the settings JSON', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.applyClaudePacks.mockResolvedValue({
      warnings: ['[launcher] WARNING: skill pack x not cached; run pan skills pack sync x'],
      packs: {},
    });
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--issue', 'PAN-1', '--plugin-link', '/tmp/none/skill-packs');
    expect(mocks.applyClaudePacks).toHaveBeenCalledWith({ cwd: '/w', issueId: 'PAN-1' }, '/tmp/none/skill-packs', new Set(['sageox']));
    expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
    expect(errors).toEqual(['[launcher] WARNING: skill pack x not cached; run pan skills pack sync x']);
  });

  it('skips packs without --plugin-link', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w');
    expect(mocks.applyClaudePacks).not.toHaveBeenCalled();
  });

  it('fails open when applying Claude packs throws, and empties the available-skills file (PAN-6211)', async () => {
    const { mkdtemp, readFile, rm, writeFile, mkdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'available-skills-'));
    const link = join(dir, 'launch', 'k', 'skill-packs');
    const available = join(dir, 'launch', 'k', 'available-skills.md');
    await mkdir(join(dir, 'launch', 'k'), { recursive: true });
    await writeFile(available, '## Skills you can load\nSTALE_SENTINEL\n');
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.applyClaudePacks.mockRejectedValue(new Error('disk full'));
    try {
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', link);
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
      expect(errors).toEqual(['[launcher] WARNING: skill packs not applied: disk full']);
      // PAN-5465 D-2: the fail-open re-points the link at the empty mount instead of removing it.
      expect(mocks.linkClaudeMount).toHaveBeenCalledWith(link, null);
      expect(await readFile(available, 'utf8')).toBe('');
      expect(process.exit).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies Codex packs after the skill-override block and clears them on failure', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(mocks.applyCodexPacks).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/ch', new Set(['sageox']));
    expect(mocks.writeCodexSkillOverrides.mock.invocationCallOrder[0]).toBeLessThan(mocks.applyCodexPacks.mock.invocationCallOrder[0] ?? 0);

    mocks.applyCodexPacks.mockRejectedValue(new Error('boom'));
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(errors).toEqual(['[launcher] WARNING: skill packs not applied: boom']);
    expect(mocks.writeCodexPackBlock).toHaveBeenCalledWith('/ch', null);
  });

  describe('--role (PAN-7457)', () => {
    const DENIED = [{ serverUrl: 'https://mcp.linear.app/*' }];

    it('adds the name-only skills and denied servers of a pipeline role; a skill turned off stays off', async () => {
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      mocks.resolveRoleLaunchSettings.mockResolvedValue({ nameOnly: ['docx', 'grilling'], deniedMcpServers: DENIED });
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--issue', 'PAN-1', '--role', 'work');
      expect(mocks.resolveRoleLaunchSettings).toHaveBeenCalledWith(
        { cwd: '/w', issueId: 'PAN-1', conversation: undefined }, 'work', ['grilling'],
      );
      expect(JSON.parse(stdout.join(''))).toEqual({
        skillOverrides: { grilling: 'off', docx: 'name-only' },
        deniedMcpServers: DENIED,
      });
      expect(errors).toEqual([]);
    });

    it.each([[[]], [['--role', 'strike']], [['--role', 'nonsense']]])('prints what it printed before with %j', async (args) => {
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', ...args);
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
      expect(mocks.resolveRoleLaunchSettings).not.toHaveBeenCalled();
    });

    it('warns once and prints the settings without the role when they cannot be resolved', async () => {
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      mocks.resolveRoleLaunchSettings.mockRejectedValue(new Error('no catalog'));
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--role', 'work');
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
      expect(errors).toEqual(['[launcher] WARNING: role launch settings not applied: no catalog']);
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('ignores the role for Codex', async () => {
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch', '--role', 'work');
      expect(mocks.writeCodexSkillOverrides).toHaveBeenCalledWith('/ch', ['grilling']);
      expect(mocks.resolveRoleLaunchSettings).not.toHaveBeenCalled();
    });
  });

  describe('--launch-record (PAN-6239)', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(tmpdir(), 'launch-record-cmd-'));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const readRecord = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

    it('records the hidden names, which ones Deft hid, and the mounted packs', async () => {
      const link = path.join(dir, 'launch', 'k', 'skill-packs');
      const record = path.join(dir, 'launch', 'k', 'launched-skills.json');
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      mocks.applyDeftForLaunch.mockResolvedValue({ hideSkills: ['deft-pointer'], deny: [], provenance: '', warnings: [] });
      mocks.applyClaudePacks.mockResolvedValue({ warnings: [], packs: { pstack: ['unslop'] } });
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', link, '--launch-record', record);
      expect(readRecord(record)).toMatchObject({
        version: 1,
        harness: 'claude-code',
        hidden: ['deft-pointer', 'grilling'],
        hiddenBy: { 'deft-pointer': 'deft' },
        packs: { pstack: ['unslop'] },
        pendingPacks: null,
      });
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off","deft-pointer":"off"}}\n');
    });

    it('leaves a name an override also hid out of hiddenBy', async () => {
      const record = path.join(dir, 'launch', 'k', 'launched-skills.json');
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['semgrep']);
      mocks.resolveSemgrepLaunchSettings.mockResolvedValue({ hideSkill: true, claudeHooks: null });
      await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch', '--launch-record', record);
      expect(readRecord(record)).toMatchObject({ hidden: ['semgrep'], hiddenBy: {} });
    });

    it('records packs {} when the packs step fails open', async () => {
      const link = path.join(dir, 'launch', 'k', 'skill-packs');
      const record = path.join(dir, 'launch', 'k', 'launched-skills.json');
      mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
      mocks.applyClaudePacks.mockRejectedValue(new Error('disk full'));
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', link, '--launch-record', record);
      expect(readRecord(record)).toMatchObject({ hidden: [], packs: {} });

      const codexRecord = path.join(dir, 'launch', 'c', 'launched-skills.json');
      mocks.applyCodexPacks.mockRejectedValue(new Error('boom'));
      mocks.resolveSemgrepLaunchSettings.mockResolvedValue({ hideSkill: true, claudeHooks: null });
      await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch', '--launch-record', codexRecord);
      expect(readRecord(codexRecord)).toMatchObject({ harness: 'codex', hidden: ['semgrep'], hiddenBy: { semgrep: 'semgrep' }, packs: {} });
    });

    it('warns and keeps stdout to the settings JSON when the record cannot be written', async () => {
      // A regular file where the launch dir should be makes mkdir fail.
      const blocker = path.join(dir, 'launch');
      fs.writeFileSync(blocker, 'not a dir');
      mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--launch-record', path.join(blocker, 'k', 'launched-skills.json'));
      expect(errors.some((line) => line.startsWith('[launcher] WARNING: launch record not written'))).toBe(true);
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
      expect(process.exit).not.toHaveBeenCalled();
    });
  });
});

describe('pan skills launch-settings: deft (PAN-3943)', () => {
  const deftResult = {
    hideSkills: ['deft-directive-glossary', 'grilling'],
    deny: ['Bash(deft:*)'],
    provenance: '[launcher] deft: pack master (eeeeeeeeeeee); project directive; kill switch',
    warnings: ['[launcher] WARNING: deft: something'],
  };

  it('merges hidden pointer skills and the deny list into the Claude settings JSON', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.launchMountsDeft.mockResolvedValue(true);
    mocks.applyDeftForLaunch.mockResolvedValue(deftResult);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--issue', 'PAN-1', '--plugin-link', '/k/launch/a/skill-packs');
    expect(mocks.applyDeftForLaunch).toHaveBeenCalledWith({ cwd: '/w', issueId: 'PAN-1' }, '/k/launch/a/deft.env', true);
    expect(JSON.parse(stdout.join(''))).toEqual({
      skillOverrides: { grilling: 'off', 'deft-directive-glossary': 'off' },
      permissions: { deny: ['Bash(deft:*)'] },
    });
    expect(errors).toEqual([deftResult.warnings[0], deftResult.provenance]);
  });

  it('runs no Deft step for a Claude launch without a plugin link', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w');
    expect(mocks.applyDeftForLaunch).not.toHaveBeenCalled();
    expect(stdout.join('')).toBe('');
  });

  it('fails open: warns, removes the env file, and still prints the settings JSON', async () => {
    const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'deft-fail-open-'));
    mkdirSync(join(dir, 'launch', 'a'), { recursive: true });
    const envFile = join(dir, 'launch', 'a', 'deft.env');
    writeFileSync(envFile, 'DEFT_DIRECTIVE_DISABLE=1\n');
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.applyDeftForLaunch.mockRejectedValue(new Error('git timed out'));
    try {
      await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', join(dir, 'launch', 'a', 'skill-packs'));
      expect(errors).toContain('[launcher] WARNING: deft integration not applied: git timed out');
      expect(existsSync(envFile)).toBe(false);
      expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
      expect(mocks.applyClaudePacks).toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hides pointer skills in the Codex override block and never passes a deny list', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.applyDeftForLaunch.mockResolvedValue(deftResult);
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(mocks.applyDeftForLaunch).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/ch/overdeck-deft.env', false);
    expect(mocks.writeCodexSkillOverrides).toHaveBeenCalledWith('/ch', ['grilling', 'deft-directive-glossary']);
  });
});

describe('pan skills launch-settings SageOx wiring (PAN-2444)', () => {
  const env = { OX_HOST_MANAGED: '1', OX_HOST_NETWORK: 'off' };
  const events = ['SessionStart', 'PreCompact', 'PostToolUse', 'Stop', 'SessionEnd', 'UserPromptSubmit'];
  const hooks = Object.fromEntries(events.map(event => [event, [{ matcher: '', hooks: [{ type: 'command', command: `ox agent hook ${event}` }] }]]));

  it('merges env and hooks into the settings JSON and mounts sageox when active', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    mocks.resolveSageoxLaunch.mockResolvedValue({ active: true, settings: { env, hooks }, warnings: [] });
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', '/tmp/none/skill-packs');
    expect(mocks.resolveSageoxLaunch).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, 'claude-code');
    const printed = stdout.join('');
    expect(printed.trimEnd().split('\n')).toHaveLength(1);
    const settings = JSON.parse(printed) as { env: Record<string, string>; hooks: Record<string, unknown> };
    expect(settings.env.OX_HOST_MANAGED).toBe('1');
    expect(Object.keys(settings.hooks)).toEqual(events);
    expect(mocks.applyClaudePacks).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/tmp/none/skill-packs', new Set());
  });

  it('prints the warning, adds no SageOx keys and excludes sageox when inactive', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue(['grilling']);
    mocks.resolveSageoxLaunch.mockResolvedValue({ active: false, warnings: ['[launcher] WARNING: SageOx not applied: probe failed'] });
    await run('launch-settings', '--harness', 'claude-code', '--cwd', '/w', '--plugin-link', '/tmp/none/skill-packs');
    expect(errors).toEqual(['[launcher] WARNING: SageOx not applied: probe failed']);
    expect(stdout.join('')).toBe('{"skillOverrides":{"grilling":"off"}}\n');
    expect(mocks.applyClaudePacks).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/tmp/none/skill-packs', new Set(['sageox']));
  });

  it('excludes sageox from Codex, prints the warning and removes the SageOx Codex hooks when inactive', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    mocks.resolveSageoxLaunch.mockResolvedValue({ active: false, warnings: ['[launcher] WARNING: SageOx not applied: probe failed'] });
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(mocks.resolveSageoxLaunch).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, 'codex');
    expect(errors).toEqual(['[launcher] WARNING: SageOx not applied: probe failed']);
    expect(mocks.applyCodexPacks).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/ch', new Set(['sageox']));
    expect(mocks.removeSageoxCodexHooks).toHaveBeenCalledWith('/ch');
    expect(mocks.writeSageoxCodexHooks).not.toHaveBeenCalled();
  });

  it('mounts sageox for Codex and writes its hooks after the skill block when active (PAN-4852 WI-17)', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    mocks.resolveSageoxLaunch.mockResolvedValue({ active: true, bin: '/p/bin/ox', settings: { env, hooks }, warnings: [] });
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(mocks.applyCodexPacks).toHaveBeenCalledWith({ cwd: '/w', issueId: undefined }, '/ch', new Set());
    expect(mocks.writeSageoxCodexHooks).toHaveBeenCalledWith('/ch', env, '/p/bin/ox');
    expect(mocks.writeCodexSkillOverrides.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.writeSageoxCodexHooks.mock.invocationCallOrder[0]!);
    expect(mocks.removeSageoxCodexHooks).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('fails open with one warning when the SageOx Codex hooks cannot be written', async () => {
    mocks.resolveLaunchDisabledSkills.mockResolvedValue([]);
    mocks.resolveSageoxLaunch.mockResolvedValue({ active: true, bin: '/p/bin/ox', settings: { env, hooks }, warnings: [] });
    mocks.writeSageoxCodexHooks.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    await run('launch-settings', '--harness', 'codex', '--cwd', '/w', '--codex-home', '/ch');
    expect(errors).toEqual(['[launcher] WARNING: SageOx hooks not applied: EACCES: permission denied']);
  });
});

describe('pan skills pack', () => {
  const COMMIT = 'c55ee46073ed'.padEnd(40, '0');
  const capabilities = {
    hooks: false, mcpServers: false, commands: false, agents: false, contextInjection: false, gitHooks: false,
    executables: ['skills/engineering/diagnosing-bugs/scripts/hitl-loop.template.sh'],
    projectMutatingSkills: ['setup-matt-pocock-skills'], requiresCli: [],
  };
  const preview = {
    id: 'mattpocock', url: 'https://github.com/mattpocock/skills', ref: 'v1.2.3', commit: COMMIT, adapter: 'claude-plugin',
    manifest: {
      skills: [
        { name: 'grilling', dir: 'skills/productivity/grilling', description: '', optIn: false },
        { name: 'setup-matt-pocock-skills', dir: 'skills/engineering/setup-matt-pocock-skills', description: '', optIn: true },
      ],
      capabilities, license: 'MIT', pluginName: 'mattpocock-skills',
    },
  };
  const addArgs = ['pack', 'add', 'mattpocock', 'https://github.com/mattpocock/skills', '--ref', 'v1.2.3'];
  let isTTY: boolean | undefined;

  beforeEach(() => {
    isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    mocks.addPack.mockImplementation(async (_input: unknown, confirm: (p: typeof preview) => Promise<boolean>) => {
      const written = await confirm(preview);
      if (written) mocks.writePackEntry();
      return { written, preview };
    });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
  });

  it('prints the preview and writes nothing without --yes on a non-TTY', async () => {
    await expect(run(...addArgs)).rejects.toThrow('exit 1');
    const out = logs.join('\n');
    expect(out).toContain('Pack mattpocock');
    expect(out).toContain('  Source       https://github.com/mattpocock/skills @ v1.2.3 (c55ee46)');
    expect(out).toContain('  Skills       2 (1 opt-in: setup-matt-pocock-skills)');
    expect(out).toContain('  Executables  skills/engineering/diagnosing-bugs/scripts/hitl-loop.template.sh');
    expect(out).toContain('  Not applied  executables (1), project-mutating skills (1)');
    expect(out).toContain('Not written: re-run with --yes to trust c55ee46.');
    expect(mocks.writePackEntry).not.toHaveBeenCalled();
  });

  it('trusts the commit with --yes and prints the enable hint', async () => {
    await run(...addArgs, '--yes');
    expect(mocks.addPack).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'mattpocock', url: 'https://github.com/mattpocock/skills', ref: 'v1.2.3', reservedIds: expect.arrayContaining(['pan-done']) }),
      expect.any(Function),
    );
    expect(mocks.writePackEntry).toHaveBeenCalledOnce();
    expect(logs.join('\n')).toContain('Turn it on with: pan skills set --pack mattpocock on');
  });

  it('adds sageox like any pack', async () => {
    await run('pack', 'add', 'sageox', 'https://github.com/eltmon/ox', '--ref', 'overdeck/host-managed', '--yes');
    expect(mocks.addPack).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sageox', url: 'https://github.com/eltmon/ox', ref: 'overdeck/host-managed' }),
      expect.any(Function),
    );
    expect(mocks.writePackEntry).toHaveBeenCalledOnce();
  });

  it('rejects an unknown adapter before any work', async () => {
    await expect(run(...addArgs, '--adapter', 'npm')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('--adapter must be plain, claude-plugin, deft-readonly, or gstack-runtime');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });

  it('truncates a non-runtime pack executables list after three', async () => {
    const many = { ...preview, manifest: { ...preview.manifest, capabilities: { ...capabilities, executables: ['a.sh', 'b.sh', 'c.sh', 'd.sh'] } } };
    mocks.addPack.mockImplementation(async (_input: unknown, confirm: (p: typeof many) => Promise<boolean>) => ({ written: await confirm(many), preview: many }));
    await expect(run(...addArgs)).rejects.toThrow('exit 1');
    const out = logs.join('\n');
    expect(out).toContain('  Executables  a.sh, b.sh, c.sh, …');
    expect(out).not.toContain('d.sh');
    expect(out).not.toContain('  Runs');
  });

  describe('gstack runtime pack (PAN-4727)', () => {
    const GSTACK_COMMIT = '541f9683'.padEnd(40, '0');
    const executables = ['bin/gstack-config', 'bin/gstack-paths', 'bin/gstack-skill-start', 'review/bin/x.sh', 'scripts/pack-render.sh'];
    const command = ['bash', 'setup', '--pack-root', `/h/.overdeck/packs/gstack/render/${GSTACK_COMMIT}`, '--pack-state-root', '/h/.overdeck/packs/gstack/state'];
    const gstackPreview = {
      id: 'gstack', url: 'https://github.com/eltmon/gstack', ref: 'main', commit: GSTACK_COMMIT, adapter: 'gstack-runtime',
      runtime: { command },
      manifest: {
        skills: [
          { name: 'codex', dir: 'codex', description: '', optIn: true },
          { name: 'review', dir: 'review', description: '', optIn: false },
        ],
        capabilities: { ...capabilities, hooks: true, executables, projectMutatingSkills: ['codex'], requiresCli: ['bun'], runtime: true },
        license: 'MIT', pluginName: null,
        excluded: [{ name: 'gstack-upgrade', reason: 'Runs git reset --hard on the install; Overdeck pins commits.' }, { name: 'qa', reason: 'Calls $B.' }],
      },
    };
    const gstackArgs = ['pack', 'add', 'gstack', 'https://github.com/eltmon/gstack', '--ref', 'main'];

    beforeEach(() => {
      mocks.addPack.mockImplementation(async (_input: unknown, confirm: (p: typeof gstackPreview) => Promise<boolean>) => {
        const written = await confirm(gstackPreview);
        if (written) mocks.writePackEntry();
        return { written, preview: gstackPreview };
      });
    });

    it('shows the render command, every executable, what is not mounted and bun', async () => {
      await expect(run(...gstackArgs)).rejects.toThrow('exit 1');
      const out = logs.join('\n');
      expect(out).toContain(`  Runs         ${command.join(' ')}`);
      expect(out).toContain('  Executables  5 files the mounted skills can run:');
      for (const file of executables) expect(out).toContain(`\n                ${file}`);
      expect(out).not.toContain('…');
      expect(out).toContain('  Not mounted  2: gstack-upgrade (Runs git reset --hard on the install; Overdeck pins commits.); qa (Calls $B.)');
      expect(out).toContain('  Requires     bun');
      expect(out).toContain('Trusting runs the command above once now; skills run the listed scripts when you invoke them.');
      expect(out).toContain('Not written: re-run with --yes to trust 541f968.');
      expect(mocks.writePackEntry).not.toHaveBeenCalled();
    });
  });

  it('accepts the deft-readonly adapter', async () => {
    await run(...addArgs, '--adapter', 'deft-readonly', '--yes');
    expect(mocks.addPack).toHaveBeenCalledWith(expect.objectContaining({ adapter: 'deft-readonly' }), expect.any(Function));
  });

  it('add pstack with no url or ref uses the known defaults', async () => {
    await run('pack', 'add', 'pstack', '--yes');
    expect(mocks.addPack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'pstack',
        url: 'https://github.com/eltmon/plugins',
        ref: 'ae5650febf4320793844c12c4adaa937f417f8da',
      }),
      expect.any(Function),
    );
  });

  it('add mattpocock without --ref exits 1 naming the missing ref', async () => {
    await expect(run('pack', 'add', 'mattpocock')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('pack mattpocock has no default ref; pass --ref <tag-or-branch>');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });

  it('add gstack without --ref exits 1 naming the missing ref (PAN-5540 knownPackSource)', async () => {
    await expect(run('pack', 'add', 'gstack')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('pack gstack has no default ref; pass --ref <tag-or-branch>');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });

  it('add of an unknown id without a url exits 1', async () => {
    await expect(run('pack', 'add', 'foo')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('pack foo has no default url');
    expect(mocks.addPack).not.toHaveBeenCalled();
  });

  it('prints a Root row for a plugin-root preview', async () => {
    mocks.addPack.mockImplementation(async (_input: unknown, confirm: (p: unknown) => Promise<boolean>) => {
      const rootPreview = { ...preview, id: 'pstack', pluginRoot: 'harness/pstack/claude-code' };
      const written = await confirm(rootPreview);
      return { written, preview: rootPreview };
    });
    await run('pack', 'add', 'pstack', '--yes');
    expect(logs.join('\n')).toContain('  Root         harness/pstack/claude-code');
  });

  it('prints no Root row for a repo-root preview', async () => {
    await expect(run(...addArgs)).rejects.toThrow('exit 1');
    expect(logs.join('\n')).not.toContain('Root');
  });

  it('lists packs as JSON offline without an update check', async () => {
    mocks.listPackCatalog.mockResolvedValue([
      { id: 'mattpocock', url: preview.url, ref: 'v1.2.3', commit: COMMIT, adapter: 'claude-plugin', cached: true, manifest: preview.manifest },
    ]);
    await run('pack', 'list', '--json', '--offline');
    expect(JSON.parse(logs.join('\n'))).toEqual([{
      id: 'mattpocock', url: preview.url, ref: 'v1.2.3', commit: COMMIT, adapter: 'claude-plugin', cached: true,
      path: `/h/.overdeck/packs/mattpocock/${COMMIT}`, license: 'MIT', skills: 2, notApplied: ['executables (1)', 'project-mutating skills (1)'],
    }]);
    expect(mocks.packUpdateAvailable).not.toHaveBeenCalled();
  });

  it('includes updateAvailable when online', async () => {
    mocks.listPackCatalog.mockResolvedValue([
      { id: 'mattpocock', url: preview.url, ref: 'main', commit: COMMIT, adapter: 'claude-plugin', cached: false, manifest: null },
    ]);
    mocks.packUpdateAvailable.mockResolvedValue('f'.repeat(40));
    await run('pack', 'list', '--json');
    expect(JSON.parse(logs.join('\n'))[0]).toMatchObject({ cached: false, path: null, skills: 0, updateAvailable: 'f'.repeat(40) });
  });

  it('gives the directory of a cached pack in the JSON rows (PAN-7837)', async () => {
    mocks.listPackCatalog.mockResolvedValue([
      { id: 'stitch', url: 'https://example.com/s', ref: 'main', commit: COMMIT, adapter: 'plain', cached: true, manifest: null },
    ]);
    mocks.listPacks.mockResolvedValue([]);
    await run('pack', 'list', 'stitch', '--json', '--offline');
    expect(JSON.parse(logs.join('\n'))).toMatchObject([{ id: 'stitch', path: `/h/.overdeck/packs/stitch/${COMMIT}` }]);
  });

  it('prints the known packs not added and the group add command when no packs are registered (PAN-5540)', async () => {
    mocks.listPackCatalog.mockResolvedValue([]);
    mocks.listPacks.mockResolvedValue([]);
    await run('pack', 'list', '--offline');
    expect(logs[0]).toBe('No skill packs added.');
    expect(logs.join('\n')).not.toContain('--ref v1.2.3');
    expect(logs).toContain(`Known packs not added (${Object.keys(KNOWN_PACKS).length})`);
    expect(logs.some(line => /^remotion +pan skills pack add remotion$/.test(line))).toBe(true);
    expect(logs.some(line => /^gstack +pan skills pack add gstack --ref <ref>$/.test(line))).toBe(true);
    // PAN-5464: the groups still list, so `--group video` is discoverable before any pack is added.
    expect(logs).toContain('video  remotion, hyperframes, openmontage, video-use  (built-in)');
    expect(logs).toContain('  not added: remotion, hyperframes, openmontage, video-use; run pan skills pack add --group video');
  });

  it('searches the packs by an everyday name and says when a tool has no pack (PAN-7837)', async () => {
    mocks.listPackCatalog.mockResolvedValue([]);
    mocks.listPacks.mockResolvedValue([]);
    await run('pack', 'list', 'framer', '--offline');
    expect(logs).toContain('No added skill pack matches framer.');
    expect(logs).toContain('Known packs not added (1)');
    expect(logs).toContain('motion  pan skills pack add motion');
    logs.length = 0;
    await run('pack', 'list', 'tailwindcss', '--offline');
    expect(logs.join('\n')).toContain('No Tailwind pack yet.');
    expect(logs.join('\n')).not.toContain('Known packs not added');
  });

  it('prints a Groups section after the pack rows (PAN-5464)', async () => {
    mocks.listPackCatalog.mockResolvedValue([
      { id: 'mattpocock', url: preview.url, ref: 'v1.2.3', commit: COMMIT, adapter: 'claude-plugin', cached: true, manifest: preview.manifest },
    ]);
    mocks.listPacks.mockResolvedValue([{ id: 'mattpocock' }, ...VIDEO.map(id => ({ id }))]);
    mocks.listPackGroups.mockResolvedValue([
      { name: 'animation', packs: ['remotion'], source: 'config' },
      { name: 'video', packs: VIDEO, source: 'built-in' },
    ]);
    await run('pack', 'list', '--offline');
    const out = logs.join('\n');
    expect(out.indexOf('Groups')).toBeGreaterThan(out.indexOf('mattpocock'));
    expect(logs).toContain('video  remotion, hyperframes, openmontage, video-use  (built-in)');
    expect(logs).toContain('animation  remotion  (config)');
    // Every group member is added, so no group prints a not-added line; the other known packs still list.
    expect(out).not.toContain('not added:');
    expect(out).toContain('Known packs not added (');
    expect(out).not.toMatch(/^mattpocock +pan skills pack add/m);
  });

  it('reports an up-to-date pack without asking', async () => {
    mocks.updatePack.mockResolvedValue({ written: false, preview });
    await run('pack', 'update', 'mattpocock');
    expect(logs.join('\n')).toContain('mattpocock is up to date at v1.2.3 (c55ee46).');
  });

  it('removes a pack and reports inert lower-level toggles', async () => {
    mocks.removePack.mockResolvedValue({ removed: true });
    mocks.removePackFromMounts.mockResolvedValue({ removedMounts: [], removedLinks: [], removedCodexCaches: [], failures: [] });
    mocks.listLowerLevelPackOverrides.mockResolvedValue({ mattpocock: { projects: ['tst'], issues: ['TST-1'] } });
    await run('pack', 'remove', 'mattpocock');
    expect(logs.join('\n')).toContain('2 project or issue toggle(s) for mattpocock remain');
    expect(logs.join('\n')).not.toContain('kept SageOx link files');
  });

  it('names the kept SageOx binding store after removing sageox (PAN-4852 AD-10)', async () => {
    mocks.removePack.mockResolvedValue({ removed: true, keptBindings: '/home/x/.overdeck/packs/sageox/bindings' });
    mocks.removePackFromMounts.mockResolvedValue({ removedMounts: [], removedLinks: [], removedCodexCaches: [], failures: [] });
    mocks.listLowerLevelPackOverrides.mockResolvedValue({});
    await run('pack', 'remove', 'sageox');
    expect(logs.join('\n')).toContain(
      "kept SageOx link files in /home/x/.overdeck/packs/sageox/bindings/ (delete them by hand to forget every project's SageOx link)",
    );
  });

  it('names project .gstack dirs for a gstack fork registered under another id, and not for other packs', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'gstack-remove-fork-'));
    try {
      fs.mkdirSync(path.join(root, '.gstack'), { recursive: true });
      mocks.listProjectsAsync.mockResolvedValue([{ key: 'tst', config: { name: 'Test', path: root } }]);
      mocks.removePack.mockResolvedValue({ removed: true });
      mocks.removePackFromMounts.mockResolvedValue({ removedMounts: [], removedLinks: [], removedCodexCaches: [], failures: [] });
      mocks.listLowerLevelPackOverrides.mockResolvedValue({});
      mocks.getPack.mockResolvedValue({ id: 'mygstack', url: 'u', ref: 'main', commit: 'c'.repeat(40), adapter: 'gstack-runtime' });
      await run('pack', 'remove', 'mygstack');
      expect(logs.join('\n')).toContain(`Project files gstack skills wrote (not removed): ${path.join(root, '.gstack')}`);
      logs.length = 0;
      mocks.getPack.mockResolvedValue({ id: 'mattpocock', url: 'u', ref: 'v1', commit: 'c'.repeat(40) });
      await run('pack', 'remove', 'mattpocock');
      expect(logs.join('\n')).not.toContain('Project files gstack skills wrote');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes gstack mounts and Codex caches and names project .gstack dirs without deleting them (PAN-4727)', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'gstack-remove-'));
    try {
      fs.mkdirSync(path.join(root, '.gstack', 'tmp'), { recursive: true });
      mocks.listProjectsAsync.mockResolvedValue([{ key: 'tst', config: { name: 'Test', path: root } }]);
      mocks.removePack.mockResolvedValue({ removed: true });
      mocks.removePackFromMounts.mockResolvedValue({ removedMounts: ['/m/1', '/m/2'], removedLinks: ['/l/1'], removedCodexCaches: ['/c/1'], failures: [] });
      mocks.listLowerLevelPackOverrides.mockResolvedValue({});
      mocks.getPack.mockResolvedValue({ id: 'gstack', url: 'https://github.com/eltmon/gstack', ref: 'main', commit: 'c'.repeat(40) });
      await run('pack', 'remove', 'gstack');
      expect(mocks.removePackFromMounts).toHaveBeenCalledWith('gstack');
      const out = logs.join('\n');
      expect(out).toContain('Removed pack gstack, its cache, 2 mount(s) and 1 Codex cache(s).');
      const dir = path.join(root, '.gstack');
      expect(out).toContain(`Project files gstack skills wrote (not removed): ${dir}  — remove with: rm -rf ${dir}`);
      expect(out).not.toContain('.gstack-worktrees');
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('syncs every registered pack and fails when one fails', async () => {
    mocks.listPacks.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    mocks.syncPack.mockImplementation(async (id: string) => {
      if (id === 'b') throw new mocks.PackSourceError('git', 'pack b: unreachable');
      return { commit: COMMIT, dir: '/x' };
    });
    await expect(run('pack', 'sync')).rejects.toThrow('exit 1');
    expect(logs).toEqual(['a: cached c55ee46']);
    expect(errors.join('\n')).toContain('pack b: unreachable');
  });

  it('aborts before removing anything when the registry cannot be read', async () => {
    mocks.readPackRegistry.mockResolvedValue({ readable: false, packs: new Map() });
    await expect(run('pack', 'gc')).rejects.toThrow('exit 1');
    expect(mocks.gcMounts).not.toHaveBeenCalled();
    expect(mocks.gcPackRenders).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('Nothing removed: the global config.yaml could not be read or parsed');
  });

  it('reports sweep failures after removing a pack and exits 1', async () => {
    mocks.removePack.mockResolvedValue({ removed: true });
    mocks.getPack.mockResolvedValue({ id: 'mattpocock', url: 'u', ref: 'v1', commit: 'c'.repeat(40) });
    mocks.removePackFromMounts.mockResolvedValue({
      removedMounts: ['/m/1'], removedLinks: [], removedCodexCaches: [], failures: ['/m/2: EACCES: permission denied'],
    });
    mocks.listLowerLevelPackOverrides.mockResolvedValue({});
    await expect(run('pack', 'remove', 'mattpocock')).rejects.toThrow('exit 1');
    expect(logs.join('\n')).toContain('Removed pack mattpocock, its cache, 1 mount(s) and 0 Codex cache(s).');
    expect(errors.join('\n')).toContain('Not removed: /m/2: EACCES: permission denied');
    expect(errors.join('\n')).toContain('Run pan skills pack remove mattpocock again to retry.');
  });

  it('collects garbage with the default age', async () => {
    mocks.gcMounts.mockResolvedValue({ removedMounts: ['/m/1'], removedLinks: [], referencedMounts: ['/m/live'] });
    mocks.renderRootsUsedBy.mockResolvedValue(new Set(['/h/.overdeck/packs/gstack/render/old']));
    mocks.readPackRegistry.mockResolvedValue({ readable: true, packs: new Map([['gstack', COMMIT]]) });
    mocks.gcPackRenders.mockResolvedValue({ removedRenders: ['/r/1', '/r/2'], removedStates: ['/s/1'] });
    await run('pack', 'gc');
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
    expect(mocks.gcMounts).toHaveBeenCalledWith({ maxAgeMs });
    expect(mocks.gcPackRenders).toHaveBeenCalledWith({
      packsHome: '/h/.overdeck/packs',
      registered: new Map([['gstack', COMMIT]]),
      registryReadable: true,
      maxAgeMs,
      keep: new Set(['/h/.overdeck/packs/gstack/render/old']),
    });
    expect(mocks.renderRootsUsedBy).toHaveBeenCalledWith(['/m/live']);
    expect(logs.join('\n')).toContain(
      'Removed 1 mount(s), 0 dangling launch link(s), 2 stale render(s) and 1 orphaned pack state dir(s).',
    );
  });
});

describe('pan skills deft (PAN-3943)', () => {
  const DIRECTIVE_FILES: Record<string, string> = {
    'AGENTS.md': '# Agents\n\n<!-- deft:managed-section v3 -->\nDeft rules.\n',
    'package.json': JSON.stringify({ name: 'app', devDependencies: { '@deftai/directive': '^0.119.10' } }),
    '.claude/skills/deft-directive-glossary/SKILL.md': '---\nname: deft-directive-glossary\n---\n',
  };
  let root: string;
  let isTTY: boolean | undefined;

  function fixture(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'deft-cli-'));
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    return dir;
  }

  function treeHash(dir: string): string {
    const hash = createHash('sha256');
    const walk = (rel: string): void => {
      for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
        const file = path.join(rel, name);
        if (fs.statSync(path.join(dir, file)).isDirectory()) walk(file);
        else hash.update(file).update('\0').update(fs.readFileSync(path.join(dir, file))).update('\0');
      }
    };
    walk('');
    return hash.digest('hex');
  }

  function useProject(files: Record<string, string>): void {
    root = fixture(files);
    mocks.listProjectsAsync.mockResolvedValue([{ key: 'tst', config: { name: 'Test', path: root } }]);
  }

  async function runUnchanged(...args: string[]): Promise<void> {
    const before = treeHash(root);
    try {
      await run(...args);
    } finally {
      expect(treeHash(root)).toBe(before);
    }
  }

  beforeEach(() => {
    isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    mocks.listSkillCatalog.mockResolvedValue([{ name: 'pan-swarm', description: '' }, { name: 'grilling', description: '' }]);
    mocks.listPacks.mockResolvedValue([]);
    mocks.readDeftIntegration.mockResolvedValue(null);
    mocks.enableDeftManaged.mockResolvedValue(undefined);
    mocks.resolveProjectKeyForCwdAsync.mockResolvedValue(null);
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses a project that is not a Directive project and writes nothing', async () => {
    useProject({ 'README.md': '# app\n' });
    await expect(runUnchanged('deft', 'enable', '--project', 'tst', '--yes')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('tst is not a Directive project; Overdeck never runs directive init');
    expect(mocks.enableDeftManaged).not.toHaveBeenCalled();
  });

  it('writes nothing without --yes on a non-TTY', async () => {
    useProject(DIRECTIVE_FILES);
    await expect(runUnchanged('deft', 'enable', '--project', 'tst')).rejects.toThrow('exit 1');
    expect(logs.join('\n')).toMatch(/Not written: re-run with --yes to accept plan [0-9a-f]{12}\./);
    expect(mocks.enableDeftManaged).not.toHaveBeenCalled();
  });

  it('stores the digest of the printed plan with --yes', async () => {
    useProject(DIRECTIVE_FILES);
    await runUnchanged('deft', 'enable', '--project', 'tst', '--yes');
    const printed = logs[0] ?? '';
    expect(printed).toContain('Directive project: yes');
    const digest = createHash('sha256').update(`${printed}\n`).digest('hex');
    expect(mocks.enableDeftManaged).toHaveBeenCalledWith('tst', digest);
    expect(logs.at(-1)).toBe(`Managed mode on for tst (plan ${digest.slice(0, 12)}); applies at next launch.`);
  });

  it('disables managed mode and reports when it was not on', async () => {
    useProject(DIRECTIVE_FILES);
    mocks.disableDeftManaged.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await runUnchanged('deft', 'disable', '--project', 'tst');
    await runUnchanged('deft', 'disable', '--project', 'tst');
    expect(mocks.disableDeftManaged).toHaveBeenCalledWith('tst');
    expect(logs).toEqual(['Managed mode off for tst; project files untouched.', 'Managed mode was not on for tst.']);
  });

  it('prints status as JSON with the pointer skills and report rows', async () => {
    useProject(DIRECTIVE_FILES);
    mocks.listPacks.mockResolvedValue([
      { id: 'deft', url: 'https://github.com/eltmon/directive', ref: 'master', commit: 'f'.repeat(40), adapter: 'deft-readonly' },
    ]);
    await runUnchanged('deft', 'status', '--project', 'tst', '--json');
    const status = JSON.parse(logs.join('\n'));
    expect(status.detection.pointerSkills).toEqual(['deft-directive-glossary']);
    expect(status.pack).toMatchObject({ id: 'deft', ref: 'master' });
    expect(status.skillMap.mounted).toEqual(['cost', 'debug', 'design-critique', 'gh-arch', 'glossary', 'probe', 'write-skill']);
    expect(status.managed).toBeNull();
    expect(status.report.rows).toHaveLength(11);
    expect(status.report.skillOverlaps).toContainEqual({ deft: 'swarm', overdeck: 'pan-swarm' });
  });

  it('prints the add command in human status when the pack is not registered', async () => {
    useProject(DIRECTIVE_FILES);
    mocks.readDeftIntegration.mockResolvedValue({ mode: 'managed', plan_digest: 'a'.repeat(64), enabled_at: '2026-09-29T00:00:00.000Z' });
    await runUnchanged('deft', 'status', '--project', 'tst');
    const out = logs.join('\n');
    expect(out).toContain('not registered — pan skills pack add deft https://github.com/eltmon/directive --ref <ref>');
    expect(out).toContain('managed since 2026-09-29T00:00:00.000Z');
    expect(out).toContain('Notes:');
  });
});

describe('pan skills pack sageox (PAN-2444)', () => {
  beforeEach(() => {
    mocks.listSageoxUploads.mockResolvedValue([{ projectKey: 'oss', upload: true }, { projectKey: 'work', upload: false }]);
    mocks.getPack.mockResolvedValue({ id: 'sageox', url: 'https://github.com/eltmon/ox', ref: 'overdeck/host-managed', commit: 'c'.repeat(40) });
    mocks.loadSkillOverrideLayers.mockImplementation(async ({ projectKey }: { projectKey: string }) => ({
      global: {},
      packs: { global: {}, project: projectKey === 'oss' ? { sageox: true } : {} },
    }));
    // oss has a binding in the store; work has none (PAN-4852 AD-26).
    mocks.readSageoxLinkState.mockImplementation(async (projectKey: string) => (projectKey === 'oss' ? 'held' : 'none'));
  });

  it('reports pack, upload and link state per project as JSON', async () => {
    await run('pack', 'sageox', 'status', '--json');
    expect(JSON.parse(logs.join('\n'))).toEqual({
      registered: true,
      projects: [
        { project: 'oss', pack: 'on', packSource: 'project', upload: true, link: 'held' },
        { project: 'work', pack: 'off', packSource: 'default', upload: false, link: 'none' },
      ],
    });
    expect(mocks.readSageoxLinkState).toHaveBeenCalledWith('oss');
    expect(mocks.readSageoxLinkState).toHaveBeenCalledWith('work');
  });

  it('shows the link column in the table (PAN-4852 AD-26)', async () => {
    mocks.readSageoxLinkState.mockResolvedValue('committed');
    await run('pack', 'sageox', 'status');
    expect(logs.join('\n')).toMatch(/PROJECT\s+PACK\s+SOURCE\s+UPLOAD\s+LINK/);
    expect(logs.join('\n')).toMatch(/oss\s+on\s+project\s+enabled\s+committed/);
  });

  it('filters status to one project and rejects an unknown one', async () => {
    await run('pack', 'sageox', 'status', '--project', 'work');
    expect(logs.join('\n')).toMatch(/work\s+off\s+default\s+disabled\s+none/);
    expect(logs.join('\n')).not.toContain('oss');
    await expect(run('pack', 'sageox', 'status', '--project', 'nope')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('unknown project: nope');
  });

  it('hints how to add the pack when it is not registered', async () => {
    mocks.getPack.mockResolvedValue(null);
    await run('pack', 'sageox', 'status');
    expect(logs.join('\n')).toContain('The sageox pack is not registered. Add it with: pan skills pack add sageox');
    expect(logs.join('\n')).not.toContain('--ref <ref>');
  });

  it('turns uploads on for a project and says what leaves the machine', async () => {
    mocks.setSageoxUpload.mockResolvedValue({ changed: true });
    await run('pack', 'sageox', 'upload', 'on', '--project', 'oss');
    expect(mocks.setSageoxUpload).toHaveBeenCalledWith('oss', true);
    expect(logs.join('\n')).toContain('sageox upload: enabled for project oss');
    expect(logs.join('\n')).toContain('uploaded to the SageOx cloud ledger');
  });

  it('turns uploads off and reports an unchanged value', async () => {
    mocks.setSageoxUpload.mockResolvedValue({ changed: false });
    await run('pack', 'sageox', 'upload', 'off', '--project', 'oss');
    expect(mocks.setSageoxUpload).toHaveBeenCalledWith('oss', false);
    expect(logs.join('\n')).toContain('sageox upload: disabled for project oss (unchanged)');
  });

  it('rejects a bad state and an unknown project', async () => {
    await expect(run('pack', 'sageox', 'upload', 'maybe', '--project', 'oss')).rejects.toThrow('exit 1');
    expect(mocks.setSageoxUpload).not.toHaveBeenCalled();
    mocks.setSageoxUpload.mockRejectedValue(new mocks.SageoxConfigError('unknown project: nope'));
    await expect(run('pack', 'sageox', 'upload', 'on', '--project', 'nope')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('unknown project: nope');
  });
});
