/** PAN-8238: an installed program counts when it starts. Real scripts, real processes. */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { programStarts, versionCall } from '../program-starts.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-8238-program-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const program = (body: string, mode = 0o755): string => {
  const path = join(dir, 'agent');
  writeFileSync(path, body, { mode });
  return path;
};
/** Writes one line for each start, then does `then`. */
const counting = (then: string) => program(`#!/bin/sh\necho "$1" >> "${join(dir, 'starts')}"\n${then}\n`);
const starts = () => readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n');

describe('versionCall (PAN-8322)', () => {
  it('shows no window, and waits longer on Windows only', () => {
    expect(versionCall(4_000, 'win32')).toEqual({ timeout: 20_000, windowsHide: true });
    expect(versionCall(4_000, 'linux')).toEqual({ timeout: 4_000, windowsHide: true });
  });
});

describe('programStarts', () => {
  it('asks with --version, and not again while the file is the same', async () => {
    const path = counting('echo 1.0.0');
    expect(await programStarts(path)).toBe(true);
    expect(await programStarts(path)).toBe(true);
    expect(starts()).toEqual(['--version']);

    appendFileSync(path, 'exit 1\n');
    expect(await programStarts(path)).toBe(false);
  });

  it('says no for an error, and asks again the next time', async () => {
    const path = counting('exit 1');
    expect(await programStarts(path)).toBe(false);
    expect(await programStarts(path)).toBe(false);
    expect(starts()).toHaveLength(2);
  });

  it('says no for a file that cannot be started and for one that is not there', async () => {
    expect(await programStarts(program('Error: claude native binary not installed.\n', 0o644))).toBe(false);
    expect(await programStarts(join(dir, 'gone'))).toBe(false);
  });

  it('says yes when no answer comes in time, and asks again the next time', async () => {
    const path = counting('exec sleep 30');
    expect(await programStarts(path, 500)).toBe(true);
    expect(await programStarts(path, 500)).toBe(true);
    expect(starts()).toHaveLength(2);
  });
});
