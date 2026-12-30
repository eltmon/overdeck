import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HOOK_BUNDLE_NAMES, HOOK_SCRIPT_NAMES, isOverdeckHookRegistered, OVERDECK_HOOK_EVENTS, type ClaudeSettings } from '../claude-hooks-registration.js';
import { provisionClaudeHooks, type ProvisionClaudeHooksOptions } from '../claude-hooks-provision.js';

// PAN-2595: desktop installs never run `pan install`; PAN-8130: one program for all events, and
// existing installations move over in an order that never leaves an entry without its file.

let root: string;
let settingsPath: string;
let binDir: string;
let bundlesDir: string;
let checkout: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hooks prov '));
  settingsPath = join(root, '.claude', 'settings.json');
  binDir = join(root, 'bin');
  bundlesDir = join(root, 'built-hooks');
  checkout = join(root, 'workspaces', 'feature-x');
  for (const dir of [join(root, '.claude'), binDir, bundlesDir, join(checkout, '.claude')]) mkdirSync(dir, { recursive: true });
  // PAN-6079: bundles are build output; tests inject stubs instead of reading a build.
  for (const name of HOOK_BUNDLE_NAMES) writeFileSync(join(bundlesDir, name), `// stub ${name}\n`);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const provision = (options: ProvisionClaudeHooksOptions = {}) => provisionClaudeHooks({ settingsPath, binDir, bundlesDir, listCheckouts: () => [checkout], ...options });
const read = (path = settingsPath) => JSON.parse(readFileSync(path, 'utf-8')) as ClaudeSettings;
const backups = () => readdirSync(join(root, '.claude')).filter((name) => name.includes('.pan-backup-'));
const oldSettings = () => JSON.stringify({ hooks: { Stop: [{ matcher: '.*', hooks: [{ type: 'command', command: join(binDir, 'stop-hook') }] }] } });
const checkoutFile = () => join(checkout, '.claude', 'settings.json');

/** An installation from before PAN-8130, with a workspace that holds a copy of the entries. */
function oldInstallation(): void {
  for (const name of ['stop-hook', 'pan-hook-lib.sh']) writeFileSync(join(binDir, name), '#!/bin/bash\n');
  writeFileSync(settingsPath, oldSettings());
  writeFileSync(checkoutFile(), oldSettings());
}
const oldFiles = () => ['stop-hook', 'pan-hook-lib.sh'].filter((name) => existsSync(join(binDir, name)));

describe('provisionClaudeHooks', () => {
  it('copies all hook files and registers each event into fresh settings', async () => {
    const result = await provision();

    expect(result).toMatchObject({ ok: true, changed: true, binariesSynced: HOOK_SCRIPT_NAMES.length, registered: [...OVERDECK_HOOK_EVENTS], missingBundles: [], retired: [] });
    expect(readdirSync(binDir).sort()).toEqual([...HOOK_SCRIPT_NAMES].sort());
    for (const event of OVERDECK_HOOK_EVENTS) expect(isOverdeckHookRegistered(read(), event, binDir)).toBe(true);
    for (const name of HOOK_BUNDLE_NAMES) expect(readFileSync(join(binDir, name), 'utf-8')).toBe(`// stub ${name}\n`);
  });

  it('writes nothing on the second run', async () => {
    await provision();
    const before = readFileSync(settingsPath, 'utf-8');
    const { ino } = statSync(settingsPath);

    expect(await provision()).toMatchObject({ ok: true, changed: false, registered: [], pruned: [] });
    expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
    expect(statSync(settingsPath).ino).toBe(ino);
    expect(backups()).toEqual([]);
  });

  it('moves an old installation over: one write with a backup, then the copies in the checkouts, then the files', async () => {
    oldInstallation();
    const result = await provision();

    expect(result).toMatchObject({ ok: true, changed: true, pruned: ['Stop:stop-hook'], retired: ['pan-hook-lib.sh', 'stop-hook'] });
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(root, '.claude', backups()[0]!), 'utf-8')).toBe(oldSettings());
    expect(read(checkoutFile()).hooks?.Stop).toEqual([]);
    expect(oldFiles()).toEqual([]);
  });

  it('keeps the old files when an entry in a checkout cannot be removed, and tries again', async () => {
    oldInstallation();
    const result = await provision({ listCheckouts: () => { throw new Error('no projects'); } });
    expect(result).toMatchObject({ ok: true, changed: true, retired: [], warning: expect.stringContaining('no projects') });
    expect(oldFiles()).toHaveLength(2);

    expect(await provision()).toMatchObject({ ok: true, changed: false, retired: ['pan-hook-lib.sh', 'stop-hook'] });
    expect(read(checkoutFile()).hooks?.Stop).toEqual([]);
  });

  it('looks through the checkouts only when something old is left, or when asked', async () => {
    await provision();
    writeFileSync(checkoutFile(), oldSettings());
    await provision();
    expect(readFileSync(checkoutFile(), 'utf-8')).toBe(oldSettings());
    await provision({ sweep: true });
    expect(read(checkoutFile()).hooks?.Stop).toEqual([]);
  });

  it('neither writes over an unparseable settings.json (PAN-1137) nor deletes an old file', async () => {
    oldInstallation();
    writeFileSync(settingsPath, '{ not json');

    expect(await provision()).toMatchObject({ ok: false, changed: false, reason: expect.stringContaining('not valid JSON') });
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{ not json');
    expect(readFileSync(checkoutFile(), 'utf-8')).toBe(oldSettings());
    expect(oldFiles()).toHaveLength(2);
  });

  it('changes nothing while the hook program is not built and no copy of it is installed', async () => {
    oldInstallation();
    rmSync(join(bundlesDir, 'overdeck-hook.cjs'));

    expect(await provision()).toMatchObject({ ok: false, reason: expect.stringContaining('overdeck-hook.cjs is not built'), missingBundles: ['overdeck-hook.cjs'] });
    expect(readFileSync(settingsPath, 'utf-8')).toBe(oldSettings());
    expect(oldFiles()).toHaveLength(2);
  });

  it('uses the installed bundles in a checkout that is not built (PAN-6079)', async () => {
    writeFileSync(join(binDir, 'overdeck-hook.cjs'), 'deployed-bytes');
    const result = await provision({ bundlesDir: join(root, 'not-built') });

    expect(result).toMatchObject({ ok: true, changed: true, missingBundles: [...HOOK_BUNDLE_NAMES], binariesSynced: HOOK_SCRIPT_NAMES.length - HOOK_BUNDLE_NAMES.length });
    expect(readFileSync(join(binDir, 'overdeck-hook.cjs'), 'utf-8')).toBe('deployed-bytes');
  });

  it('writes no settings and deletes nothing in a dry run', async () => {
    oldInstallation();
    expect(await provision({ dryRun: true })).toMatchObject({ ok: true, changed: false, registered: [...OVERDECK_HOOK_EVENTS] });
    expect(readFileSync(settingsPath, 'utf-8')).toBe(oldSettings());
    expect(oldFiles()).toHaveLength(2);
  });

  it('replaces an installed file atomically (PAN-6029): a held fd keeps the old bytes', async () => {
    const target = join(binDir, 'overdeck-hook.cjs');
    writeFileSync(target, 'sentinel-old-bytes');
    const fd = openSync(target, 'r');
    try {
      expect((await provision()).ok).toBe(true);
      const buf = Buffer.alloc(4096);
      expect(buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf-8')).toBe('sentinel-old-bytes');
      expect(readFileSync(target, 'utf-8')).toBe('// stub overdeck-hook.cjs\n');
      expect(readdirSync(binDir).some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  // Regression: tests that reach the spawn path with a temp OVERDECK_HOME used to append temp-bin
  // hook entries into the developer's REAL settings.json, which then failed in every live session.
  it('never touches the real ~/.claude/settings.json when called with defaults under vitest', async () => {
    expect(await provisionClaudeHooks()).toMatchObject({ ok: true, changed: false, binariesSynced: 0, reason: expect.stringContaining('test runner') });
  });
});
