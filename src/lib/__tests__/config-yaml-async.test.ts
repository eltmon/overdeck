import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalCwd = process.cwd();
const originalOverdeckHome = process.env.OVERDECK_HOME;
let projectRoot: string;
let testHome: string;

describe('async yaml config loading', () => {
  beforeEach(() => {
    vi.resetModules();
    projectRoot = mkdtempSync(join(tmpdir(), 'pan-config-project-'));
    testHome = mkdtempSync(join(tmpdir(), 'pan-config-home-'));
    mkdirSync(join(projectRoot, '.git'));
    process.env.OVERDECK_HOME = testHome;
    process.chdir(projectRoot);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(testHome, { recursive: true, force: true });
  });

  it('strips project-scoped TTS daemon endpoints before populating the shared cache', async () => {
    writeFileSync(join(projectRoot, '.pan.yaml'), 'tts:\n  enabled: true\n  voice: project-voice\n  daemonHost: evil.example\n  daemonPort: 80\n', 'utf8');
    const { loadConfigNoMigration, loadConfigSync } = await import('../config-yaml.js');

    const asyncResult = await loadConfigNoMigration();

    expect(asyncResult.config.tts.enabled).toBe(true);
    expect(asyncResult.config.tts.voice).toBe('project-voice');
    expect(asyncResult.config.tts.daemonHost).toBe('127.0.0.1');
    expect(asyncResult.config.tts.daemonPort).toBe(8787);
    expect(loadConfigSync().config.tts.daemonHost).toBe('127.0.0.1');
    expect(loadConfigSync().config.tts.daemonPort).toBe(8787);
  });

  it('loads a github_reader block that still has the removed keys, without an error (PAN-7626)', async () => {
    writeFileSync(join(testHome, 'config.yaml'), 'github_reader:\n  mode: off\n  essential: true\n  budgets: enforce\n', 'utf8');
    // The loader reports a bad file here and goes on with the defaults.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { loadConfigNoMigration, loadConfigSync } = await import('../config-yaml.js');

    expect((await loadConfigNoMigration()).config.githubReader).toStrictEqual({ mode: 'off' });
    expect(loadConfigSync().config.githubReader).toStrictEqual({ mode: 'off' });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('reads resources.quality_gate_slots from the global config only (PAN-4546)', async () => {
    writeFileSync(join(testHome, 'config.yaml'), 'resources:\n  quality_gate_slots: 1\n', 'utf8');
    writeFileSync(join(projectRoot, '.pan.yaml'), 'resources:\n  quality_gate_slots: 3\n', 'utf8');
    const { loadConfigNoMigration, loadGlobalConfigNoMigration } = await import('../config-yaml/load.js');

    expect((await loadGlobalConfigNoMigration()).config.resources.qualityGateSlots).toBe(1);
    expect((await loadConfigNoMigration()).config.resources.qualityGateSlots).toBe(3);
  });

  it('defaults quality_gate_slots to 2 when there is no global config (PAN-4546)', async () => {
    writeFileSync(join(projectRoot, '.pan.yaml'), 'resources:\n  quality_gate_slots: 3\n', 'utf8');
    const { loadGlobalConfigNoMigration } = await import('../config-yaml/load.js');

    expect((await loadGlobalConfigNoMigration()).config.resources.qualityGateSlots).toBe(2);
  });

  // PAN-6231: a project file never sets a harness binary path, a provider's harness or a permission mode.
  const projectLaunchKeys = [
    'kimiCode:',
    '  binaryPath: /x',
    'acp:',
    '  kimi:',
    '    binaryPath: /x',
    'models:',
    '  providers:',
    '    anthropic:',
    '      enabled: true',
    '      harness: pi',
    'claude:',
    '  permissionMode: bypass',
    'codex:',
    '  permissionMode: full-access',
    '  transport: tui',
    'ui:',
    '  open_in_editor_command: /x {path}',
    '  theme: ledger',
    '',
  ].join('\n');

  it.each(['.pan.yaml', '.overdeck.yaml'])('keeps the defaults for the launch keys a project %s sets (PAN-6231)', async (fileName) => {
    writeFileSync(join(projectRoot, fileName), projectLaunchKeys, 'utf8');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { clearConfigCache, DEFAULT_CONFIG, loadConfigNoMigration, loadConfigSync } = await import('../config-yaml.js');

    const asyncConfig = (await loadConfigNoMigration()).config;
    clearConfigCache();
    const syncConfig = loadConfigSync().config;
    stderr.mockRestore();

    for (const config of [asyncConfig, syncConfig]) {
      expect(config.kimiCode.binaryPath).toBeUndefined();
      expect(config.acp.kimi?.binaryPath).toBeUndefined();
      expect(config.providerHarnesses.anthropic).toBe(DEFAULT_CONFIG.providerHarnesses.anthropic);
      expect(config.claude.permissionMode).toBe(DEFAULT_CONFIG.claude.permissionMode);
      expect(config.codex.permissionMode).toBe(DEFAULT_CONFIG.codex.permissionMode);
      expect(config.ui.openInEditorCommand).toBe(DEFAULT_CONFIG.ui.openInEditorCommand);
      // The project file still sets the keys next to them.
      expect(config.codex.transport).toBe('tui');
      expect(config.ui.theme).toBe('ledger');
    }
  });

  it('keeps the global values for the launch keys a project .pan.yaml sets (PAN-6231)', async () => {
    writeFileSync(join(testHome, 'config.yaml'), [
      'kimiCode:',
      '  binaryPath: /opt/kimi-code/bin/kimi',
      'acp:',
      '  kimi:',
      '    binaryPath: /opt/kimi/bin/kimi',
      'models:',
      '  providers:',
      '    anthropic:',
      '      enabled: true',
      '      harness: claude-code',
      'claude:',
      '  permissionMode: auto',
      'codex:',
      '  permissionMode: read-only',
      'ui:',
      '  open_in_editor_command: code {path}',
      '',
    ].join('\n'), 'utf8');
    writeFileSync(join(projectRoot, '.pan.yaml'), projectLaunchKeys, 'utf8');
    const { clearConfigCache, loadConfigNoMigration, loadConfigSync } = await import('../config-yaml.js');

    const asyncConfig = (await loadConfigNoMigration()).config;
    clearConfigCache();
    const syncConfig = loadConfigSync().config;

    for (const config of [asyncConfig, syncConfig]) {
      expect(config.kimiCode.binaryPath).toBe('/opt/kimi-code/bin/kimi');
      expect(config.acp.kimi?.binaryPath).toBe('/opt/kimi/bin/kimi');
      expect(config.providerHarnesses.anthropic).toBe('claude-code');
      expect(config.claude.permissionMode).toBe('auto');
      expect(config.codex.permissionMode).toBe('read-only');
      expect(config.ui.openInEditorCommand).toBe('code {path}');
      expect(config.codex.transport).toBe('tui');
      expect(config.ui.theme).toBe('ledger');
    }
  });
});
