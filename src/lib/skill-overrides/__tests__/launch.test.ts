import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadSkillOverrideLayers, listPackCatalog, overdeckHome, getSupervisedConversationByTmuxSession, readIssuePipeline } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-launch-home-'));
  process.env.OVERDECK_HOME = home;
  return {
    loadSkillOverrideLayers: vi.fn(),
    listPackCatalog: vi.fn(),
    overdeckHome: home,
    getSupervisedConversationByTmuxSession: vi.fn(),
    readIssuePipeline: vi.fn(async () => 'overdeck'),
  };
});

vi.mock('../store.js', () => ({ loadSkillOverrideLayers }));
vi.mock('../catalog.js', () => ({ listPackCatalog }));
vi.mock('../../deft/issue-pipeline.js', () => ({ readIssuePipeline }));
vi.mock('../../overdeck/conversations.js', () => ({ getSupervisedConversationByTmuxSession }));
vi.mock('../../projects.js', () => ({ resolveProjectKeyForCwdAsync: vi.fn(async () => 'proj') }));
const { resolveSageoxLaunch } = vi.hoisted(() => ({ resolveSageoxLaunch: vi.fn() }));
vi.mock('../../sageox/launch.js', () => ({ SAGEOX_PACK_ID: 'sageox', resolveSageoxLaunch }));
// PAN-5464: a fixture known pack with a mount transform and a root skill.
vi.mock('../../skill-packs/adapters.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../skill-packs/adapters.js')>();
  const vidpack = { id: 'vidpack', adapter: 'plain' as const, mountTransform: 'video-use' as const };
  return { ...actual, KNOWN_PACKS: { ...actual.KNOWN_PACKS, vidpack } };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile), spawn: vi.fn(actual.spawn) };
});

import { emptyMountPluginsDir } from '../../skill-packs/mount.js';
import { packExtractDir, packRenderDir, writePackEntry } from '../../skill-packs/sources.js';
import {
  applyClaudePacks,
  applyCodexPacks,
  CODEX_SKILL_BLOCK_BEGIN,
  CODEX_SKILL_BLOCK_END,
  claudeSkillSettingsJson,
  launchPackExclude,
  resolveLaunchDisabledSkills,
  resolveLaunchPackSelection,
  writeCodexSkillOverrides,
} from '../launch.js';
import { DEFT_CLI_DENY } from '../../deft/launch.js';
import {
  claudeSkillOverrideLaunch,
  claudeSkillPluginDirArg,
  claudeSkillSettingsArg,
  codexSkillOverrideLines,
  deftEnvReadLine,
  launcherSkillOverrideLines,
} from '../launcher-lines.js';

describe('claudeSkillSettingsJson', () => {
  it('maps every disabled skill to off', () => {
    expect(JSON.parse(claudeSkillSettingsJson(['grilling', 'domain-modeling'])))
      .toEqual({ skillOverrides: { grilling: 'off', 'domain-modeling': 'off' } });
  });

  it('returns an empty string when nothing is disabled', () => {
    expect(claudeSkillSettingsJson([])).toBe('');
    expect(claudeSkillSettingsJson([], { deny: [] })).toBe('');
  });

  it('adds permissions.deny for the Deft CLI list as one JSON object (PAN-3943)', () => {
    const json = claudeSkillSettingsJson([], { deny: DEFT_CLI_DENY });
    expect(JSON.parse(json)).toEqual({ permissions: { deny: [...DEFT_CLI_DENY] } });
    expect(JSON.parse(claudeSkillSettingsJson(['grilling'], { deny: ['Bash(deft:*)'] }))).toEqual({
      skillOverrides: { grilling: 'off' },
      permissions: { deny: ['Bash(deft:*)'] },
    });
    // The launcher's stdout guard keeps only '' or one `{…}` object.
    const guard = execFileSync('bash', ['-c', `case "$1" in ''|'{'*'}') echo keep ;; *) echo drop ;; esac`, '_', json], {
      encoding: 'utf8',
    });
    expect(guard).toBe('keep\n');
  });

  it('merges SageOx env and hooks into one single-line object (PAN-2444)', () => {
    const hooks = { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'if command -v ox >/dev/null 2>&1; then OX_HOST_MANAGED=1 ox agent hook Stop; fi' }] }] };
    const json = claudeSkillSettingsJson(['grilling'], { env: { OX_HOST_MANAGED: '1' }, hooks });
    expect(json).not.toContain('\n');
    expect(JSON.parse(json)).toEqual({ skillOverrides: { grilling: 'off' }, env: { OX_HOST_MANAGED: '1' }, hooks });
    expect(JSON.parse(claudeSkillSettingsJson([], { env: { OX_HOST_MANAGED: '1' }, hooks }))).toEqual({ env: { OX_HOST_MANAGED: '1' }, hooks });
    expect(claudeSkillSettingsJson([], { env: {}, hooks: {} })).toBe('');
  });

  it('carries SageOx env and the Deft deny list together (PAN-2444 + PAN-3943)', () => {
    const json = claudeSkillSettingsJson([], { env: { OX_HOST_MANAGED: '1' }, deny: ['Bash(deft:*)'] });
    expect(json).not.toContain('\n');
    expect(JSON.parse(json)).toEqual({ env: { OX_HOST_MANAGED: '1' }, permissions: { deny: ['Bash(deft:*)'] } });
  });

  it('always switches the argument rewriting on again on Windows (PAN-8132)', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      expect(JSON.parse(claudeSkillSettingsJson([]))).toEqual({ env: { MSYS2_ARG_CONV_EXCL: '' } });
      expect(JSON.parse(claudeSkillSettingsJson(['grilling'], { env: { OX_HOST_MANAGED: '1' } }))).toEqual({
        skillOverrides: { grilling: 'off' },
        env: { OX_HOST_MANAGED: '1', MSYS2_ARG_CONV_EXCL: '' },
      });
    } finally {
      platform.mockRestore();
    }
  });
});

describe('writeCodexSkillOverrides', () => {
  let codexHome: string;
  const configPath = () => join(codexHome, 'config.toml');

  beforeEach(async () => {
    codexHome = await mkdtemp(join(tmpdir(), 'codex-skill-home-'));
    await writeFile(configPath(), '# Overdeck-managed Codex config\napproval_policy = "never"\n\n[notice]\nhide_rate_limit_model_nudge = true\n');
  });

  afterEach(async () => {
    await rm(codexHome, { recursive: true, force: true });
  });

  it('appends a marked block after the existing config', async () => {
    await writeCodexSkillOverrides(codexHome, ['grilling']);
    const text = await readFile(configPath(), 'utf8');
    expect(text).toContain('approval_policy = "never"');
    expect(text.endsWith(
      `${CODEX_SKILL_BLOCK_BEGIN}\n[[skills.config]]\nname = "grilling"\nenabled = false\n${CODEX_SKILL_BLOCK_END}\n`,
    )).toBe(true);
    expect((await stat(configPath())).mode & 0o777).toBe(0o600);
  });

  it('replaces the block in place with a different list and is idempotent', async () => {
    await writeCodexSkillOverrides(codexHome, ['grilling']);
    await writeCodexSkillOverrides(codexHome, ['codebase-design', 'domain-modeling']);
    const once = await readFile(configPath(), 'utf8');
    await writeCodexSkillOverrides(codexHome, ['codebase-design', 'domain-modeling']);
    const twice = await readFile(configPath(), 'utf8');

    expect(twice).toBe(once);
    expect(once.split(CODEX_SKILL_BLOCK_BEGIN)).toHaveLength(2);
    expect(once).not.toContain('"grilling"');
    expect(once).toContain('name = "codebase-design"');
    expect(once).toContain('name = "domain-modeling"');
  });

  it('removes the block when the list becomes empty', async () => {
    const original = await readFile(configPath(), 'utf8');
    await writeCodexSkillOverrides(codexHome, ['grilling']);
    await writeCodexSkillOverrides(codexHome, []);
    expect(await readFile(configPath(), 'utf8')).toBe(original);
  });

  it('creates config.toml when it is missing and escapes TOML strings', async () => {
    await rm(configPath());
    await writeCodexSkillOverrides(codexHome, ['we"ird\\name']);
    expect(await readFile(configPath(), 'utf8')).toContain('name = "we\\"ird\\\\name"');
  });
});

describe('resolveLaunchDisabledSkills', () => {
  beforeEach(() => {
    loadSkillOverrideLayers.mockReset();
    loadSkillOverrideLayers.mockResolvedValue({ global: { grilling: false, 'pan-done': false }, issue: { zeta: false } });
  });

  it('derives the issue from a workspace cwd and returns the disabled names', async () => {
    const disabled = await resolveLaunchDisabledSkills({ cwd: '/repo/workspaces/feature-pan-1' });
    expect(loadSkillOverrideLayers).toHaveBeenCalledWith({ projectKey: 'proj', issueId: 'PAN-1' });
    expect(disabled).toEqual(['grilling', 'zeta']);
  });

  it('prefers an explicit issue id', async () => {
    await resolveLaunchDisabledSkills({ cwd: '/repo/workspaces/feature-pan-1', issueId: 'PAN-7' });
    expect(loadSkillOverrideLayers).toHaveBeenCalledWith({ projectKey: 'proj', issueId: 'PAN-7' });
  });
});

describe('resolveLaunchDisabledSkills conversation layer (PAN-4486)', () => {
  beforeEach(() => {
    loadSkillOverrideLayers.mockReset();
    loadSkillOverrideLayers.mockResolvedValue({ global: { zeta: false }, issue: { codebase: true } });
    getSupervisedConversationByTmuxSession.mockReset();
  });

  it('applies the conversation row skill map as the narrowest layer', async () => {
    getSupervisedConversationByTmuxSession.mockReturnValue({ skillOverrides: { grilling: false, codebase: false } });
    const disabled = await resolveLaunchDisabledSkills({ cwd: '/repo', conversation: 'conv-x' });
    expect(getSupervisedConversationByTmuxSession).toHaveBeenCalledWith('conv-x');
    expect(disabled).toEqual(['codebase', 'grilling', 'zeta']);
  });

  it('reads no row without a conversation', async () => {
    expect(await resolveLaunchDisabledSkills({ cwd: '/repo' })).toEqual(['zeta']);
    expect(getSupervisedConversationByTmuxSession).not.toHaveBeenCalled();
  });

  it('fails open with one warning when the row cannot be read', async () => {
    getSupervisedConversationByTmuxSession.mockImplementation(() => { throw new Error('db locked'); });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await resolveLaunchDisabledSkills({ cwd: '/repo', conversation: 'conv-x' })).toEqual(['zeta']);
      expect(stderr).toHaveBeenCalledWith('[launcher] WARNING: conversation skill overrides not applied\n');
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('launchPackExclude (PAN-5465 D-7)', () => {
  beforeEach(() => {
    resolveSageoxLaunch.mockReset();
  });

  it('excludes the sageox pack when SageOx wiring is off', async () => {
    const sageox = { active: false, warnings: ['[launcher] WARNING: SageOx not applied: no link'] };
    resolveSageoxLaunch.mockResolvedValue(sageox);
    const ctx = { cwd: '/repo', conversation: 'conv-x' };
    const result = await launchPackExclude(ctx, 'claude-code');
    expect([...result.exclude]).toEqual(['sageox']);
    expect(result.sageox).toBe(sageox);
    expect(resolveSageoxLaunch).toHaveBeenCalledWith(ctx, 'claude-code');
  });

  it('excludes nothing when SageOx wiring is active', async () => {
    resolveSageoxLaunch.mockResolvedValue({ active: true, bin: '/ox', warnings: [] });
    const result = await launchPackExclude({ cwd: '/repo' }, 'codex');
    expect([...result.exclude]).toEqual([]);
    expect(resolveSageoxLaunch).toHaveBeenCalledWith({ cwd: '/repo' }, 'codex');
  });
});

describe('launcherSkillOverrideLines', () => {
  it('quotes a working dir with a space and omits --issue when none', () => {
    const [line] = launcherSkillOverrideLines({ harness: 'claude-code', workingDir: '/tmp/my project' });
    expect(line).toContain(`--cwd '/tmp/my project'`);
    expect(line).not.toContain('--issue');
    expect(line).toContain('PAN_SKILL_SETTINGS=');
  });

  it('passes --conversation when given (PAN-4486)', () => {
    const [line] = launcherSkillOverrideLines({ harness: 'claude-code', workingDir: '/w', conversation: 'conv-abc' });
    expect(line).toContain(`--conversation 'conv-abc'`);
  });

  it('empties the available-skills file, passes --issue and the codex home for codex, then reads the Deft env file', () => {
    const [reset, line, deft] = launcherSkillOverrideLines({ harness: 'codex', workingDir: '/w', issueId: 'PAN-1' });
    expect(reset).toBe(`{ : > "$CODEX_HOME/overdeck-available-skills.md"; } 2>/dev/null || true`);
    expect(line).toBe(
      `pan skills launch-settings --harness codex --cwd '/w' --issue 'PAN-1' --codex-home "$CODEX_HOME" || echo "[launcher] WARNING: skill overrides not applied" >&2`,
    );
    expect(deft).toBe(deftEnvReadLine('"$CODEX_HOME/overdeck-deft.env"', '/w'));
  });

  it('exports only the two allowlisted Deft assignments and never sources the file (PAN-3943)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deft-env-'));
    const file = join(dir, 'deft.env');
    const canary = join(dir, 'pwned');
    const report = `printf '%s|%s|%s' "\${DEFT_DIRECTIVE_DISABLE-unset}" "\${DEFT_ORCHESTRATOR-unset}" "\${EVIL-unset}"`;
    const read = (): string =>
      execFileSync('bash', ['-c', `${deftEnvReadLine(`'${file}'`, dir)}\n${report}`], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '' },
      });
    try {
      expect(read()).toBe('unset|unset|unset');
      await writeFile(
        file,
        ['EVIL=1', 'DEFT_ORCHESTRATOR=other', `DEFT_DIRECTIVE_DISABLE=1; touch '${canary}'`, `$(touch '${canary}')`, ''].join('\n'),
      );
      expect(read()).toBe('unset|unset|unset');
      await writeFile(file, 'DEFT_DIRECTIVE_DISABLE=1\nDEFT_ORCHESTRATOR=overdeck\n');
      expect(read()).toBe('1|overdeck|unset');
      expect(existsSync(canary)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('maps only the literal run-summary token to the working dir, not $PWD (PAN-4820)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deft-env-'));
    const file = join(dir, 'deft.env');
    const read = (): string =>
      execFileSync('bash', ['-c', `${deftEnvReadLine(`'${file}'`, dir)}\nprintf '%s' "\${DEFT_RUN_SUMMARY_PATH-unset}"`], {
        encoding: 'utf8',
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '' },
      });
    try {
      await writeFile(file, 'DEFT_RUN_SUMMARY_PATH=/etc/passwd\nDEFT_RUN_SUMMARY_PATH=overdeck2\n');
      expect(read()).toBe('unset');
      await writeFile(file, 'DEFT_RUN_SUMMARY_PATH=overdeck\n');
      expect(read()).toBe(join(dir, '.overdeck', 'deft-run-summary.jsonl'));
      expect(deftEnvReadLine('f', '/w').match(/\) export /g)).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const runStep = (panBody: string, platform?: NodeJS.Platform): string => {
    const lines = launcherSkillOverrideLines({ harness: 'claude-code', workingDir: '/w', platform });
    const script = `pan() { ${panBody} }\n${lines.join('\n')}\nprintf '[%s]' "$PAN_SKILL_SETTINGS"`;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };

  it('fails open in bash when pan exits non-zero', () => {
    expect(runStep('echo partial; return 3;')).toBe('[]');
  });

  it('fails open when pan exits zero but prints something other than one JSON object', () => {
    expect(runStep(`echo 'update available'; echo '{"a":1}';`)).toBe('[]');
    expect(runStep(`echo '{"a":1}'; echo 'trailing notice';`)).toBe('[]');
  });

  it('keeps empty output and a JSON object', () => {
    expect(runStep('return 0;')).toBe('[]');
    expect(runStep(`echo '{"skillOverrides":{"grilling":"off"}}';`)).toBe('[{"skillOverrides":{"grilling":"off"}}]');
  });

  it('never leaves the settings empty on Windows, so the own Bash of the agent rewrites arguments (PAN-8132)', () => {
    const fallback = '[{"env":{"MSYS2_ARG_CONV_EXCL":""}}]';
    expect(runStep('echo partial; return 3;', 'win32')).toBe(fallback);
    expect(runStep(`echo 'update available'; echo '{"a":1}';`, 'win32')).toBe(fallback);
    expect(runStep('return 0;', 'win32')).toBe(fallback);
    expect(runStep(`echo '{"a":1}';`, 'win32')).toBe('[{"a":1}]');
  });

  it('empties the available-skills file, then adds the plugin link step for Claude (PAN-4334, PAN-6211)', () => {
    const lines = launcherSkillOverrideLines({ harness: 'claude-code', workingDir: '/w', pluginLink: '/h/launch/k/skill-packs' });
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(`{ mkdir -p '/h/launch/k' && : > '/h/launch/k/available-skills.md'; } 2>/dev/null || true`);
    expect(lines[1]).toContain(`--cwd '/w' --plugin-link '/h/launch/k/skill-packs')"`);
    expect(lines[2]).toMatch(/^case "\$PAN_SKILL_SETTINGS"/);
    expect(lines[3]).toBe(
      `if [ -d '/h/launch/k/skill-packs' ]; then PAN_SKILL_PLUGIN_DIR='/h/launch/k/skill-packs'; else PAN_SKILL_PLUGIN_DIR=''; fi`,
    );
    expect(lines[4]).toBe(deftEnvReadLine(`'/h/launch/k/deft.env'`, '/w'));
    const codex = launcherSkillOverrideLines({ harness: 'codex', workingDir: '/w', pluginLink: '/h/x' });
    expect(codex.join('\n')).not.toContain('--plugin-link');
  });

  // PAN-6239: both harnesses empty the launch record, then pass --launch-record to the step.
  it('passes --launch-record and empties the record first for Claude and Codex launches with a launch key', () => {
    const record = join(overdeckHome, 'launch', 'agent-pan-1', 'launched-skills.json');
    const reset = `{ mkdir -p '${join(overdeckHome, 'launch', 'agent-pan-1')}' && : > '${record}'; } 2>/dev/null || true`;
    const claude = claudeSkillOverrideLaunch({ workingDir: '/w', overdeckEnv: { agentId: 'agent-pan-1' } }).lines;
    expect(claude[0]).toBe(reset);
    expect(claude.find((line) => line.includes('pan skills launch-settings'))).toContain(`--launch-record '${record}'`);
    const codex = codexSkillOverrideLines({ harness: 'codex', workingDir: '/w', codexHome: '/ch', overdeckEnv: { agentId: 'agent-pan-1' } });
    expect(codex[0]).toBe(reset);
    expect(codex.find((line) => line.includes('pan skills launch-settings'))).toContain(`--launch-record '${record}'`);
    const keyless = launcherSkillOverrideLines({ harness: 'codex', workingDir: '/w' });
    expect(keyless.join('\n')).not.toContain('--launch-record');
  });

  it('expands to --plugin-dir only when the link is a directory', () => {
    const arg = claudeSkillPluginDirArg(true);
    const run = (value: string) => execFileSync('bash', ['-c', `PAN_SKILL_PLUGIN_DIR=${value}; set -- claude${arg}; printf '%s|' "$@"`], { encoding: 'utf8' });
    expect(run(`''`)).toBe('claude|');
    expect(run(`'/h/launch/k/skill-packs'`)).toBe('claude|--plugin-dir|/h/launch/k/skill-packs|');
    expect(claudeSkillPluginDirArg(false)).toBe('');
  });

  it('expands to --settings only when settings were produced', () => {
    const arg = claudeSkillSettingsArg(true);
    const run = (value: string) => execFileSync('bash', ['-c', `PAN_SKILL_SETTINGS=${value}; set -- claude${arg}; printf '%s|' "$@"`], { encoding: 'utf8' });
    expect(run(`''`)).toBe('claude|');
    expect(run(`'{"a":1}'`)).toBe('claude|--settings|{"a":1}|');
    expect(claudeSkillSettingsArg(false)).toBe('');
  });
});

describe('skill pack launch (PAN-4334)', () => {
  const COMMIT = 'd'.repeat(40);
  const link = join(overdeckHome, 'launch', 'agent-1', 'skill-packs');
  const ctx = { cwd: '/repo/workspaces/feature-pan-1' };
  const skill = (name: string, dir: string) => ({ name, dir, description: `${name}.`, optIn: false });
  const catalogEntry = (cached: boolean) => ({
    id: 'mattpocock',
    url: 'https://github.com/mattpocock/skills',
    ref: 'v1.2.3',
    commit: COMMIT,
    adapter: 'claude-plugin',
    cached,
    manifest: cached
      ? {
          skills: [skill('grilling', 'skills/productivity/grilling'), skill('tdd', 'skills/engineering/tdd')],
          capabilities: {
            hooks: false, mcpServers: false, commands: false, agents: false, contextInjection: false, gitHooks: false,
            executables: [], projectMutatingSkills: [], requiresCli: [],
          },
          license: 'MIT',
          pluginName: 'mattpocock-skills',
        }
      : null,
  });

  beforeEach(() => {
    const root = packExtractDir('mattpocock', COMMIT);
    for (const dir of ['skills/productivity/grilling', 'skills/engineering/tdd']) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'SKILL.md'), `---\nname: ${dir.split('/').pop()}\ndescription: x\n---\n`);
    }
    listPackCatalog.mockReset();
    listPackCatalog.mockResolvedValue([catalogEntry(true)]);
    loadSkillOverrideLayers.mockReset();
    vi.mocked(execFile).mockClear();
    vi.mocked(spawn).mockClear();
  });

  afterAll(() => {
    rmSync(overdeckHome, { recursive: true, force: true });
  });

  it('links a mount holding the enabled pack skills', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: { 'mattpocock/tdd': false }, packs: { global: { mattpocock: true } } });
    const applied = await applyClaudePacks(ctx, link);
    expect(applied).toEqual({ warnings: [], packs: { mattpocock: ['grilling'] } });
    expect(readlinkSync(link)).toMatch(/packs\/mounts\/[0-9a-f]{64}\/plugins$/);
    expect(existsSync(join(link, 'mattpocock', 'skills', 'grilling', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(link, 'mattpocock', 'skills', 'tdd'))).toBe(false);
  });

  it('mounts a pack skill the conversation layer turns on (PAN-4486)', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: {} });
    getSupervisedConversationByTmuxSession.mockReturnValue({ skillOverrides: { 'mattpocock/tdd': true } });
    expect((await applyClaudePacks({ ...ctx, conversation: 'conv-x' }, link)).warnings).toEqual([]);
    expect(existsSync(join(link, 'mattpocock', 'skills', 'tdd', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(link, 'mattpocock', 'skills', 'grilling'))).toBe(false);
  });

  it('mounts a pack from conversation entries while the global pack toggle is off (PAN-4499)', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { mattpocock: false } } });
    getSupervisedConversationByTmuxSession.mockReturnValue({ skillOverrides: { 'mattpocock/grilling': true } });
    const { selection, warnings } = await resolveLaunchPackSelection({ ...ctx, conversation: 'conv-x' });
    expect(warnings).toEqual([]);
    expect(selection.packs).toHaveLength(1);
    expect(selection.packs[0]).toMatchObject({ id: 'mattpocock', skills: [{ name: 'grilling', dir: 'skills/productivity/grilling' }] });
  });

  it('uses ctx.conversationLayer as the conversation layer and never reads the row (PAN-5465)', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: {} });
    getSupervisedConversationByTmuxSession.mockReset();
    getSupervisedConversationByTmuxSession.mockReturnValue({ skillOverrides: { 'mattpocock/grilling': true } });
    const { selection } = await resolveLaunchPackSelection({
      ...ctx,
      conversation: 'conv-x',
      conversationLayer: { 'mattpocock/tdd': true },
    });
    expect(getSupervisedConversationByTmuxSession).not.toHaveBeenCalled();
    expect(selection.packs).toHaveLength(1);
    expect(selection.packs[0]).toMatchObject({ id: 'mattpocock', skills: [{ name: 'tdd', dir: 'skills/engineering/tdd' }] });
  });

  it('mounts a deft-readonly pack with the host notice transform (PAN-3943)', async () => {
    const dir = 'content/skills/deft-directive-glossary';
    const root = packExtractDir('deft', COMMIT);
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'SKILL.md'), '---\nname: deft-directive-glossary\ndescription: x\n---\n# Glossary\n');
    const base = catalogEntry(true);
    listPackCatalog.mockResolvedValue([
      {
        ...base,
        id: 'deft',
        url: 'https://github.com/eltmon/directive',
        adapter: 'deft-readonly',
        manifest: { ...base.manifest!, skills: [skill('glossary', dir)], pluginName: null },
      },
    ]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { deft: true } } });
    expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
    const text = await readFile(join(link, 'deft', 'skills', 'glossary', 'SKILL.md'), 'utf8');
    expect(text).toMatch(/^---\nname: glossary\n/);
    expect(text).toContain('<!-- overdeck:deft-host-notice v1 -->');
  });

  it('rewrites the name of a renamed skill only (PAN-7837)', async () => {
    const root = packExtractDir('stitch', COMMIT);
    for (const [dir, name] of [['generate-design', 'stitch::generate-design'], ['site-md', 'site-md']] as const) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\nUse stitch::site-md.\n`);
    }
    const base = catalogEntry(true);
    listPackCatalog.mockResolvedValue([{
      ...base, id: 'stitch', adapter: 'plain',
      manifest: { ...base.manifest!, skills: [{ ...skill('generate-design', 'generate-design'), renamed: true }, skill('site-md', 'site-md')] },
    }]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { stitch: true } } });
    expect((await applyClaudePacks(ctx, link)).packs).toEqual({ stitch: ['generate-design', 'site-md'] });
    const read = (name: string) => readFile(join(link, 'stitch', 'skills', name, 'SKILL.md'), 'utf8');
    expect(await read('generate-design')).toBe('---\nname: generate-design\ndescription: x\n---\nUse stitch::site-md.\n');
    expect(await read('site-md')).toBe('---\nname: site-md\ndescription: x\n---\nUse stitch::site-md.\n');
  });

  it('selects a known pack mount transform and a root skill\'s paths (PAN-5464)', async () => {
    const base = catalogEntry(true);
    listPackCatalog.mockResolvedValue([
      {
        ...base,
        id: 'vidpack',
        adapter: 'plain',
        manifest: {
          ...base.manifest!,
          skills: [{ ...skill('video-use', '.'), paths: ['SKILL.md', 'helpers'] }, skill('manim-video', 'skills/manim-video')],
        },
      },
    ]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { vidpack: true } } });

    const { selection } = await resolveLaunchPackSelection(ctx);

    expect(selection.packs[0]).toMatchObject({
      id: 'vidpack',
      transform: 'video-use',
      skills: [
        { name: 'video-use', dir: '.', paths: ['SKILL.md', 'helpers'] },
        { name: 'manim-video', dir: 'skills/manim-video' },
      ],
    });
    expect(selection.packs[0]?.skills[1]).not.toHaveProperty('paths');
  });

  it('leaves the deft pack out for an issue on Deft\'s pipeline (PAN-4820)', async () => {
    const base = catalogEntry(true);
    listPackCatalog.mockResolvedValue([
      base,
      {
        ...base,
        id: 'deft',
        url: 'https://github.com/eltmon/directive',
        adapter: 'deft-readonly',
        manifest: { ...base.manifest!, skills: [skill('glossary', 'content/skills/deft-directive-glossary')], pluginName: null },
      },
    ]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { deft: true, mattpocock: true } } });
    readIssuePipeline.mockResolvedValueOnce('deft');

    const { selection } = await resolveLaunchPackSelection(ctx);

    expect(readIssuePipeline).toHaveBeenCalledWith('PAN-1');
    expect(selection.packs.map(pack => pack.id)).toEqual(['mattpocock']);
  });

  it('points the link at the empty mount when the issue turns the pack off (PAN-5465 D-2)', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { mattpocock: true } } });
    await applyClaudePacks(ctx, link);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { mattpocock: true }, issue: { mattpocock: false } } });
    expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
    expect(readlinkSync(link)).toBe(emptyMountPluginsDir());
  });

  it('skips an uncached pack with a warning and runs no git', async () => {
    listPackCatalog.mockResolvedValue([catalogEntry(false)]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { mattpocock: true } } });
    expect((await applyClaudePacks(ctx, link)).warnings).toEqual([
      '[launcher] WARNING: skill pack mattpocock not cached; run pan skills pack sync mattpocock',
    ]);
    expect(readlinkSync(link)).toBe(emptyMountPluginsDir());
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('leaves an excluded pack out of the mount without a not-cached warning (PAN-2444)', async () => {
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { mattpocock: true } } });
    expect((await applyClaudePacks(ctx, link, new Set(['mattpocock']))).warnings).toEqual([]);
    expect(readlinkSync(link)).toBe(emptyMountPluginsDir());
    listPackCatalog.mockResolvedValue([catalogEntry(false)]);
    expect((await applyClaudePacks(ctx, link, new Set(['mattpocock']))).warnings).toEqual([]);
  });

  it('mounts pstack skills with the Claude Code adapter doc (PAN-4728)', async () => {
    const root = packExtractDir('pstack', COMMIT);
    mkdirSync(join(root, 'harness', 'pstack', 'claude-code', 'skills', 'tdd'), { recursive: true });
    writeFileSync(join(root, 'harness', 'pstack', 'claude-code', 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: x\n---\n');
    mkdirSync(join(root, 'harness', 'pstack', 'claude-code', 'docs', 'harness'), { recursive: true });
    writeFileSync(join(root, 'harness', 'pstack', 'claude-code', 'docs', 'harness', 'claude-code.md'), '# Adapter\n');
    const base = catalogEntry(true);
    listPackCatalog.mockResolvedValue([
      {
        ...base,
        id: 'pstack',
        adapter: 'claude-plugin',
        manifest: {
          ...base.manifest!,
          skills: [skill('tdd', 'harness/pstack/claude-code/skills/tdd')],
          pluginName: 'pstack',
        },
      },
    ]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { pstack: true } } });
    expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
    expect(existsSync(join(link, 'pstack', 'skills', 'tdd', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(link, 'pstack', 'docs', 'harness', 'claude-code.md'))).toBe(true);
  });

  it('stays quiet about an uncached pack that nothing turns on', async () => {
    listPackCatalog.mockResolvedValue([catalogEntry(false)]);
    loadSkillOverrideLayers.mockResolvedValue({ global: {} });
    expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
  });

  describe('unloaded packs (PAN-6211 WI-6)', () => {
    const impeccableEntry = (cached = true) => {
      const base = catalogEntry(true);
      return {
        ...base,
        id: 'impeccable',
        url: 'https://github.com/pbakaus/impeccable',
        ref: 'skill-v4.7.0',
        adapter: 'plain',
        cached,
        manifest: cached
          ? {
              ...base.manifest!,
              skills: [
                { name: 'impeccable', dir: 'skills/impeccable', description: 'Polish frontend design.', optIn: false },
                { name: 'polish-setup', dir: 'skills/polish-setup', description: 'Writes config.', optIn: true },
              ],
              pluginName: null,
            }
          : null,
      };
    };

    beforeEach(() => {
      const root = packExtractDir('impeccable', COMMIT);
      for (const dir of ['skills/impeccable', 'skills/polish-setup']) {
        mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(join(root, dir, 'SKILL.md'), `---\nname: ${dir.split('/').pop()}\ndescription: x\n---\n`);
      }
    });

    it('lists an added pack with no override as unloaded and mounts nothing from it', async () => {
      listPackCatalog.mockResolvedValue([impeccableEntry()]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {} });
      const { selection, unloaded } = await resolveLaunchPackSelection(ctx);
      expect(selection.packs).toEqual([]);
      expect(unloaded).toEqual([{ id: 'impeccable', skills: [{ name: 'impeccable', description: 'Polish frontend design.' }] }]);
    });

    it('leaves out a pack turned on globally, even with its opt-in skill unmounted', async () => {
      listPackCatalog.mockResolvedValue([impeccableEntry()]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { impeccable: true } } });
      const { selection, unloaded } = await resolveLaunchPackSelection(ctx);
      expect(selection.packs.map(pack => pack.id)).toEqual(['impeccable']);
      expect(selection.packs[0]?.skills.map(skill => skill.name)).toEqual(['impeccable']);
      expect(unloaded).toEqual([]);
    });

    it('leaves out an excluded pack and an uncached pack', async () => {
      listPackCatalog.mockResolvedValue([impeccableEntry()]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {} });
      expect((await resolveLaunchPackSelection(ctx, new Set(['impeccable']))).unloaded).toEqual([]);

      listPackCatalog.mockResolvedValue([impeccableEntry(false)]);
      expect((await resolveLaunchPackSelection(ctx)).unloaded).toEqual([]);
    });

    it('lists only the non-opt-in skill turned off per-skill in an enabled pack', async () => {
      listPackCatalog.mockResolvedValue([catalogEntry(true)]);
      loadSkillOverrideLayers.mockResolvedValue({ global: { 'mattpocock/tdd': false }, packs: { global: { mattpocock: true } } });
      const { selection, unloaded } = await resolveLaunchPackSelection(ctx);
      expect(selection.packs[0]?.skills.map(skill => skill.name)).toEqual(['grilling']);
      expect(unloaded).toEqual([{ id: 'mattpocock', skills: [{ name: 'tdd', description: 'tdd.' }] }]);
    });

    describe('available-skills file (PAN-6211 WI-7)', () => {
      const availableFile = join(overdeckHome, 'launch', 'agent-1', 'available-skills.md');

      it('writes the block beside the plugin link, and an empty file once the pack is on', async () => {
        listPackCatalog.mockResolvedValue([impeccableEntry()]);
        loadSkillOverrideLayers.mockResolvedValue({ global: {} });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
        const text = await readFile(availableFile, 'utf8');
        expect(text).toContain('## Skills you can load');
        expect(text).toContain('  - impeccable: Polish frontend design.');
        expect((await stat(availableFile)).mode & 0o777).toBe(0o600);

        loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { impeccable: true } } });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
        expect(await readFile(availableFile, 'utf8')).toBe('');
      });

      it('tells a conversation to use add_skills and another agent to ask the operator', async () => {
        listPackCatalog.mockResolvedValue([impeccableEntry()]);
        loadSkillOverrideLayers.mockResolvedValue({ global: {} });
        await applyClaudePacks({ ...ctx, conversation: 'conv-x', conversationLayer: {} }, link);
        const conversationText = await readFile(availableFile, 'utf8');
        expect(conversationText).toContain('add_skills');

        await applyClaudePacks(ctx, link);
        const agentText = await readFile(availableFile, 'utf8');
        expect(agentText).toContain('tell the operator');
        expect(agentText).not.toContain('add_skills');
      });

      it('writes the block into CODEX_HOME after a blank line', async () => {
        const codexHome = join(overdeckHome, 'codex-available');
        listPackCatalog.mockResolvedValue([impeccableEntry()]);
        loadSkillOverrideLayers.mockResolvedValue({ global: {} });
        expect((await applyCodexPacks(ctx, codexHome)).warnings).toEqual([]);
        const text = await readFile(join(codexHome, 'overdeck-available-skills.md'), 'utf8');
        expect(text.startsWith('\n\n## Skills you can load\n')).toBe(true);
        expect(text).toContain('  - impeccable: Polish frontend design.');

        loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { global: { impeccable: true } } });
        await applyCodexPacks(ctx, codexHome);
        expect(await readFile(join(codexHome, 'overdeck-available-skills.md'), 'utf8')).toBe('');
      });
    });
  });

  describe('gstack-runtime pack (PAN-4727)', () => {
    const GSTACK_COMMIT = 'e'.repeat(40);
    const renderRoot = packRenderDir('gstack', GSTACK_COMMIT);
    const gstackEntry = (cached: boolean) => {
      const base = catalogEntry(true);
      return {
        ...base,
        id: 'gstack',
        url: 'https://github.com/eltmon/gstack',
        ref: 'main',
        commit: GSTACK_COMMIT,
        adapter: 'gstack-runtime',
        cached,
        manifest: cached ? { ...base.manifest!, skills: [skill('review', 'review')], pluginName: null } : null,
      };
    };

    beforeEach(() => {
      // The extraction and the render hold different text, so the mount shows which one it copied.
      mkdirSync(join(packExtractDir('gstack', GSTACK_COMMIT), 'review'), { recursive: true });
      writeFileSync(join(packExtractDir('gstack', GSTACK_COMMIT), 'review', 'SKILL.md'), '---\nname: review\n---\nextraction copy\n');
      mkdirSync(join(renderRoot, 'review'), { recursive: true });
      writeFileSync(join(renderRoot, 'review', 'SKILL.md'), `---\nname: review\n---\nrender copy: ${renderRoot}/bin/gstack-skill-start\n`);
    });

    it('mounts gstack skills from the render when the pack is on for the project', async () => {
      listPackCatalog.mockResolvedValue([gstackEntry(true)]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
      expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
      const text = await readFile(join(link, 'gstack', 'skills', 'review', 'SKILL.md'), 'utf8');
      expect(text).toContain(`render copy: ${renderRoot}/bin/gstack-skill-start`);
      expect(text).not.toContain('extraction copy');
    });

    it('skips gstack with the sync warning when its render is not ready', async () => {
      listPackCatalog.mockResolvedValue([gstackEntry(false)]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
      expect((await applyClaudePacks(ctx, link)).warnings).toEqual([
        '[launcher] WARNING: skill pack gstack not cached; run pan skills pack sync gstack',
      ]);
      expect(readlinkSync(link)).toBe(emptyMountPluginsDir());
    });

    it('lists gstack in the Codex pack block when on', async () => {
      const codexHome = join(overdeckHome, 'codex-gstack');
      listPackCatalog.mockResolvedValue([gstackEntry(true)]);
      loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
      await applyCodexPacks(ctx, codexHome);
      expect(await readFile(join(codexHome, 'config.toml'), 'utf8')).toContain('[plugins."gstack@overdeck-packs"]');
    });

    it('catalog reports gstack cached only once the trusted commit is rendered', async () => {
      const { listPackCatalog: realListPackCatalog } = await vi.importActual<typeof import('../catalog.js')>('../catalog.js');
      await writePackEntry({ id: 'gstack', url: 'https://github.com/eltmon/gstack', ref: 'main', commit: GSTACK_COMMIT });
      const gstackRow = async () => (await realListPackCatalog()).find((pack) => pack.id === 'gstack');
      expect(await gstackRow()).toMatchObject({ adapter: 'gstack-runtime', cached: false, manifest: null });
      writeFileSync(join(renderRoot, '.gstack-pack.json'), '{"packMode":1}\n');
      const ready = await gstackRow();
      expect(ready).toMatchObject({ adapter: 'gstack-runtime', cached: true });
      expect(ready?.manifest?.skills.map((s) => s.name)).toEqual(['review']);
    });

    describe('browser runtime (PAN-4730)', () => {
      const browserMarker = join(renderRoot, '.gstack-pack-browser.json');

      /** A rendered gstack pack holding review, qa (browser) and ship (browser-opt-in); the real catalog reads it. */
      async function browserFixture(opts: { consent: boolean; built: boolean }): Promise<void> {
        for (const root of [packExtractDir('gstack', GSTACK_COMMIT), renderRoot]) {
          for (const name of ['review', 'qa', 'ship']) {
            mkdirSync(join(root, name), { recursive: true });
            writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}.\n---\n`);
          }
        }
        writeFileSync(join(renderRoot, '.gstack-pack.json'), '{"packMode":1}\n');
        if (opts.built) writeFileSync(browserMarker, '{"packBrowser":1}\n');
        else rmSync(browserMarker, { force: true });
        await writePackEntry({
          id: 'gstack',
          url: 'https://github.com/eltmon/gstack',
          ref: 'main',
          commit: GSTACK_COMMIT,
          ...(opts.consent ? { browser: true as const } : {}),
        });
        const { listPackCatalog: real } = await vi.importActual<typeof import('../catalog.js')>('../catalog.js');
        listPackCatalog.mockImplementation(real);
      }
      const mounted = (name: string) => existsSync(join(link, 'gstack', 'skills', name, 'SKILL.md'));

      it('consent and a built runtime mount browser skills with the pack, browser-opt-in ones stay off', async () => {
        await browserFixture({ consent: true, built: true });
        loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
        expect([mounted('review'), mounted('qa'), mounted('ship')]).toEqual([true, true, false]);
      });

      it('a per-skill on mounts a browser-opt-in skill', async () => {
        await browserFixture({ consent: true, built: true });
        loadSkillOverrideLayers.mockResolvedValue({ global: { 'gstack/ship': true }, packs: { project: { gstack: true } } });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
        expect([mounted('qa'), mounted('ship')]).toEqual([true, true]);
      });

      it('consent without a built runtime mounts no browser skill and warns', async () => {
        await browserFixture({ consent: true, built: false });
        loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([
          '[launcher] WARNING: gstack browser runtime not built; run pan skills pack sync gstack',
        ]);
        expect([mounted('review'), mounted('qa')]).toEqual([true, false]);
      });

      it('a built runtime without consent mounts no browser skill and does not warn', async () => {
        await browserFixture({ consent: false, built: true });
        loadSkillOverrideLayers.mockResolvedValue({ global: {}, packs: { project: { gstack: true } } });
        expect((await applyClaudePacks(ctx, link)).warnings).toEqual([]);
        expect([mounted('review'), mounted('qa')]).toEqual([true, false]);
      });

      it('catalog reports the browser state', async () => {
        const { listPackCatalog: real } = await vi.importActual<typeof import('../catalog.js')>('../catalog.js');
        const row = async () => (await real()).find((pack) => pack.id === 'gstack')?.browser;
        await browserFixture({ consent: false, built: true });
        expect(await row()).toBe('off');
        await browserFixture({ consent: true, built: false });
        expect(await row()).toBe('missing');
        await browserFixture({ consent: true, built: true });
        expect(await row()).toBe('ready');
      });
    });
  });

  it('writes the Codex pack block for the same selection', async () => {
    const codexHome = join(overdeckHome, 'codex-agent');
    loadSkillOverrideLayers.mockResolvedValue({ global: { 'mattpocock/grilling': true } });
    await applyCodexPacks(ctx, codexHome);
    const text = await readFile(join(codexHome, 'config.toml'), 'utf8');
    expect(text).toContain('[plugins."mattpocock@overdeck-packs"]');
    expect(execFile).not.toHaveBeenCalled();
  });
});
