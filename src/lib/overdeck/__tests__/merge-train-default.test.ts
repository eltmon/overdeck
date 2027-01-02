/** PAN-8474 WI-5: a new installation starts with the merge train on; an existing one keeps its value. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudePermissionPinMarkerPath, pinClaudePermissionModeOnce } from '../../claude-permission-mode-pin.js';
import { getSetting, isMergeTrainEnabled, setMergeTrainEnabled, setSetting } from '../control-settings.js';
import { closeOverdeckDatabase } from '../infra.js';
import { applyNewInstallMergeTrain } from '../merge-train-default.js';
import { isMergeTrainEnabledForProject } from '../merge-sync.js';

let home: string;

/** One start of the dashboard: the pin, then the merge train. */
async function start() {
  const { outcome } = await pinClaudePermissionModeOnce({ overdeckHome: home });
  await applyNewInstallMergeTrain({ overdeckHome: home });
  return outcome;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8474-merge-train-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('applyNewInstallMergeTrain', () => {
  it('switches the merge train on in a new home', async () => {
    expect(await start()).toBe('new-install');
    expect(getSetting('merge_train.enabled')).toBe('true');
    expect(isMergeTrainEnabled()).toBe(true);
  });

  it('switches it on when an earlier `pan` command had already written the marker', async () => {
    await pinClaudePermissionModeOnce({ overdeckHome: home });
    writeFileSync(join(home, 'config.yaml'), 'ui:\n  theme: broadsheet\n');
    expect(await start()).toBe('already-decided');
    expect(isMergeTrainEnabled()).toBe(true);
  });

  it('writes nothing in a home whose marker comes from an earlier version', async () => {
    writeFileSync(claudePermissionPinMarkerPath(home), '{"decidedAt":"2026-11-01T00:00:00.000Z","outcome":"new-install"}\n');
    await start();
    expect(getSetting('merge_train.enabled')).toBeNull();
    expect(isMergeTrainEnabled()).toBe(false);
  });

  it('writes nothing in an existing home that never had a marker', async () => {
    writeFileSync(join(home, 'config.yaml'), 'ui:\n  theme: broadsheet\n');
    expect(await start()).toBe('pinned-bypass');
    expect(readFileSync(claudePermissionPinMarkerPath(home), 'utf8')).not.toContain('mergeTrain');
    expect(getSetting('merge_train.enabled')).toBeNull();
  });

  it('keeps an explicit off', async () => {
    await pinClaudePermissionModeOnce({ overdeckHome: home });
    setMergeTrainEnabled(false);
    await start();
    expect(getSetting('merge_train.enabled')).toBe('false');
  });

  it('keeps the value of the legacy key', async () => {
    await pinClaudePermissionModeOnce({ overdeckHome: home });
    setSetting('flywheel.merge_train_enabled', 'false');
    await start();
    expect(getSetting('merge_train.enabled')).toBeNull();
    expect(isMergeTrainEnabled()).toBe(false);
  });

  it('leaves a project with merge_train: disabled off', async () => {
    await start();
    expect(isMergeTrainEnabledForProject({ merge_train: 'disabled' })).toBe(false);
    expect(isMergeTrainEnabledForProject({})).toBe(true);
  });

  it('changes nothing at the next start after the user switched it off', async () => {
    await start();
    setMergeTrainEnabled(false);
    await start();
    expect(isMergeTrainEnabled()).toBe(false);
  });

  it('never throws, also with a broken marker', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    writeFileSync(claudePermissionPinMarkerPath(home), '{"mergeTrain":');
    await expect(applyNewInstallMergeTrain({ overdeckHome: home })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    mkdirSync(join(home, 'empty'));
    await expect(applyNewInstallMergeTrain({ overdeckHome: join(home, 'empty') })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
