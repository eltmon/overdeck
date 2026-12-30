import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  applyOverdeckHookRegistrations,
  HOOK_BUNDLE_NAMES,
  HOOK_SCRIPT_NAMES,
  OVERDECK_HOOK_REGISTRATIONS,
  type ClaudeSettings,
} from '../claude-hooks-registration.js';
import { provisionClaudeHooks } from '../claude-hooks-provision.js';
import { LEGACY_HOOK_BIN_SEGMENT } from '../legacy-names.js';
import type { JqState } from '../prereqs/jq.js';

// PAN-2595: desktop installs never run `pan install`; the boot provisioner
// copies hook binaries and delta-registers them in ~/.claude/settings.json.

describe('applyOverdeckHookRegistrations', () => {
  const binDir = '/home/user/.overdeck/bin';

  it('registers every table entry into empty settings', () => {
    const settings: ClaudeSettings = {};
    const { added, removed } = applyOverdeckHookRegistrations(settings, binDir);

    expect(removed).toEqual([]);
    expect(added).toHaveLength(OVERDECK_HOOK_REGISTRATIONS.length);
    expect(settings.hooks?.PreToolUse?.some((entry) =>
      entry.hooks.some((hook) => hook.command === join(binDir, 'auto-approve-hook')))).toBe(true);
    expect(settings.hooks?.PermissionRequest?.some((entry) =>
      entry.hooks.some((hook) => hook.command === join(binDir, 'permission-event-hook')))).toBe(true);
  });

  it('is idempotent', () => {
    const settings: ClaudeSettings = {};
    applyOverdeckHookRegistrations(settings, binDir);

    const second = applyOverdeckHookRegistrations(settings, binDir);
    expect(second.added).toEqual([]);
    expect(second.removed).toEqual([]);
  });

  it('preserves user customizations and unknown top-level keys', () => {
    const settings: ClaudeSettings = {
      statusLine: { type: 'command', command: 'my-statusline' },
      hooks: {
        PreToolUse: [
          { matcher: 'MyTool', hooks: [{ type: 'command', command: '/custom/hook' }] },
        ],
      },
    };
    applyOverdeckHookRegistrations(settings, binDir);

    expect(settings.statusLine).toEqual({ type: 'command', command: 'my-statusline' });
    expect(settings.hooks?.PreToolUse?.[0]).toEqual(
      { matcher: 'MyTool', hooks: [{ type: 'command', command: '/custom/hook' }] },
    );
  });

  it('prunes stale pre-rename hook twins while registering', () => {
    const settings: ClaudeSettings = {
      hooks: {
        Stop: [
          { matcher: '.*', hooks: [{ type: 'command', command: `/home/user/.${LEGACY_HOOK_BIN_SEGMENT}/stop-hook` }] },
        ],
      },
    };
    const { added, removed } = applyOverdeckHookRegistrations(settings, binDir);

    expect(removed).toContain('Stop:stop-hook');
    expect(added).toContain('Stop:stop-hook');
    expect(settings.hooks?.Stop?.some((entry) =>
      entry.hooks.some((hook) => hook.command.includes(LEGACY_HOOK_BIN_SEGMENT)))).toBe(false);
  });

  // PAN-3956 D9 / FR-11: Overdeck never installs the Herdr claude integration,
  // but an operator may. Its SessionStart entry must survive `pan sync`, and
  // Overdeck's own SessionStart hook registers beside it (both fire in parallel).
  describe('coexists with the Herdr claude integration', () => {
    const herdrEntry = {
      matcher: '',
      hooks: [{ type: 'command', command: '/home/op/.claude/hooks/herdr-agent-state.sh', timeout: 10 }],
    };

    it('keeps the foreign Herdr SessionStart entry byte-identical and adds Overdeck\'s beside it', () => {
      const settings: ClaudeSettings = {
        hooks: { SessionStart: [structuredClone(herdrEntry)] },
      };
      const before = JSON.stringify(herdrEntry);

      const first = applyOverdeckHookRegistrations(settings, '/home/op/.overdeck/bin');
      expect(first.added).toContain('SessionStart:session-start-hook');
      expect(first.removed).toEqual([]);
      expect(JSON.stringify(settings.hooks?.SessionStart?.[0])).toBe(before);
      expect(settings.hooks?.SessionStart?.some((entry) =>
        entry.hooks.some((hook) => hook.command === '/home/op/.overdeck/bin/session-start-hook'))).toBe(true);

      const second = applyOverdeckHookRegistrations(settings, '/home/op/.overdeck/bin');
      expect(second).toEqual({ added: [], removed: [] });
      expect(JSON.stringify(settings.hooks?.SessionStart?.[0])).toBe(before);
      expect(settings.hooks?.SessionStart).toHaveLength(2);
    });
  });
});

describe('provisionClaudeHooks', () => {
  let tmpRoot: string;
  let settingsPath: string;
  let binDir: string;
  // PAN-6079: bundles are build output; tests inject stubs instead of reading a build.
  let bundlesDir: string;

  beforeEach(() => {
    tmpRoot = join(tmpdir(), `hooks-prov-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(tmpRoot, '.claude'), { recursive: true });
    settingsPath = join(tmpRoot, '.claude', 'settings.json');
    binDir = join(tmpRoot, 'bin');
    bundlesDir = join(tmpRoot, 'built-hooks');
    mkdirSync(bundlesDir, { recursive: true });
    for (const name of HOOK_BUNDLE_NAMES) writeFileSync(join(bundlesDir, name), `// stub ${name}\n`);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // This repo has real sync-sources/hooks and jq installed, so the provisioner
  // exercises its true happy path against injected settings/bin locations.
  it('copies all hook binaries and registers hooks into fresh settings', async () => {
    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.binariesSynced).toBe(HOOK_SCRIPT_NAMES.length);
    expect(readdirSync(binDir)).toEqual(expect.arrayContaining(['auto-approve-hook', 'pan-hook-lib.sh']));

    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as ClaudeSettings;
    expect(written.hooks?.PreToolUse?.some((entry) =>
      entry.hooks.some((hook) => hook.command === join(binDir, 'auto-approve-hook')))).toBe(true);
  });

  it('registers the SubagentStop cost hook and copies its script (PAN-6221)', async () => {
    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(result.ok).toBe(true);
    expect(readdirSync(binDir)).toContain('subagent-stop-hook');
    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as ClaudeSettings;
    const commands = (written.hooks?.SubagentStop ?? []).flatMap((entry) => entry.hooks.map((hook) => hook.command));
    expect(commands.some((command) => command.endsWith('/bin/subagent-stop-hook'))).toBe(true);
  });

  it('is a no-op on the second run (no write, no backup)', async () => {
    await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });
    const before = readFileSync(settingsPath, 'utf-8');

    const second = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(second.ok).toBe(true);
    expect(second.changed).toBe(false);
    expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
    // Fresh install: the first run had no pre-existing file to back up, and
    // the no-op second run must not create one either.
    const backups = readdirSync(join(tmpRoot, '.claude')).filter((name) => name.includes('.pan-backup-'));
    expect(backups).toHaveLength(0);
  });

  // PAN-6656: a missing jq (probed, not shelled out to) still skips provisioning...
  it('skips provisioning when the jq probe reports missing', async () => {
    const jqProbe = async (): Promise<JqState> => ({ state: 'missing' });

    const result = await provisionClaudeHooks({ settingsPath, binDir, jqProbe });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('jq is not installed');
  });

  // ...but a managed jq off the process PATH (every local launch puts the shim dir on
  // PATH, so this still works for the agents that actually run the hooks) is accepted.
  it('accepts a managed jq that is not on the process PATH', async () => {
    const jqProbe = async (): Promise<JqState> => ({ state: 'managed', path: '/x/cli-bin/jq', version: 'jq-1.8.1' });

    const result = await provisionClaudeHooks({ settingsPath, binDir, jqProbe });

    expect(result.ok).toBe(true);
    expect(result.reason ?? '').not.toContain('jq');
  });

  it('refuses to write over an unparseable settings.json (PAN-1137)', async () => {
    writeFileSync(settingsPath, '{ not json');

    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not valid JSON');
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{ not json');
  });

  it('backs up an existing settings.json before writing', async () => {
    writeFileSync(settingsPath, JSON.stringify({ statusLine: { command: 'keep-me' } }));

    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(result.ok).toBe(true);
    const backups = readdirSync(join(tmpRoot, '.claude')).filter((name) => name.includes('.pan-backup-'));
    expect(backups).toHaveLength(1);
    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as ClaudeSettings;
    expect(written.statusLine).toEqual({ command: 'keep-me' });
    expect(existsSync(join(binDir, 'record-cost-event.js'))).toBe(true);
  });

  it('replaces an existing hook binary atomically (PAN-6029): a held fd keeps the old bytes', async () => {
    mkdirSync(binDir, { recursive: true });
    const scriptName = 'auto-approve-hook';
    const targetPath = join(binDir, scriptName);
    writeFileSync(targetPath, 'sentinel-old-bytes');
    const oldInode = statSync(targetPath).ino;
    const fd = openSync(targetPath, 'r');
    try {
      const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

      expect(result.ok).toBe(true);
      const buf = Buffer.alloc(4096);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      expect(buf.subarray(0, bytesRead).toString('utf-8')).toBe('sentinel-old-bytes');
      expect(readFileSync(targetPath, 'utf-8')).not.toBe('sentinel-old-bytes');
      expect(statSync(targetPath).ino).not.toBe(oldInode);
      expect(readdirSync(binDir).some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  // Regression: tests that reach the spawn path with a temp OVERDECK_HOME used
  // to append temp-bin hook entries into the developer's REAL settings.json —
  // one /tmp/pan-agent-role-* linear-mcp-auth-hook pair per run — which then
  // fired "not found" PostToolUse errors in every live Claude session.
  it('never touches the real ~/.claude/settings.json when called with defaults under vitest', async () => {
    const result = await provisionClaudeHooks();

    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.binariesSynced).toBe(0);
    expect(result.reason).toContain('test runner');
  });

  it('copies the hook bundles from bundlesDir (PAN-6079)', async () => {
    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir });

    expect(result.ok).toBe(true);
    expect(result.missingBundles).toEqual([]);
    for (const name of HOOK_BUNDLE_NAMES) {
      expect(readFileSync(join(binDir, name), 'utf-8')).toBe(`// stub ${name}\n`);
    }
  });

  it('skips bundles that are not built and keeps the deployed copy (PAN-6079)', async () => {
    const emptyBundles = join(tmpRoot, 'empty-built-hooks');
    mkdirSync(emptyBundles, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'record-cost-event.js'), 'deployed-bytes');

    const result = await provisionClaudeHooks({ settingsPath, binDir, bundlesDir: emptyBundles });

    expect(result.ok).toBe(true);
    expect(result.missingBundles).toEqual(['record-cost-event.js', 'gh-issue-trailer-hook.js', 'semgrep-edit-hook.js', 'statusline.cjs']);
    expect(result.binariesSynced).toBe(HOOK_SCRIPT_NAMES.length - HOOK_BUNDLE_NAMES.length);
    expect(readFileSync(join(binDir, 'record-cost-event.js'), 'utf-8')).toBe('deployed-bytes');
    expect(existsSync(join(binDir, 'pan-hook-lib.sh'))).toBe(true);
  });
});
