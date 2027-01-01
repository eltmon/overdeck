/** PAN-8091: which registered project is a folder without Git, and what its tickets are told. Real folders and registry. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../projects.js';
import { isPlainFolderIssue, isPlainFolderProject, plainFolderBuildRefusal } from '../plain-folder.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plain-folder-')));
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
});
afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('isPlainFolderProject', () => {
  it('is true for a folder without a .git entry, also when a repository is around it', () => {
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, 'notes'));
    expect(isPlainFolderProject({ path: join(root, 'notes') })).toBe(true);
    expect(isPlainFolderProject({ path: join(root, 'notes'), workspace: { default_branch: 'main' } })).toBe(true);
  });

  it('is false for a missing folder, a project of several repositories or with its own script, and a .git directory or file', () => {
    expect(isPlainFolderProject({ path: join(root, 'gone') })).toBe(false);
    expect(isPlainFolderProject({ path: root, workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }] } })).toBe(false);
    expect(isPlainFolderProject({ path: root, workspace_command: '/scripts/new-feature' })).toBe(false);
    mkdirSync(join(root, 'repo', '.git'), { recursive: true });
    expect(isPlainFolderProject({ path: join(root, 'repo') })).toBe(false);
    mkdirSync(join(root, 'worktree'));
    writeFileSync(join(root, 'worktree', '.git'), 'gitdir: /elsewhere\n');
    expect(isPlainFolderProject({ path: join(root, 'worktree') })).toBe(false);
  });

  it('reads ~ as the home directory', () => {
    const viaHome = `~/${relative(homedir(), root)}`;
    expect(isPlainFolderProject({ path: viaHome })).toBe(true);
    mkdirSync(join(root, '.git'));
    expect(isPlainFolderProject({ path: viaHome })).toBe(false);
  });
});

describe('the ticket', () => {
  it('is refused with the name of the project until the folder is a repository', () => {
    saveProjectsConfig({ projects: { notes: { name: 'Notes', path: root, issue_prefix: 'NOTE' } } });
    expect(isPlainFolderIssue('note-1')).toBe(true);
    expect(plainFolderBuildRefusal('NOTE-1')).toBe('Notes is a folder without Git. Planning and conversations work here. Building needs a Git repository.');
    mkdirSync(join(root, '.git'));
    expect(isPlainFolderIssue('NOTE-1')).toBe(false);
    expect(plainFolderBuildRefusal('NOTE-1')).toBeNull();
  });

  it('of no registered project is not in a plain folder', () => {
    saveProjectsConfig({ projects: {} });
    expect(isPlainFolderIssue('ZED-1')).toBe(false);
    expect(plainFolderBuildRefusal('ZED-1')).toBeNull();
  });
});
