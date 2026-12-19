/**
 * commitTrailerOptOutPaths/resolveCommitTrailerOptOut (PAN-6715): only a
 * project with `commit_trailers === false` (strict boolean, not the string
 * "false") contributes paths; polyrepo sub-repos join under the project
 * root unless already absolute; a `~` root expands and resolves the same
 * way `canonicalPath` does elsewhere; a broken loader degrades to 'all'.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectsConfig } from '../../projects.js';
import { commitTrailerOptOutPaths, resolveCommitTrailerOptOut } from '../commit-trailers.js';

describe('commitTrailerOptOutPaths', () => {
  it('returns only the canonical path of the project whose value is the boolean false (ac1)', () => {
    const config: ProjectsConfig = {
      projects: {
        off: { name: 'off', path: '/tmp/pan-6715-off', commit_trailers: false },
        on: { name: 'on', path: '/tmp/pan-6715-on', commit_trailers: true },
        unset: { name: 'unset', path: '/tmp/pan-6715-unset' },
        stringy: { name: 'stringy', path: '/tmp/pan-6715-stringy', commit_trailers: 'false' as unknown as boolean },
      },
    };
    expect(commitTrailerOptOutPaths(config)).toEqual([join('/tmp', 'pan-6715-off')]);
  });

  it('joins relative polyrepo repos under the project root, sorted and de-duplicated (ac2)', () => {
    const root = '/tmp/pan-6715-polyrepo';
    const config: ProjectsConfig = {
      projects: {
        poly: {
          name: 'poly',
          path: root,
          commit_trailers: false,
          workspace: { repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
        },
      },
    };
    expect(commitTrailerOptOutPaths(config)).toEqual([root, join(root, 'api'), join(root, 'fe')]);
  });

  it('expands a ~ project root via realpath (ac3)', () => {
    const config: ProjectsConfig = {
      projects: { home: { name: 'home', path: '~/work', commit_trailers: false } },
    };
    expect(commitTrailerOptOutPaths(config)).toEqual([join(realpathSync(homedir()), 'work')]);
  });

  it('uses an absolute repo path as-is and de-duplicates a repo that resolves to the root', () => {
    const root = '/tmp/pan-6715-absolute';
    const config: ProjectsConfig = {
      projects: {
        poly: {
          name: 'poly',
          path: root,
          commit_trailers: false,
          workspace: {
            repos: [
              { name: 'root-alias', path: '.' },
              { name: 'elsewhere', path: '/tmp/pan-6715-elsewhere' },
            ],
          },
        },
      },
    };
    expect(commitTrailerOptOutPaths(config)).toEqual([root, '/tmp/pan-6715-elsewhere'].sort());
  });
});

describe('resolveCommitTrailerOptOut', () => {
  it('returns \'all\' and warns exactly once when the loader throws (ac4)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const load = (): ProjectsConfig => {
        throw new Error('projects.yaml is corrupt');
      };
      expect(resolveCommitTrailerOptOut(load)).toBe('all');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
