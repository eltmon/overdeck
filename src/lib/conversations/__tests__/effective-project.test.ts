/**
 * Tests for the one Node-side conversation-project resolver (PAN-6385).
 */

import { describe, expect, it } from 'vitest';
import {
  describeConversationProject,
  isPathInside,
  resolveEffectiveProjectKey,
  type ProjectEntry,
} from '../effective-project.js';

const EDS: ProjectEntry = { key: 'edsresearch', config: { name: 'EdsResearch', path: '/p/eds' } as never };
const APP: ProjectEntry = { key: 'app', config: { name: 'App', path: '/p/app' } as never };

describe('isPathInside', () => {
  it('matches equal paths', () => {
    expect(isPathInside('/p/app', '/p/app')).toBe(true);
  });

  it('matches a path inside the root', () => {
    expect(isPathInside('/p/app/sub', '/p/app')).toBe(true);
  });

  it('rejects a sibling path sharing a prefix without a slash', () => {
    expect(isPathInside('/p/app2', '/p/app')).toBe(false);
  });

  // ── CodeRabbit (PAN-6385 PR #6406): trailing-slash and root-path handling ──
  it('matches a cwd inside a root configured with a trailing slash', () => {
    expect(isPathInside('/p/app/src', '/p/app/')).toBe(true);
  });

  it('matches an equal root even when both carry a trailing slash', () => {
    expect(isPathInside('/p/app/', '/p/app/')).toBe(true);
  });

  it('matches any absolute path for a project rooted at /', () => {
    expect(isPathInside('/anywhere', '/')).toBe(true);
  });

  it('still rejects a sibling path when the root carries a trailing slash', () => {
    expect(isPathInside('/p/app2', '/p/app/')).toBe(false);
  });
});

describe('resolveEffectiveProjectKey', () => {
  it('prefers the override over a cwd match', () => {
    const conv = { cwd: '/p/app', projectKey: 'edsresearch' };
    expect(resolveEffectiveProjectKey(conv, [EDS, APP])).toBe('edsresearch');
  });

  it('matches a cwd equal to a registered path', () => {
    const conv = { cwd: '/p/eds', projectKey: null };
    expect(resolveEffectiveProjectKey(conv, [EDS, APP])).toBe('edsresearch');
  });

  it('matches a cwd inside a registered path', () => {
    const conv = { cwd: '/p/app/sub', projectKey: null };
    expect(resolveEffectiveProjectKey(conv, [EDS, APP])).toBe('app');
  });

  it('does not match a sibling folder sharing a path prefix', () => {
    const conv = { cwd: '/p/app2', projectKey: null };
    expect(resolveEffectiveProjectKey(conv, [APP])).toBeNull();
  });

  it('returns null with no override and no cwd match', () => {
    const conv = { cwd: '/elsewhere', projectKey: null };
    expect(resolveEffectiveProjectKey(conv, [EDS, APP])).toBeNull();
  });
});

describe('describeConversationProject', () => {
  it('describes an assigned, registered project', () => {
    const conv = { cwd: '/p/app', projectKey: 'edsresearch' };
    expect(describeConversationProject(conv, [EDS, APP])).toEqual({
      key: 'edsresearch',
      name: 'EdsResearch',
      source: 'assigned',
      registered: true,
      path: '/p/eds',
      folderOutsideProject: true,
    });
  });

  it('describes a folder-matched project', () => {
    const conv = { cwd: '/p/app/sub', projectKey: null };
    expect(describeConversationProject(conv, [EDS, APP])).toEqual({
      key: 'app',
      name: 'App',
      source: 'folder',
      registered: true,
      path: '/p/app',
      folderOutsideProject: false,
    });
  });

  it('describes an unregistered override', () => {
    const conv = { cwd: '/p/app', projectKey: 'ghost' };
    expect(describeConversationProject(conv, [EDS, APP])).toEqual({
      key: 'ghost',
      name: null,
      source: 'assigned',
      registered: false,
      path: null,
      folderOutsideProject: false,
    });
  });

  it('returns null when nothing resolves', () => {
    const conv = { cwd: '/elsewhere', projectKey: null };
    expect(describeConversationProject(conv, [EDS, APP])).toBeNull();
  });

  // ── CodeRabbit (PAN-6385 PR #6406): vault browse copies never report "outside" ──
  it('suppresses folderOutsideProject for a vault browse copy', () => {
    const conv = { cwd: '/remote/app', projectKey: 'edsresearch', origin: 'vault' as const };
    expect(describeConversationProject(conv, [EDS, APP])).toEqual({
      key: 'edsresearch',
      name: 'EdsResearch',
      source: 'assigned',
      registered: true,
      path: '/p/eds',
      folderOutsideProject: false,
    });
  });
});
