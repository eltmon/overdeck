/**
 * PAN-6441 FR-5: findSessionFile probes `<projectDir>/<sessionId>.jsonl` in
 * each Claude project directory instead of listing and sorting every
 * transcript. The newest copy still wins when several directories hold it.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findSessionFile } from '../../../../src/lib/cloister/specialists-status.js';

let tempHome: string;
let originalClaudeProjectsDir: string | undefined;

function session(dir: string, name: string, mtimeSeconds = 1_000): string {
  const projectDir = join(process.env.CLAUDE_PROJECTS_DIR!, dir);
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, name);
  writeFileSync(path, '{}\n');
  utimesSync(path, mtimeSeconds, mtimeSeconds);
  return path;
}

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pan-6441-find-'));
  originalClaudeProjectsDir = process.env.CLAUDE_PROJECTS_DIR;
  process.env.CLAUDE_PROJECTS_DIR = join(tempHome, 'projects');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalClaudeProjectsDir === undefined) delete process.env.CLAUDE_PROJECTS_DIR;
  else process.env.CLAUDE_PROJECTS_DIR = originalClaudeProjectsDir;
  rmSync(tempHome, { recursive: true, force: true });
});

describe('findSessionFile (PAN-6441)', () => {
  it('findSessionFile locates <sessionId>.jsonl across project dirs without scanning unrelated files', () => {
    for (let i = 0; i < 20; i += 1) session('-p1', `other-${i}.jsonl`);
    const wanted = session('-p2', 'abc-123.jsonl');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    expect(findSessionFile('abc-123')).toBe(wanted);
    // Only the projects root is listed, never a project directory's transcripts.
    expect(readdirSpy.mock.calls.map((call) => String(call[0]))).toEqual([process.env.CLAUDE_PROJECTS_DIR]);
  });

  it('returns the newest copy when several project dirs hold the session', () => {
    session('-p1', 'dup.jsonl', 1_000);
    const newer = session('-p2', 'dup.jsonl', 5_000);
    session('-p3', 'dup.jsonl', 2_000);

    expect(findSessionFile('dup')).toBe(newer);
  });

  it('findSessionFile rejects path traversal ids and returns null when absent', () => {
    session('-p1', 'present.jsonl');
    mkdirSync(join(tempHome, 'outside'), { recursive: true });
    writeFileSync(join(tempHome, 'outside', 'secret.jsonl'), '{}\n');

    expect(findSessionFile('../../outside/secret')).toBeNull();
    expect(findSessionFile('..\\outside\\secret')).toBeNull();
    expect(findSessionFile('')).toBeNull();
    expect(findSessionFile('missing')).toBeNull();
  });
});
