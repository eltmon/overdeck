/** PAN-6872: the git guard a relaunched agent gets comes from `worker.json` and fails closed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { relaunchGitGuardMode } from '../git-guard-mode.js';
import { workerDir, workerFactsPath } from '../ids.js';

const WORKER = 'agent-pan-6872-worker-1';
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6872-mode-'));
  vi.stubEnv('OVERDECK_HOME', home);
  mkdirSync(workerDir(WORKER), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('relaunchGitGuardMode', () => {
  it('gives a worker the default guard only when its facts say it is writable', () => {
    writeFileSync(workerFactsPath(WORKER), '{"readOnly":false}');
    expect(relaunchGitGuardMode(WORKER, 'worker')).toBe('default');
    writeFileSync(workerFactsPath(WORKER), '{"readOnly":true}');
    expect(relaunchGitGuardMode(WORKER, 'worker')).toBe('read-only');
  });

  it.each(['{', '{}', 'null', '{"readOnly":"false"}'])('gives a worker the read-only guard when its facts are %s', (facts) => {
    writeFileSync(workerFactsPath(WORKER), facts);
    expect(relaunchGitGuardMode(WORKER, 'worker')).toBe('read-only');
  });

  it('gives a worker the read-only guard when worker.json is missing', () => {
    expect(relaunchGitGuardMode(WORKER, 'worker')).toBe('read-only');
  });

  it('knows a worker by its id when the caller has no role, or the wrong one', () => {
    expect(relaunchGitGuardMode(WORKER)).toBe('read-only');
    expect(relaunchGitGuardMode(WORKER, 'work')).toBe('read-only');
  });

  it('leaves every other agent on the default guard', () => {
    expect(relaunchGitGuardMode('agent-pan-6872', 'work')).toBe('default');
    expect(relaunchGitGuardMode('agent-pan-6872-slot-1')).toBe('default');
    expect(relaunchGitGuardMode('agent-pan-6872-review', 'review')).toBe('default');
  });
});
