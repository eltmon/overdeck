/**
 * PAN-6945: whether a pan verb may commit and push project-level planning
 * files in a plan home. Always passes `project` explicitly so the real
 * `~/.overdeck/projects.yaml` is never read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  committedMessage,
  decideProjectArtifactCommit,
  keptLocalMessage,
} from '../../../../src/lib/overdeck/project-artifact-policy.js';

let root: string;

function at(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function configure(cwd: string): void {
  at(cwd, 'config', 'user.email', 'test@overdeck.local');
  at(cwd, 'config', 'user.name', 'Overdeck Test');
  at(cwd, 'config', 'commit.gpgsign', 'false');
}

function commitFile(cwd: string, rel: string, content: string, message: string): void {
  const path = join(cwd, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
  at(cwd, 'add', '--', rel);
  at(cwd, 'commit', '-q', '-m', message);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-artifact-policy-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('decideProjectArtifactCommit', () => {
  it('keeps local when commit_project_artifacts is false', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    at(repo, 'init', '-q', '-b', 'main');
    configure(repo);

    const decision = await decideProjectArtifactCommit(repo, {
      project: { name: 'x', path: repo, commit_project_artifacts: false },
    });

    expect(decision.commit).toBe(false);
    expect(decision.basis).toBe('config');
    expect(!decision.commit && decision.reason).toContain('commit_project_artifacts is false');
  });

  it.each([true, false, undefined])('keeps local in a project that keeps its tickets apart, with commit_project_artifacts %s (PAN-8090)', async (setting) => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    at(repo, 'init', '-q', '-b', 'main');
    configure(repo);
    commitFile(repo, '.pan/notes/a.md', 'note\n', 'chore(workspace): note');
    const project = { name: 'x', path: repo, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', commit_project_artifacts: setting };

    const decision = await decideProjectArtifactCommit(repo, { project });

    expect(decision).toMatchObject({ commit: false, basis: 'config', reason: 'project x sets issues_repo, so its planning files stay on this computer' });
    const line = !decision.commit && keptLocalMessage('Order book', '/x', decision);
    expect(line).toBe('Order book saved in /x; not committed: project x sets issues_repo, so its planning files stay on this computer.');
  });

  it('commits when commit_project_artifacts is true with no remote', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    at(repo, 'init', '-q', '-b', 'main');
    configure(repo);
    commitFile(repo, 'README.md', 'seed\n', 'chore: seed');

    const decision = await decideProjectArtifactCommit(repo, {
      project: { name: 'x', path: repo, commit_project_artifacts: true },
    });

    expect(decision).toMatchObject({ commit: true, basis: 'config', branch: 'main' });
  });

  it('commits when the upstream already tracks a project-level path', async () => {
    const origin = join(root, 'origin.git');
    at(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = join(root, 'seed');
    mkdirSync(seed);
    at(seed, 'init', '-q', '-b', 'main');
    configure(seed);
    commitFile(seed, 'README.md', 'seed\n', 'chore: seed');
    commitFile(seed, '.pan/notes/a.md', 'note\n', 'chore(workspace): note');
    at(seed, 'push', '-q', origin, 'main');
    const home = join(root, 'home');
    at(root, 'clone', '-q', origin, home);
    configure(home);

    const decision = await decideProjectArtifactCommit(home, { project: null });

    expect(decision).toMatchObject({ commit: true, basis: 'upstream', branch: 'main', upstream: 'origin/main' });
  });

  it('keeps local when the upstream tracks no project-level path', async () => {
    const origin = join(root, 'origin.git');
    at(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = join(root, 'seed');
    mkdirSync(seed);
    at(seed, 'init', '-q', '-b', 'main');
    configure(seed);
    commitFile(seed, 'README.md', 'seed\n', 'chore: seed');
    commitFile(seed, '.pan/specs/x.json', '{}\n', 'chore(workspace): spec');
    at(seed, 'push', '-q', origin, 'main');
    const home = join(root, 'home');
    at(root, 'clone', '-q', origin, home);
    configure(home);

    const decision = await decideProjectArtifactCommit(home, { project: null });

    expect(decision.commit).toBe(false);
    expect(!decision.commit && decision.reason).toBe('origin/main has no committed Overdeck project files');
  });

  it('keeps local when a project-level file is committed locally but not pushed', async () => {
    const origin = join(root, 'origin.git');
    at(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = join(root, 'seed');
    mkdirSync(seed);
    at(seed, 'init', '-q', '-b', 'main');
    configure(seed);
    commitFile(seed, 'README.md', 'seed\n', 'chore: seed');
    at(seed, 'push', '-q', origin, 'main');
    const home = join(root, 'home');
    at(root, 'clone', '-q', origin, home);
    configure(home);
    commitFile(home, '.pan/orders/index.json', '{}\n', 'chore(workspace): order book');

    const decision = await decideProjectArtifactCommit(home, { project: null });

    expect(decision.commit).toBe(false);
    expect(!decision.commit && decision.reason).toBe('origin/main has no committed Overdeck project files');
  });

  it('keeps local with no upstream', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    at(repo, 'init', '-q', '-b', 'main');
    configure(repo);
    commitFile(repo, 'README.md', 'seed\n', 'chore: seed');

    const decision = await decideProjectArtifactCommit(repo, { project: null });

    expect(decision.commit).toBe(false);
    expect(!decision.commit && decision.reason).toBe('main has no upstream');
  });

  it('keeps local on a detached HEAD', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    at(repo, 'init', '-q', '-b', 'main');
    configure(repo);
    commitFile(repo, 'README.md', 'seed\n', 'chore: seed');
    const sha = at(repo, 'rev-parse', 'HEAD');
    at(repo, 'checkout', '-q', sha);

    const decision = await decideProjectArtifactCommit(repo, { project: null });

    expect(decision.commit).toBe(false);
    expect(!decision.commit && decision.reason).toBe('HEAD is detached');
  });
});

describe('keptLocalMessage', () => {
  it('adds the set-config hint for basis upstream', () => {
    const message = keptLocalMessage('Order book', '/x/.pan/orders', {
      commit: false,
      basis: 'upstream',
      reason: 'main has no upstream',
      projectKey: 'acme',
    });
    expect(message).toBe(
      'Order book saved in /x/.pan/orders; not committed: main has no upstream. To commit and push these files, set commit_project_artifacts: true for project acme in ~/.overdeck/projects.yaml.',
    );
  });

  it('has no hint for basis config', () => {
    const message = keptLocalMessage('Order book', '/x/.pan/orders', {
      commit: false,
      basis: 'config',
      reason: 'commit_project_artifacts is false for project acme',
    });
    expect(message).toBe(
      'Order book saved in /x/.pan/orders; not committed: commit_project_artifacts is false for project acme.',
    );
  });

  it('PAN-6961: reports a deletion when change is "deleted"', () => {
    const message = keptLocalMessage('Skill overrides', '/x/APP-1.yaml', {
      commit: false,
      basis: 'config',
      reason: 'commit_project_artifacts is false for project acme',
    }, 'deleted');
    expect(message).toBe(
      'Skill overrides cleared: /x/APP-1.yaml deleted; deletion not committed: commit_project_artifacts is false for project acme.',
    );
  });
});

describe('committedMessage', () => {
  it('formats the branch, short sha and upstream', () => {
    expect(committedMessage('Order book', 'main', 'abcdef1234', 'origin/main')).toBe(
      'Order book committed on main (abcdef1) and pushed to origin/main.',
    );
  });

  it('omits the pushed clause when not pushed', () => {
    expect(committedMessage('Order book', 'main', 'abcdef1234')).toBe('Order book committed on main (abcdef1).');
  });
});
