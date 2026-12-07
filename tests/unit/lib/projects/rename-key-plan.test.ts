/**
 * PAN-6230 FR-2 (W17): planning a project key rename validates the new key,
 * detects resume mode from `former_keys`, refuses a live dashboard outside a
 * dry run, and collects each step's preflight without writing anything.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { findProjectByFormerKey, formerKeysOf } from '../../../../src/lib/projects/former-keys.js';
import { planProjectKeyRename } from '../../../../src/lib/projects/rename-key/plan.js';
import { ProjectKeyRenameError, type RenameKeyStep } from '../../../../src/lib/projects/rename-key/types.js';

let home: string;

function writeRegistry(yaml: string): void {
  writeFileSync(join(home, 'projects.yaml'), yaml, 'utf-8');
}

const REGISTRY = `projects:
  old-key:
    name: overdeck
    path: /p/overdeck
  krux:
    name: Krux App
    path: /p/krux
`;

const noDashboard = async () => false;

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProjectKeyRenameError) return error.reason;
    throw error;
  }
  return 'resolved';
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-plan-'));
  writeRegistry(REGISTRY);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('former_keys helpers', () => {
  it('reads string items only and finds the current key for a former key', () => {
    expect(formerKeysOf({ former_keys: ['a', 3, 'b'] })).toEqual(['a', 'b']);
    expect(formerKeysOf({ former_keys: 'a' })).toEqual([]);
    expect(findProjectByFormerKey({ cur: { former_keys: ['old'] }, other: {} }, 'old')).toBe('cur');
    expect(findProjectByFormerKey({ cur: { former_keys: ['old'] } }, 'gone')).toBeNull();
  });

  it('survives a raw parse and re-serialization of projects.yaml (no normalization drops it)', () => {
    const text = stringifyYaml(parseYaml('projects:\n  cur:\n    name: n\n    path: /p\n    former_keys: [old]\n'));
    expect(formerKeysOf((parseYaml(text) as { projects: Record<string, unknown> }).projects['cur'])).toEqual(['old']);
  });
});

describe('planProjectKeyRename', () => {
  it('rejects an invalid new key', async () => {
    expect(await reason(planProjectKeyRename('old-key', 'Bad.Key', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard }))).toBe('invalid');
  });

  it('rejects an unknown old key', async () => {
    expect(await reason(planProjectKeyRename('nope', 'new-key', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard }))).toBe('not-found');
  });

  it('rejects a new key equal to another project\'s key or display name ignoring case, but accepts its own name', async () => {
    expect(await reason(planProjectKeyRename('old-key', 'krux', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard }))).toBe('conflict');
    writeRegistry(`${REGISTRY}  third:\n    name: Shiny\n    path: /p/shiny\n`);
    expect(await reason(planProjectKeyRename('old-key', 'shiny', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard }))).toBe('conflict');
    const own = await planProjectKeyRename('old-key', 'overdeck', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard });
    expect(own.ctx).toEqual({ oldKey: 'old-key', newKey: 'overdeck', overdeckHome: home, resume: false });
  });

  it('refuses a non-dry run while the dashboard answers, naming pan down; a dry run proceeds', async () => {
    const running = async () => true;
    let message = '';
    try {
      await planProjectKeyRename('old-key', 'overdeck', { dryRun: false, steps: [], overdeckHome: home, dashboardAnswers: running });
    } catch (error) {
      expect((error as ProjectKeyRenameError).reason).toBe('dashboard-running');
      message = (error as Error).message;
    }
    expect(message).toContain('pan down');
    await expect(planProjectKeyRename('old-key', 'overdeck', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: running }))
      .resolves.toMatchObject({ refusals: [] });
    await expect(planProjectKeyRename('old-key', 'overdeck', { dryRun: false, steps: [], overdeckHome: home, dashboardAnswers: noDashboard }))
      .resolves.toMatchObject({ refusals: [] });
  });

  it('detects resume mode when the old key is gone and the new key lists it in former_keys', async () => {
    writeRegistry('projects:\n  overdeck:\n    name: overdeck\n    path: /p/overdeck\n    former_keys: [old-key]\n');
    const plan = await planProjectKeyRename('old-key', 'overdeck', { dryRun: true, steps: [], overdeckHome: home, dashboardAnswers: noDashboard });
    expect(plan.ctx.resume).toBe(true);
  });

  it('collects every step preflight and turns refusals into named lines, writing nothing', async () => {
    const before = readFileSync(join(home, 'projects.yaml'), 'utf-8');
    const steps: RenameKeyStep[] = [
      { name: 'a', preflight: async () => ({ step: 'a', count: 2 }), apply: async () => { throw new Error('apply must not run'); } },
      { name: 'b', preflight: async () => ({ step: 'b', count: 0, refusal: 'target exists' }), apply: async () => { throw new Error('apply must not run'); } },
    ];
    const plan = await planProjectKeyRename('old-key', 'overdeck', { dryRun: true, steps, overdeckHome: home, dashboardAnswers: noDashboard });
    expect(plan.rows).toEqual([{ step: 'a', count: 2 }, { step: 'b', count: 0, refusal: 'target exists' }]);
    expect(plan.refusals).toEqual(['b: target exists']);
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toBe(before);
  });
});
