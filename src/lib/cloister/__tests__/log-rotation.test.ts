import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TEAM_AUDIT_FILE } from '../../teams/team-audit.js';
import { BUDGET_AUDIT_FILE } from '../budget-audit.js';
import { rotateLogs } from '../log-rotation.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-rotation-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const read = (name: string) => readFileSync(join(dir, name), 'utf-8');
const run = (maxBytes = 100) => rotateLogs({ dir, maxBytes, isPaused: () => false });

describe('rotateLogs (PAN-7193)', () => {
  it('keeps the old content in one .1 file and lets a program with the log open go on at the start', async () => {
    const old = 'old line\n'.repeat(20);
    const fd = openSync(join(dir, 'dashboard.log'), 'a');
    try {
      writeSync(fd, old);

      expect(await run()).toEqual(['Log rotation: moved 0 MiB of dashboard.log to dashboard.log.1']);
      writeSync(fd, 'new line\n');

      expect(read('dashboard.log')).toBe('new line\n');
      expect(read('dashboard.log.1')).toBe(old);
    } finally {
      closeSync(fd);
    }
  });

  it('works for a child process that got the log as its output', async () => {
    writeFileSync(join(dir, 'smee.log'), 'x'.repeat(200));
    const fd = openSync(join(dir, 'smee.log'), 'a');
    const child = spawn('sh', ['-c', 'echo before; read _; echo after'], { stdio: ['pipe', fd, 'ignore'] });
    closeSync(fd);

    await run();
    const closed = new Promise((resolve) => child.on('close', resolve));
    child.stdin!.end('\n');
    await closed;

    // Every line is in one of the two files, and no hole of zero bytes appears.
    const all = read('smee.log.1') + read('smee.log');
    expect(all).toBe(`${'x'.repeat(200)}before\nafter\n`);
    expect(read('smee.log').endsWith('after\n')).toBe(true);
  });

  it('replaces the previous copy, so a log never takes more than two files', async () => {
    for (const round of ['a', 'b', 'c']) {
      appendFileSync(join(dir, 'hooks.log'), round.repeat(150));
      await run();
    }
    expect(readdirSync(dir).sort()).toEqual(['hooks.log', 'hooks.log.1']);
    expect(read('hooks.log')).toBe('');
    expect(read('hooks.log.1')).toBe('c'.repeat(150));
  });

  it('leaves small logs, other files, folders and symlinks alone', async () => {
    writeFileSync(join(dir, 'small.log'), 'x'.repeat(100));
    writeFileSync(join(dir, 'sendkeys.jsonl'), 'y'.repeat(101));
    writeFileSync(join(dir, 'notes.txt'), 'z'.repeat(500));
    writeFileSync(join(dir, 'census.log.1'), 'z'.repeat(500));
    mkdirSync(join(dir, 'folder.log'));
    const outside = join(dir, 'folder.log', 'target');
    writeFileSync(outside, 'z'.repeat(500));
    symlinkSync(outside, join(dir, 'link.log'));

    expect(await run()).toHaveLength(1);

    expect(readdirSync(dir).sort()).toEqual([
      'census.log.1', 'folder.log', 'link.log', 'notes.txt', 'sendkeys.jsonl', 'sendkeys.jsonl.1', 'small.log',
    ]);
    expect(read('small.log')).toHaveLength(100);
    expect(readFileSync(outside, 'utf-8')).toHaveLength(500);
  });

  // Their history cannot be rebuilt, and the next `seq` is read from the file.
  it.each([TEAM_AUDIT_FILE, BUDGET_AUDIT_FILE, 'some-new-record.jsonl'])('never rotates %s, whatever its size', async (name) => {
    const lines = '{"seq":1}\n'.repeat(100);
    writeFileSync(join(dir, name), lines);

    expect(await run()).toEqual([]);

    expect(readdirSync(dir)).toEqual([name]);
    expect(read(name)).toBe(lines);
  });

  it('keeps the log and the previous copy when the copy cannot be made', async () => {
    writeFileSync(join(dir, 'deacon.log'), 'x'.repeat(200));
    writeFileSync(join(dir, 'deacon.log.1'), 'previous');
    mkdirSync(join(dir, 'deacon.log.1.partial'));

    const actions = await run();

    expect(actions[0]).toMatch(/^Log rotation: deacon\.log failed: /);
    expect(read('deacon.log')).toHaveLength(200);
    expect(read('deacon.log.1')).toBe('previous');
  });

  it('does nothing while the Deacon is paused, and nothing without a logs folder', async () => {
    writeFileSync(join(dir, 'deacon.log'), 'x'.repeat(200));

    expect(await rotateLogs({ dir, maxBytes: 100, isPaused: () => true })).toEqual([]);
    expect(await rotateLogs({ dir: join(dir, 'missing'), isPaused: () => false })).toEqual([]);

    expect(readdirSync(dir)).toEqual(['deacon.log']);
  });
});
