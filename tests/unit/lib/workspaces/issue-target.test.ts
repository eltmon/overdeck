/** PAN-8030: which branch an issue's folder is compared with. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8030-issue-target-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

const { invalidateProjectsConfigCache } = await import('../../../../src/lib/projects.js');
const { issueMembersPath } = await import('../../../../src/lib/issue-home-record.js');
const { issueTarget } = await import('../../../../src/lib/workspaces/issue-target.js');

const root = mkdtempSync(join(tmpdir(), 'pan-8030-projects-'));
const issue = (issueId: string, path = join(root, 'ws')) => ({ kind: 'issue' as const, issueId, path });

beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), `projects:
  open: { name: open, path: ${root}/open, issue_prefix: OPEN, github_repo: own/open }
  dev: { name: dev, path: ${root}/dev, issue_prefix: DEV, github_repo: own/dev, workspace: { default_branch: develop } }
  acme: { name: acme, path: ${root}/acme, issue_prefix: ACME, push_policy: never }
  poly:
    name: poly
    path: ${root}/poly
    issue_prefix: POLY
    workspace: { type: polyrepo, repos: [{ name: a, path: a }, { name: b, path: b }] }
`);
  invalidateProjectsConfigCache();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('issueTarget', () => {
  it('names the target branch of the project, on origin', () => {
    expect(issueTarget(issue('OPEN-1'))).toEqual({ branch: 'main', ref: 'origin/main' });
    expect(issueTarget(issue('DEV-1'))).toEqual({ branch: 'develop', ref: 'origin/develop' });
  });

  it('names the local branch for a project that stays on this computer', () => {
    expect(issueTarget(issue('ACME-1'))).toEqual({ branch: 'main', ref: 'refs/heads/main' });
  });

  it('is null for a main or scratch folder and for an issue row without an issue', () => {
    expect(issueTarget({ kind: 'main', issueId: null, path: root })).toBeNull();
    expect(issueTarget({ kind: 'scratch', issueId: 'OPEN-1', path: root })).toBeNull();
    expect(issueTarget({ kind: 'issue', issueId: null, path: root })).toBeNull();
  });

  it('is null when the first repository is a folder inside the workspace', () => {
    const path = join(root, 'poly-ws');
    mkdirSync(join(path, 'a', '.git'), { recursive: true });
    expect(issueTarget(issue('POLY-1', path))).toBeNull();
  });

  it('is null when the membership record cannot be read', () => {
    const record = issueMembersPath('OPEN-1');
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, '{ damaged');
    expect(issueTarget(issue('OPEN-1'))).toBeNull();
  });
});
