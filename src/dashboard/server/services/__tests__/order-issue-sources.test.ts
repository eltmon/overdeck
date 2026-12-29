import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { createOrderIssueSources } from '../order-issue-sources.js';

const GOTU: ProjectConfig = { name: 'Gotu', path: '/projects/gotu' };
const RALLY = (prefixes: string[]): ProjectConfig => ({ name: 'Rally Co', path: '/projects/rally', issue_prefixes: prefixes });

function trackerOk(type: 'linear' | 'github' | 'rally' | 'jira' = 'linear') {
  return { ok: true as const, tracker: {} as never, type, prefix: 'GOTU', team: null };
}

describe('createOrderIssueSources — ownerOf', () => {
  it('the book project wins a prefix it shares with the global resolver (Rally)', () => {
    const sources = createOrderIssueSources(
      { key: 'rally', config: RALLY(['F', 'US', 'DE', 'TA']) },
      { resolveProjectFromIssueSync: () => ({ projectKey: 'other', projectName: 'Other', projectPath: '/other', linearTeam: null }) },
    );

    expect(sources.ownerOf('F29698')).toEqual({ key: 'rally', name: 'Rally Co' });
  });

  it('falls back to the global resolver when the prefix is not the book project\'s own', () => {
    const sources = createOrderIssueSources(
      { key: 'rally', config: RALLY(['F']) },
      { resolveProjectFromIssueSync: () => ({ projectKey: 'gotu', projectName: 'Gotu', projectPath: '/gotu', linearTeam: null }) },
    );

    expect(sources.ownerOf('GOTU-1')).toEqual({ key: 'gotu', name: 'Gotu' });
  });

  it('uses the global resolver with no book project', () => {
    const sources = createOrderIssueSources(null, { resolveProjectFromIssueSync: () => null });

    expect(sources.ownerOf('ZZZ-1')).toBeNull();
  });
});

describe('createOrderIssueSources — workProjectOf (PAN-6935)', () => {
  it('answers the global resolver even when the book project shares the prefix', () => {
    const sources = createOrderIssueSources(
      { key: 'rally', config: RALLY(['F', 'US', 'DE', 'TA']) },
      { resolveProjectFromIssueSync: () => ({ projectKey: 'other', projectName: 'Other', projectPath: '/other', linearTeam: null }) },
    );

    expect(sources.ownerOf('F29698')).toEqual({ key: 'rally', name: 'Rally Co' });
    expect(sources.workProjectOf('F29698')).toEqual({ key: 'other', name: 'Other' });
  });

  it('is null when the global resolver has no match', () => {
    const sources = createOrderIssueSources(
      { key: 'rally', config: RALLY(['F']) },
      { resolveProjectFromIssueSync: () => null },
    );

    expect(sources.workProjectOf('F29698')).toBeNull();
  });
});

describe('createOrderIssueSources — trackerOf', () => {
  it('an unparseable ID is unregistered with a null prefix', () => {
    const sources = createOrderIssueSources(null);

    expect(sources.trackerOf('not-an-id')).toEqual({ status: 'unregistered', prefix: null });
  });

  it('no owner, a GITHUB_REPOS entry with no registered project: connected github with no project', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => null,
      resolveGitHubIssue: () => ({ isGitHub: true, owner: 'o', repo: 'r', prefix: 'OWNER', number: 1 }),
    });

    expect(sources.trackerOf('OWNER-1')).toEqual({ status: 'connected', tracker: 'github', project: null });
  });

  it('no owner, not a GitHub entry: unregistered with its prefix', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => null,
      resolveGitHubIssue: () => ({ isGitHub: false }),
    });

    expect(sources.trackerOf('ZORP-1')).toEqual({ status: 'unregistered', prefix: 'ZORP' });
  });

  it('an owner whose tracker resolves: connected', () => {
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      { resolveProjectTracker: () => trackerOk('linear') },
    );

    expect(sources.trackerOf('GOTU-1')).toEqual({
      status: 'connected',
      tracker: 'linear',
      project: { key: 'gotu', name: 'Gotu' },
    });
  });

  it('unsupported-tracker (GitLab): unsupported', () => {
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      { resolveProjectTracker: () => ({ ok: false, reason: 'unsupported-tracker' }) },
    );

    expect(sources.trackerOf('GOTU-1')).toEqual({ status: 'unsupported', project: { key: 'gotu', name: 'Gotu' } });
  });

  it('tracker-auth with a resolvable type: no-credentials', () => {
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      {
        resolveProjectTracker: () => ({ ok: false, reason: 'tracker-auth' }),
        projectTrackerType: () => 'linear',
      },
    );

    expect(sources.trackerOf('GOTU-1')).toEqual({
      status: 'no-credentials',
      tracker: 'linear',
      project: { key: 'gotu', name: 'Gotu' },
    });
  });

  it('tracker-auth with no resolvable type: no-tracker', () => {
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      {
        resolveProjectTracker: () => ({ ok: false, reason: 'tracker-auth' }),
        projectTrackerType: () => null,
      },
    );

    expect(sources.trackerOf('GOTU-1')).toEqual({ status: 'no-tracker', project: { key: 'gotu', name: 'Gotu' } });
  });

  it('no-tracker and no-team both fold to no-tracker', () => {
    const noTracker = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      { resolveProjectTracker: () => ({ ok: false, reason: 'no-tracker' }) },
    );
    const noTeam = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      { resolveProjectTracker: () => ({ ok: false, reason: 'no-team' }) },
    );

    expect(noTracker.trackerOf('GOTU-1')).toEqual({ status: 'no-tracker', project: { key: 'gotu', name: 'Gotu' } });
    expect(noTeam.trackerOf('GOTU-1')).toEqual({ status: 'no-tracker', project: { key: 'gotu', name: 'Gotu' } });
  });

  it('an owner the project registry no longer has is unregistered', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => ({ projectKey: 'ghost', projectName: 'Ghost', projectPath: '/x', linearTeam: null }),
      getProjectSync: () => null,
    });

    expect(sources.trackerOf('GHOST-1')).toEqual({ status: 'unregistered', prefix: null });
  });

  it('builds one tracker for two issues sharing a prefix (NFR-1)', () => {
    const resolveProjectTracker = vi.fn(() => trackerOk('linear'));
    const sources = createOrderIssueSources({ key: 'gotu', config: GOTU }, { resolveProjectTracker });

    sources.trackerOf('GOTU-1');
    sources.trackerOf('GOTU-2');

    expect(resolveProjectTracker).toHaveBeenCalledTimes(1);
  });
});

describe('createOrderIssueSources — workPlanDirOf (PAN-6943)', () => {
  const B: ProjectConfig = { name: 'B', path: '/projects/b' };

  it('returns projectPanDir(config) of the work project\'s config', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => ({ projectKey: 'b', projectName: 'B', projectPath: '/b', linearTeam: null }),
      getProjectSync: (key) => (key === 'b' ? B : null),
      projectPanDir: () => '/plan/b/.pan',
    });

    expect(sources.workPlanDirOf('B-1')).toBe('/plan/b/.pan');
  });

  it('returns null when resolveProjectFromIssueSync returns null', () => {
    const sources = createOrderIssueSources(null, { resolveProjectFromIssueSync: () => null });

    expect(sources.workPlanDirOf('B-1')).toBeNull();
  });

  it('returns null when getProjectSync returns null for the work project', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => ({ projectKey: 'ghost', projectName: 'Ghost', projectPath: '/x', linearTeam: null }),
      getProjectSync: () => null,
    });

    expect(sources.workPlanDirOf('GHOST-1')).toBeNull();
  });

  it('uses the book\'s own config when the work project is the book project (getProjectSync is not called)', () => {
    const getProjectSync = vi.fn(() => null);
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      {
        resolveProjectFromIssueSync: () => ({ projectKey: 'gotu', projectName: 'Gotu', projectPath: GOTU.path, linearTeam: null }),
        getProjectSync,
        projectPanDir: (config) => `${config.path}/.pan`,
      },
    );

    expect(sources.workPlanDirOf('GOTU-1')).toBe('/projects/gotu/.pan');
    expect(getProjectSync).not.toHaveBeenCalled();
  });

  it('two issues of the same work project call projectPanDir once', () => {
    const projectPanDir = vi.fn(() => '/plan/b/.pan');
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => ({ projectKey: 'b', projectName: 'B', projectPath: '/b', linearTeam: null }),
      getProjectSync: () => B,
      projectPanDir,
    });

    sources.workPlanDirOf('B-1');
    sources.workPlanDirOf('B-2');

    expect(projectPanDir).toHaveBeenCalledTimes(1);
  });

  it('returns null, without throwing, when projectPanDir throws', () => {
    const sources = createOrderIssueSources(null, {
      resolveProjectFromIssueSync: () => ({ projectKey: 'b', projectName: 'B', projectPath: '/b', linearTeam: null }),
      getProjectSync: () => B,
      projectPanDir: () => {
        throw new Error('Project pan_records.repo "infra" not found in workspace.repos. Available repos: none');
      },
    });

    expect(() => sources.workPlanDirOf('B-1')).not.toThrow();
    expect(sources.workPlanDirOf('B-1')).toBeNull();
  });
});

describe('createOrderIssueSources — bookTracker and lookupFailure', () => {
  it('bookTracker is null with no book project', () => {
    expect(createOrderIssueSources(null).bookTracker()).toBeNull();
  });

  it('bookTracker applies the owner rule to the book project', () => {
    const sources = createOrderIssueSources(
      { key: 'gotu', config: GOTU },
      { resolveProjectTracker: () => ({ ok: false, reason: 'no-team' }) },
    );

    expect(sources.bookTracker()).toEqual({ status: 'no-tracker', project: { key: 'gotu', name: 'Gotu' } });
  });

  it('lookupFailure delegates to missingIssueFailureKind', () => {
    const sources = createOrderIssueSources(null, { missingIssueFailureKind: () => 'not-found' });

    expect(sources.lookupFailure('X-1')).toBe('not-found');
  });
});

describe('createOrderIssueSources — a shared prefix (PAN-7807)', () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  const foreignBook = { key: 'planning', config: { name: 'Planning', path: '/nowhere/planning', issue_prefix: 'PLAN' } };

  it('a ticket without a home asks the project that names the tracker, and says that the home is missing', () => {
    cleanup = seedSharedPrefix({ analytics: { issue_prefix: 'ACME' }, monolith: { issue_prefix: 'ACME', tracker: 'jira' } }, { 'ACME-2': 'analytics' });
    const resolveProjectTracker = vi.fn(() => trackerOk('jira'));
    const sources = createOrderIssueSources(foreignBook, { resolveProjectTracker });

    expect(sources.homeStatusOf('ACME-1')).toMatchObject({ kind: 'missing', prefix: 'ACME', sharers: [{ key: 'analytics' }, { key: 'monolith' }] });
    expect(sources.workProjectOf('ACME-1')).toBeNull();
    expect(sources.trackerOf('ACME-1')).toEqual({ status: 'connected', tracker: 'jira', project: { key: 'monolith', name: 'monolith' } });
    expect(sources.homeStatusOf('ACME-2')).toMatchObject({ kind: 'home', project: { projectKey: 'analytics' } });
    expect(sources.workProjectOf('ACME-2')).toEqual({ key: 'analytics', name: 'analytics' });
  });
});
