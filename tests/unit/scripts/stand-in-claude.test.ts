/** PAN-531: the stand-in for Claude Code that the Windows workflow compiles to claude.exe. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const standIn = join(root, 'scripts', 'windows', 'stand-in-claude.ts');
let home: string;

beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'stand-in-'))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const run = (args: string[], input = '') => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), standIn, ...args], {
  cwd: home, encoding: 'utf8', input, env: { ...process.env, HOME: home, USERPROFILE: home },
});

describe('the stand-in for Claude Code', () => {
  it('prints a Claude Code version, and exits 0 on any other subcommand', () => {
    expect(run(['--version']).stdout).toBe('2.1.358 (Claude Code)\n');
    expect(run(['mcp', 'list'])).toMatchObject({ status: 0, stdout: '' });
  });

  it('answers each line, and --resume continues the transcript of --session-id', () => {
    expect(run(['--session-id', 'abc'], 'one\ntwo\n').stdout).toContain('fake-reply:two');
    run(['--resume', 'abc'], '\x1b[200~three\x1b[201~\r');

    const projects = join(home, '.claude', 'projects');
    expect(readdirSync(projects)).toEqual([home.replace(/[^a-zA-Z0-9-]/g, '-')]);
    const lines = readFileSync(join(projects, readdirSync(projects)[0]!, 'abc.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(new Set(lines.map((line) => line.sessionId))).toEqual(new Set(['abc']));
    expect(lines.filter((line) => line.type === 'assistant').map((line) => line.message.content[0].text))
      .toEqual(['stand-in ready', 'fake-reply:one', 'fake-reply:two', 'fake-reply:three']);
  });
});
