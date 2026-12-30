/** PAN-8021: which projects, issues, folders and repositories stay on this computer. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-stays-local-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

const { invalidateProjectsConfigCache } = await import('../../projects.js');
const { folderStaysLocal, issueStaysLocal, staysLocalRepository, staysLocalUnsupported, targetRefOf } = await import('../stays-local.js');

const root = mkdtempSync(join(tmpdir(), 'pan-8021-projects-'));

function register(text: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), text);
  invalidateProjectsConfigCache();
}

beforeEach(() => {
  register(`projects:
  acme: { name: acme, path: ${root}/acme, issue_prefix: ACME, push_policy: never, github_repo: Own/Acme }
  open: { name: open, path: ${root}/open, issue_prefix: OPEN, github_repo: own/open }
  one: { name: one, path: ${root}/one, issue_prefix: ONE, push_policy: never, github_repo: own/shared }
  two: { name: two, path: ${root}/two, issue_prefix: TWO, github_repo: own/shared }
  poly:
    name: poly
    path: ${root}/poly
    issue_prefix: POLY
    push_policy: never
    workspace: { type: polyrepo, repos: [{ name: a, path: a }, { name: b, path: b }] }
`);
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('stays-local projects (PAN-8021)', () => {
  it('asks the home project of the issue', () => {
    expect(issueStaysLocal('ACME-1')).toBe(true);
    expect(issueStaysLocal('OPEN-1')).toBe(false);
    expect(issueStaysLocal('')).toBe(false);
  });

  it('is never true when projects.yaml cannot be read', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    register('projects: [unclosed');
    expect(issueStaysLocal('ACME-1')).toBe(false);
    expect(staysLocalRepository('own/acme')).toBe(false);
    expect(folderStaysLocal(`${root}/acme`)).toBe(false);
  });

  it('compares with the local target, and with origin for every other issue (local-done.ac4)', () => {
    expect(targetRefOf('ACME-1', 'main')).toBe('refs/heads/main');
    expect(targetRefOf('OPEN-1', 'main')).toBe('origin/main');
  });

  it('knows a repository only when no other project names it', () => {
    expect(staysLocalRepository('own/acme')).toBe(true);
    expect(staysLocalRepository('own/shared')).toBe(false);
    expect(staysLocalRepository('own/unknown')).toBe(false);
  });

  it('knows the folders of the project, its worktrees too', () => {
    expect(folderStaysLocal(`${root}/acme/workspaces/feature-acme-1`)).toBe(true);
    expect(folderStaysLocal(`${root}/open`)).toBe(false);
  });

  it('refuses several repositories, and an issue that spans projects', () => {
    expect(staysLocalUnsupported('ACME-1')).toBeNull();
    expect(staysLocalUnsupported('OPEN-1', ['two'])).toBeNull();
    expect(staysLocalUnsupported('POLY-1')).toBe('Project poly has several repositories, and push_policy: never works with one repository only.');
    expect(staysLocalUnsupported('ACME-1', ['two'])).toContain('ACME-1 spans several projects, and project acme has push_policy: never.');
    expect(staysLocalUnsupported('OPEN-1', ['acme'])).toContain('project acme has push_policy: never');
  });
});
