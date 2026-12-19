import { describe, expect, it, vi } from 'vitest';

import { collectProjectCiWarnings, noCiWarning, type ProjectCiWarningDeps } from '../../../../src/lib/projects/ci-warning.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';
import type { RepoCiPresence } from '../../../../src/lib/projects/ci-presence.js';

function makeConfig(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return { name: 'Example', path: '/proj', ...overrides } as ProjectConfig;
}

function makeDeps(overrides: Partial<ProjectCiWarningDeps> = {}): ProjectCiWarningDeps & {
  readOriginUrl: ReturnType<typeof vi.fn>;
  detect: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
} {
  return {
    readOriginUrl: vi.fn(async () => null),
    detect: vi.fn(async (): Promise<RepoCiPresence> => 'absent'),
    emit: vi.fn(async () => undefined),
    ...overrides,
  } as ProjectCiWarningDeps & {
    readOriginUrl: ReturnType<typeof vi.fn>;
    detect: ReturnType<typeof vi.fn>;
    emit: ReturnType<typeof vi.fn>;
  };
}

describe('collectProjectCiWarnings (PAN-6689)', () => {
  it('returns one warning and emits once for a single repo with no CI', async () => {
    const deps = makeDeps({
      readOriginUrl: vi.fn(async () => 'git@github.com:o/r.git'),
      detect: vi.fn(async () => 'absent'),
    });

    const warnings = await collectProjectCiWarnings('example', makeConfig(), deps);

    expect(warnings).toEqual([noCiWarning('Example', 'o/r')]);
    expect(deps.emit).toHaveBeenCalledTimes(1);
    expect(deps.emit).toHaveBeenCalledWith({
      id: 'project-no-ci:example:o/r',
      source: 'dashboard',
      level: 'warn',
      audience: 'feed',
      message: noCiWarning('Example', 'o/r'),
    });
  });

  it.each<RepoCiPresence>(['present', 'unknown'])('returns no warning and does not emit when CI is %s', async (presence) => {
    const deps = makeDeps({
      readOriginUrl: vi.fn(async () => 'git@github.com:o/r.git'),
      detect: vi.fn(async () => presence),
    });

    const warnings = await collectProjectCiWarnings('example', makeConfig(), deps);

    expect(warnings).toEqual([]);
    expect(deps.emit).not.toHaveBeenCalled();
  });

  it.each(['git@gitlab.com:a/b.git', null])('skips detection for a non-GitHub or missing origin (%s)', async (origin) => {
    const deps = makeDeps({
      readOriginUrl: vi.fn(async () => origin),
    });

    const warnings = await collectProjectCiWarnings('example', makeConfig(), deps);

    expect(warnings).toEqual([]);
    expect(deps.detect).not.toHaveBeenCalled();
  });

  it('checks only the eligible GitHub polyrepo members, skipping ci:none and non-GitHub repos', async () => {
    const config = makeConfig({
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'fe' },
          { name: 'api', path: 'api', ci: 'none' },
          { name: 'ops', path: 'ops', forge: 'gitlab' },
        ],
      },
    });
    const deps = makeDeps({
      readOriginUrl: vi.fn(async (path: string) => (path.endsWith('fe') ? 'git@github.com:o/fe.git' : null)),
      detect: vi.fn(async () => 'absent'),
    });

    const warnings = await collectProjectCiWarnings('example', config, deps);

    expect(warnings).toEqual([noCiWarning('Example', 'o/fe')]);
    expect(deps.detect).toHaveBeenCalledTimes(1);
    expect(deps.detect).toHaveBeenCalledWith('o/fe');
  });

  it('still returns the warning when emit rejects', async () => {
    const deps = makeDeps({
      readOriginUrl: vi.fn(async () => 'git@github.com:o/r.git'),
      detect: vi.fn(async () => 'absent'),
      emit: vi.fn(async () => {
        throw new Error('emit failed');
      }),
    });

    const warnings = await collectProjectCiWarnings('example', makeConfig(), deps);

    expect(warnings).toEqual([noCiWarning('Example', 'o/r')]);
  });

  it('warns once for origins that differ only in case, with a lowercase activity id (PAN-6757)', async () => {
    const config = makeConfig({
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'a', path: 'a' },
          { name: 'b', path: 'b' },
        ],
      },
    });
    const deps = makeDeps({
      readOriginUrl: vi.fn(async (path: string) => (
        path.endsWith('a') ? 'git@github.com:o/Repo.git' : 'git@github.com:o/repo.git'
      )),
    });

    const warnings = await collectProjectCiWarnings('example', config, deps);

    expect(warnings).toEqual([noCiWarning('Example', 'o/Repo')]);
    expect(deps.detect).toHaveBeenCalledTimes(1);
    expect(deps.emit).toHaveBeenCalledTimes(1);
    expect(deps.emit).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-no-ci:example:o/repo' }));
  });
});
