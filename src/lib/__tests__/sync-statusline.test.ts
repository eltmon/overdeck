import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { syncStatusline } from '../statusline-sync.js';

const OLD_SCRIPT = '#!/usr/bin/env bash\n# Claude Code status line — all available info + plan usage limits\n';

let root: string;
let claudeDir: string;
let settingsPath: string;
let oldPath: string;
let script: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sync statusline '));
  claudeDir = join(root, '.claude');
  settingsPath = join(claudeDir, 'settings.json');
  oldPath = join(claudeDir, 'statusline-command.sh');
  script = join(root, 'bin', 'statusline.cjs');
  for (const dir of [claudeDir, join(root, 'built')]) mkdirSync(dir);
  writeFileSync(join(root, 'built', 'statusline.cjs'), '// built\n');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const sync = (platform: NodeJS.Platform = 'linux') => syncStatusline({ claudeDir, binDir: join(root, 'bin'), bundlesDir: join(root, 'built'), platform });
const put = (settings: unknown) => writeFileSync(settingsPath, JSON.stringify(settings));
const statusLine = () => (JSON.parse(readFileSync(settingsPath, 'utf8')) as { statusLine: { type: string; command: string; padding?: number } }).statusLine;

describe('syncStatusline (PAN-8130 D-9)', () => {
  it('installs the program and registers it, also without a settings file, and writes nothing the second time', () => {
    expect(sync()).toEqual({ synced: ['claude'], errors: [] });
    expect(readFileSync(script, 'utf8')).toBe('// built\n');
    expect(statusLine()).toEqual({ type: 'command', padding: 0, command: expect.stringMatching(/^N='.*'; \[ -x "\$N" \] \|\| N=node; exec "\$N" '.*statusline\.cjs'$/) });

    const before = statSync(settingsPath).mtimeMs;
    expect(sync()).toEqual({ synced: ['claude'], errors: [] });
    expect(statSync(settingsPath).mtimeMs).toBe(before);
    expect(readdirSync(claudeDir)).toEqual(['settings.json']);
  });

  it('replaces the bash script of Overdeck, keeps the other settings, and leaves the file', () => {
    for (const command of [oldPath, `bash "${oldPath}"`, '~/.claude/statusline-command.sh']) {
      writeFileSync(oldPath, OLD_SCRIPT);
      put({ theme: 'dark', statusLine: { type: 'command', command, padding: 2 } });
      sync();
      expect(statusLine()).toEqual({ type: 'command', padding: 2, command: expect.stringContaining(script) });
      expect(readFileSync(settingsPath, 'utf8')).toContain('"theme": "dark"');
      expect(readFileSync(oldPath, 'utf8')).toBe(OLD_SCRIPT);
    }
  });

  it('leaves the status line of the user', () => {
    writeFileSync(oldPath, '#!/bin/bash\n# mine\n');
    for (const line of [{ type: 'command', command: '~/my-line.sh' }, { type: 'command', command: oldPath }, { type: 'static', text: 'x' }]) {
      put({ statusLine: line });
      const before = readFileSync(settingsPath, 'utf8');
      expect(sync()).toEqual({ synced: ['claude'], errors: [] });
      expect(readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  it('leaves a settings file that it cannot read, and says so', () => {
    writeFileSync(settingsPath, '{ "hooks": ');
    expect(sync()).toMatchObject({ synced: [], errors: [expect.stringContaining('claude: ')] });
    expect(readFileSync(settingsPath, 'utf8')).toBe('{ "hooks": ');
  });

  it('does nothing when the program is not built', () => {
    rmSync(join(root, 'built'), { recursive: true });
    expect(sync()).toEqual({ synced: [], errors: [] });
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('registers a form that Git Bash and PowerShell both run on Windows', () => {
    sync('win32');
    expect(statusLine().command).toBe(`node "${script}"`);
  });
});
