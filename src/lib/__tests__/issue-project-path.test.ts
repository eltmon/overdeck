/** PAN-7807: a ticket's folder comes from its own home, and an unclaimed prefix gives no folder. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../../tests/helpers/shared-prefix.js';
import { requireIssueProjectPath, requireIssueProjectRoot } from '../issue-home.js';
import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { userAccess } from '../user-access.js';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const fake = { ...os, homedir: () => home.dir || os.homedir() };
  return { ...fake, default: fake };
});
vi.mock('os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const fake = { ...os, homedir: () => home.dir || os.homedir() };
  return { ...fake, default: fake };
});

let root: string;
let cleanup: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7807-project-path-'));
  home.dir = root;
  mkdirSync(join(root, 'Projects'));
  const project = (key: string) => ({ path: join(root, key), issue_prefix: 'ACME', tracker: 'jira' as const });
  cleanup = seedSharedPrefix({ analytics: project('analytics'), monolith: project('monolith') }, { 'ACME-1': 'analytics', 'ACME-3': 'monolith' });
});
afterEach(() => {
  cleanup();
  home.dir = '';
  rmSync(userAccess().envFile, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('issueProjectPath', () => {
  it('returns the folder of the home of each ticket, not of the first project of the prefix', () => {
    expect(issueProjectPath('ACME-1')).toBe(join(root, 'analytics'));
    expect(issueProjectPath('acme-3')).toBe(join(root, 'monolith'));
    expect(issueProjectConfig('ACME-3')?.name).toBe('monolith');
    expect(requireIssueProjectPath('ACME-3')).toBe(join(root, 'monolith'));
  });

  it('gives the registered folder of the project, where its workspaces are, when issue_routing names another', () => {
    cleanup();
    const routed = { path: join(root, 'solo'), issue_prefix: 'SOLO', tracker: 'jira' as const, issue_routing: [{ default: true, path: join(root, 'solo', 'app') }] };
    cleanup = seedSharedPrefix({ solo: routed });
    expect(requireIssueProjectPath('SOLO-1')).toBe(join(root, 'solo', 'app'));
    expect(requireIssueProjectRoot('SOLO-1')).toBe(join(root, 'solo'));
    expect(() => requireIssueProjectRoot('NOPE-1')).toThrow('No registered project has the prefix NOPE of NOPE-1');
  });

  it('returns null for a ticket without a home, and the door names the projects', () => {
    expect(issueProjectPath('ACME-9')).toBeNull();
    expect(issueProjectConfig('ACME-9')).toBeNull();
    expect(() => requireIssueProjectPath('ACME-9')).toThrow(/analytics.*monolith.*pan project home ACME-9/s);
    expect(() => requireIssueProjectRoot('ACME-9')).toThrow(/analytics.*monolith.*pan project home ACME-9/s);
  });

  it('returns null for an unclaimed prefix, never ~/Projects or the current folder', () => {
    expect(homedir()).toBe(root);
    expect(issueProjectPath('NOPE-1')).toBeNull();
    expect(issueProjectConfig('NOPE-1')).toBeNull();
    expect(() => requireIssueProjectPath('NOPE-1')).toThrow('No registered project has the prefix NOPE of NOPE-1');
  });

  it('keeps the checkout of a GITHUB_REPOS repository whose prefix no project claims', () => {
    writeFileSync(userAccess().envFile, 'GITHUB_REPOS=acme-org/widgets-cli:WID\n');
    expect(issueProjectPath('WID-4')).toBeNull();
    mkdirSync(join(root, 'Projects', 'widgets'));
    expect(issueProjectPath('WID-4')).toBe(join(root, 'Projects', 'widgets'));
  });

  it('never gives a ticket without a home the checkout of a GITHUB_REPOS repository', () => {
    writeFileSync(userAccess().envFile, 'GITHUB_REPOS=acme-org/widgets:ACME\n');
    mkdirSync(join(root, 'Projects', 'widgets'));
    expect(issueProjectPath('ACME-9')).toBeNull();
  });
});
