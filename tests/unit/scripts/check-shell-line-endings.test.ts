/** PAN-8131: the Windows build stops at a packed shell file that bash cannot run. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const desktop = join(__dirname, '../../../apps/desktop');
const script = join(desktop, 'scripts/check-shell-line-endings.mjs');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pan-8131-eol-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const check = (...folders: string[]) => spawnSync(process.execPath, [script, ...folders], { cwd: root, encoding: 'utf8' });

describe('check-shell-line-endings', () => {
  it.each([
    ['by its name', 'sync-sources/hooks/run.sh', 'echo hi\r\n'],
    ['by a bash shebang', 'cli/bin/pan-hook', '#!/usr/bin/env bash\r\necho hi\r\n'],
    ['by an sh shebang, with one bad line', 'server/tool', '#!/bin/sh\necho hi\r\necho ho\n'],
    ['by a zsh shebang with a flag', 'cli/z', '#!/bin/zsh -f\r\n'],
  ])('refuses a CRLF shell file it knows %s, and names it', (_how, path, text) => {
    put(path, text);
    put('good/ok.sh', 'echo hi\n');
    const result = check(path.split('/')[0]!, 'good');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(join(...path.split('/')));
    expect(result.stderr).not.toContain('ok.sh');
  });

  it('accepts LF shell files, CRLF files that are no shell files, and node_modules', () => {
    put('cli/ok.sh', '#!/bin/bash\necho hi\n');
    put('cli/notes.md', 'Run it with bash.\r\n');
    put('cli/tool.py', '#!/usr/bin/env python3\r\n');
    put('cli/fishy', '#!/usr/bin/fish\r\n');
    put('cli/node_modules/pkg/install.sh', 'echo hi\r\n');
    expect(check('cli')).toMatchObject({ status: 0, stderr: '' });
  });

  it('is an error when a folder is missing', () => {
    expect(check('nothing').status).not.toBe(0);
  });

  it('runs in dist:win on the staged folders, before electron-builder', () => {
    const { scripts } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
    const steps = scripts['dist:win'].split(' && ');
    const at = steps.indexOf('node scripts/check-shell-line-endings.mjs sync-sources cli server resources');
    expect(at).toBeGreaterThan(steps.indexOf('node scripts/prepare-server-resources.mjs'));
    expect(at).toBeLessThan(steps.findIndex((step: string) => step.startsWith('electron-builder')));
  });
});
