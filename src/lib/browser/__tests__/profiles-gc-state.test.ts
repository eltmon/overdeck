import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6044 security review: the managed-profile GC deletes only when an owner is known to be
// gone; a missing or unreadable projects.yaml, or any lookup error, means keep ('unknown').

const projectsMock = vi.hoisted(() => ({
  config: null as null | { projects: Record<string, { path?: string }> },
  fail: false,
  resolved: null as null | { projectKey: string },
}));

vi.mock('../../projects.js', () => ({
  loadProjectsConfig: () =>
    projectsMock.fail ? Effect.fail(new Error('projects.yaml is not valid YAML')) : Effect.succeed(projectsMock.config ?? { projects: {} }),
  resolveProjectFromIssue: () => (projectsMock.fail ? Effect.fail(new Error('boom')) : Effect.succeed(projectsMock.resolved)),
}));

import { defaultProjectState, defaultWorkspaceState } from '../profiles.js';

describe('managed-profile owner lookups (PAN-6044)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-6044-gc-state-'));
    projectsMock.config = null;
    projectsMock.fail = false;
    projectsMock.resolved = null;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('a missing (empty) projects.yaml makes every owner unknown', async () => {
    expect(await defaultProjectState('overdeck')).toBe('unknown');
    expect(await defaultWorkspaceState('PAN-1')).toBe('unknown');
  });

  it('an unreadable projects.yaml makes every owner unknown', async () => {
    projectsMock.fail = true;
    expect(await defaultProjectState('overdeck')).toBe('unknown');
    expect(await defaultWorkspaceState('PAN-1')).toBe('unknown');
  });

  it('a registered project is present and an unregistered one is gone', async () => {
    projectsMock.config = { projects: { overdeck: { path: root } } };
    expect(await defaultProjectState('overdeck')).toBe('present');
    expect(await defaultProjectState('acme')).toBe('gone');
  });

  it('an issue whose project cannot be resolved is unknown', async () => {
    projectsMock.config = { projects: { overdeck: { path: root } } };
    expect(await defaultWorkspaceState('ZZZ-1')).toBe('unknown');
  });

  it("an issue's workspace directory is present, and gone only when it does not exist", async () => {
    projectsMock.config = { projects: { overdeck: { path: root } } };
    projectsMock.resolved = { projectKey: 'overdeck' };
    expect(await defaultWorkspaceState('PAN-1')).toBe('gone');
    mkdirSync(join(root, 'workspaces', 'feature-pan-1'), { recursive: true });
    expect(await defaultWorkspaceState('PAN-1')).toBe('present');
  });
});
