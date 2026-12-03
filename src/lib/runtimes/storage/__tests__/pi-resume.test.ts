/** PAN-5852 P-1: which Pi session a resumed conversation reopens. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { piResumeSessionId } from '../pi.js';

let agentDir: string;

function session(name: string, mtimeSeconds: number): void {
  const path = join(agentDir, 'sessions', name);
  writeFileSync(path, '{"type":"session"}\n');
  utimesSync(path, mtimeSeconds, mtimeSeconds);
}

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'pan-pi-resume-'));
  mkdirSync(join(agentDir, 'sessions'));
});

afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

describe('piResumeSessionId (PAN-5852 P-1)', () => {
  it('resumes the locator when it names the newest session file (a rewind or fork copy)', async () => {
    session('2026-12-02T12-00-00-000Z_old-session.jsonl', 1_000);
    session('2026-12-02T12-05-00-000Z_cut-copy.jsonl', 2_000);
    await expect(piResumeSessionId(agentDir, 'cut-copy', 'old-session')).resolves.toBe('cut-copy');
  });

  it('keeps the latest indexed session when the locator is not the newest file', async () => {
    session('2026-12-02T12-00-00-000Z_stale-locator.jsonl', 1_000);
    session('2026-12-02T12-05-00-000Z_current.jsonl', 2_000);
    await expect(piResumeSessionId(agentDir, 'stale-locator', 'current')).resolves.toBe('current');
  });

  it('keeps the latest indexed session when the locator names no Pi file', async () => {
    session('2026-12-02T12-00-00-000Z_current.jsonl', 1_000);
    await expect(piResumeSessionId(agentDir, 'random-claude-uuid', 'current')).resolves.toBe('current');
    await expect(piResumeSessionId(agentDir, null, null)).resolves.toBeUndefined();
  });
});
