import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { removeAbandonedTestRoots } from '../helpers/abandoned-test-roots.js';

const NOW = Date.parse('2026-12-24T12:00:00Z');
let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'sweep-')); });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function folder(name: string, ageHours: number): string {
  const path = join(tmp, name);
  mkdirSync(path);
  writeFileSync(join(path, 'left.txt'), 'x');
  const at = new Date(NOW - ageHours * 3_600_000);
  utimesSync(path, at, at);
  return path;
}

describe('removeAbandonedTestRoots (PAN-7192)', () => {
  it('removes only the old folders of test runs', () => {
    const old = folder('pt-abc123', 25);
    const kept = [folder('pt-new456', 23), folder('pt-something-else', 48), folder('other-abc123', 48)];
    removeAbandonedTestRoots(tmp, NOW);
    expect(existsSync(old)).toBe(false);
    expect(kept.filter((path) => !existsSync(path))).toEqual([]);
  });

  it('keeps an old folder that a process uses', async () => {
    const used = folder('pt-used01', 48);
    // `cat` runs until its input ends.
    const child = spawn('cat', [], { env: { ...process.env, TMPDIR: used } });
    try {
      await once(child, 'spawn');
      removeAbandonedTestRoots(tmp, NOW);
      // Without /proc (macOS) nothing tells who uses it, and its age decides.
      expect(existsSync(used)).toBe(existsSync('/proc/self/environ'));
    } finally {
      child.kill();
    }
  });
});
