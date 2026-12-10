/** PAN-4651 WI-16 (D-4651-13): a linked conversation attaches to the local project with its git origin. */
import { describe, expect, it } from 'vitest';

import { describeConversationProject, resolveEffectiveProjectKey } from '../projectsData';

const PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/home/me/Projects/overdeck' }];
const LINKED = { origin: 'linked', projectKey: 'od', gitOrigin: 'github.com/Eltmon/Overdeck', cwd: '/Users/desk/Projects/od' };
const index = (combine: boolean) => ({ combine, localKeyByOrigin: new Map([['github.com/eltmon/overdeck', 'overdeck']]) });

describe('resolveEffectiveProjectKey by git origin (PAN-4651 WI-16)', () => {
  it('ac16: resolves to the local overdeck project when combine is on, and to its own key when off', () => {
    expect(resolveEffectiveProjectKey(LINKED, PROJECTS, index(true))).toBe('overdeck');
    expect(resolveEffectiveProjectKey(LINKED, PROJECTS, index(false))).toBe('od');
  });

  it('leaves local conversations and unknown origins to the existing rules', () => {
    expect(resolveEffectiveProjectKey({ cwd: '/home/me/Projects/overdeck/src' }, PROJECTS, index(true))).toBe('overdeck');
    expect(resolveEffectiveProjectKey({ ...LINKED, gitOrigin: 'github.com/x/y' }, PROJECTS, index(true))).toBe('od');
    expect(resolveEffectiveProjectKey({ origin: 'local', projectKey: 'p', gitOrigin: 'github.com/eltmon/overdeck' }, PROJECTS, index(true))).toBe('p');
  });
});

describe('describeConversationProject (PAN-6385)', () => {
  it('prefers the override over a cwd match', () => {
    const conv = { cwd: '/home/me/Projects/overdeck/src', projectKey: 'overdeck' };
    expect(describeConversationProject(conv, PROJECTS)).toEqual({
      key: 'overdeck',
      name: 'Overdeck',
      path: '/home/me/Projects/overdeck',
      folderOutsideProject: false,
    });
  });

  it('returns null for an unregistered key', () => {
    const conv = { cwd: '/elsewhere', projectKey: 'ghost' };
    expect(describeConversationProject(conv, PROJECTS)).toBeNull();
  });

  it('returns folderOutsideProject false for a linked conversation outside its project path', () => {
    const conv = { origin: 'linked', projectKey: 'overdeck', cwd: '/Users/desk/Projects/od' };
    expect(describeConversationProject(conv, PROJECTS)).toEqual({
      key: 'overdeck',
      name: 'Overdeck',
      path: '/home/me/Projects/overdeck',
      folderOutsideProject: false,
    });
  });

  it('returns folderOutsideProject true for a local conversation outside its project path', () => {
    const conv = { projectKey: 'overdeck', cwd: '/home/me/Projects/other' };
    expect(describeConversationProject(conv, PROJECTS)).toEqual({
      key: 'overdeck',
      name: 'Overdeck',
      path: '/home/me/Projects/overdeck',
      folderOutsideProject: true,
    });
  });

  // ── CodeRabbit (PAN-6385 PR #6406): trailing-slash path normalization ──────
  it('matches a cwd inside a project path configured with a trailing slash', () => {
    const trailingSlashProjects = [{ key: 'overdeck', name: 'Overdeck', path: '/home/me/Projects/overdeck/' }];
    expect(resolveEffectiveProjectKey({ cwd: '/home/me/Projects/overdeck/src' }, trailingSlashProjects, index(true))).toBe('overdeck');
    const conv = { projectKey: 'overdeck', cwd: '/home/me/Projects/overdeck/src' };
    expect(describeConversationProject(conv, trailingSlashProjects)).toEqual({
      key: 'overdeck',
      name: 'Overdeck',
      path: '/home/me/Projects/overdeck/',
      folderOutsideProject: false,
    });
  });

  it('matches any absolute cwd for a project rooted at /', () => {
    const rootProjects = [{ key: 'root', name: 'Root', path: '/' }];
    const conv = { projectKey: 'root', cwd: '/home/me/anywhere' };
    expect(describeConversationProject(conv, rootProjects)).toEqual({
      key: 'root',
      name: 'Root',
      path: '/',
      folderOutsideProject: false,
    });
  });
});
