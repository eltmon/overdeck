/**
 * Local plan store (PAN-7128): item status and the approved plan of an
 * operator-push issue live under `<OVERDECK_HOME>/local-plans/<ISSUE>/`, and
 * the store directory's existence switches `continueStatePath` and plan lookup.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { continueStatePath, readItemStatuses } from '../continue-state.js';
import { findPlan, findPlanSync } from '../io.js';
import {
  hasLocalPlan,
  localPlanContinuePath,
  localPlanDir,
  localPlanSpecPath,
  removeLocalPlan,
  writeLocalPlanSpec,
} from '../local-plan-store.js';

const ISSUE_ID = 'PAN-100';
let root: string;
let home: string;
let workspace: string;
let savedHome: string | undefined;

function specJson(id = 'pan-100'): string {
  return JSON.stringify({
    xBRIEFInfo: { version: '0.8' },
    plan: { id, title: 'Local plan', status: 'running', items: [{ id: 'item-a', title: 'A', status: 'pending' }] },
  });
}

function continueJson(statuses: Record<string, string>): string {
  return JSON.stringify({
    version: '1',
    issueId: ISSUE_ID,
    created: '2026-12-23T00:00:00Z',
    updated: '2026-12-23T00:00:00Z',
    gitState: {},
    decisions: [],
    hazards: [],
    resumePoint: null,
    sessionHistory: [],
    items: Object.fromEntries(Object.entries(statuses).map(([key, status]) => [key, { status }])),
  });
}

beforeEach(() => {
  root = join(tmpdir(), `pan-7128-local-plan-${process.pid}-${Math.random().toString(36).slice(2)}`);
  home = join(root, 'home');
  workspace = join(root, 'project', 'workspaces', 'feature-pan-100');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  savedHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

describe('local plan store paths', () => {
  it('builds every path under <OVERDECK_HOME>/local-plans/<ISSUE>', () => {
    expect(localPlanDir('pan-100')).toBe(join(home, 'local-plans', 'PAN-100'));
    expect(localPlanSpecPath(ISSUE_ID)).toBe(join(home, 'local-plans', 'PAN-100', 'spec.xbrief.json'));
    expect(localPlanContinuePath(ISSUE_ID)).toBe(join(home, 'local-plans', 'PAN-100', 'continue.xbrief.json'));
    expect(hasLocalPlan(ISSUE_ID)).toBe(false);
  });

  it('writes the spec into a new directory and removes only that directory', () => {
    writeLocalPlanSpec(ISSUE_ID, specJson());
    expect(hasLocalPlan(ISSUE_ID)).toBe(true);
    expect(readFileSync(localPlanSpecPath(ISSUE_ID), 'utf-8')).toBe(specJson());
    expect(readdirSync(localPlanDir(ISSUE_ID))).toEqual(['spec.xbrief.json']);
    writeLocalPlanSpec('PAN-101', specJson('pan-101'));
    removeLocalPlan(ISSUE_ID);
    expect(hasLocalPlan(ISSUE_ID)).toBe(false);
    expect(hasLocalPlan('PAN-101')).toBe(true);
  });

  it('is not a store when the path is a file, not a directory', () => {
    mkdirSync(join(home, 'local-plans'), { recursive: true });
    writeFileSync(join(home, 'local-plans', 'PAN-100'), 'not a store');
    expect(hasLocalPlan(ISSUE_ID)).toBe(false);
  });

  it('throws for an id that does not parse and touches no file (ac4)', () => {
    for (const bad of ['../etc', 'PAN-1/../../x', '', 'not an id']) {
      expect(() => writeLocalPlanSpec(bad, specJson())).toThrow(/not an issue id/);
      expect(() => removeLocalPlan(bad)).toThrow(/not an issue id/);
      expect(hasLocalPlan(bad)).toBe(false);
    }
    expect(readdirSync(home)).toEqual([]);
  });
});

describe('continueStatePath with a local plan store', () => {
  it('returns <planHome>/.pan/continues/<ISSUE>.xbrief.json when no store exists (ac2)', () => {
    expect(continueStatePath(workspace, 'pan-100')).toBe(join(workspace, '.pan', 'continues', 'PAN-100.xbrief.json'));
  });

  it('reads statuses from the store after the workspace .pan folder is deleted (ac1)', () => {
    mkdirSync(join(workspace, '.pan', 'continues'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'continues', 'PAN-100.xbrief.json'), continueJson({ 'item-a': 'pending' }));
    writeLocalPlanSpec(ISSUE_ID, specJson());
    writeFileSync(localPlanContinuePath(ISSUE_ID), continueJson({ 'item-a': 'completed' }));
    rmSync(join(workspace, '.pan'), { recursive: true, force: true });

    expect(continueStatePath(workspace, ISSUE_ID)).toBe(localPlanContinuePath(ISSUE_ID));
    expect(readItemStatuses(workspace, ISSUE_ID)).toEqual({ 'item-a': 'completed' });
  });
});

describe('findPlan with a local plan store', () => {
  it('returns the store spec before any workspace draft when no checkout has a spec (ac3)', async () => {
    const draftDir = join(workspace, '.overdeck');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'spec.vbrief.json'), specJson());
    writeLocalPlanSpec(ISSUE_ID, specJson());

    expect(findPlanSync(workspace)).toBe(localPlanSpecPath(ISSUE_ID));
    expect(await Effect.runPromise(findPlan(workspace))).toBe(localPlanSpecPath(ISSUE_ID));
  });

  it('falls through to the workspace draft when the store has no spec', async () => {
    const draftDir = join(workspace, '.overdeck');
    mkdirSync(draftDir, { recursive: true });
    const draft = join(draftDir, 'spec.vbrief.json');
    writeFileSync(draft, specJson());
    mkdirSync(localPlanDir(ISSUE_ID), { recursive: true });

    expect(existsSync(localPlanSpecPath(ISSUE_ID))).toBe(false);
    expect(findPlanSync(workspace)).toBe(draft);
    expect(await Effect.runPromise(findPlan(workspace))).toBe(draft);
  });
});
