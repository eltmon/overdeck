import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
  getIssueState: vi.fn(),
  isGitHubAppConfigured: vi.fn(),
  // PAN-5153: coverage follows isGitHubAppConfigured unless a test overrides it.
  appCoversRepo: vi.fn(),
  getShadowState: vi.fn(),
  resolveGitHubIssue: vi.fn(),
  // Linear branch
  resolveTrackerType: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  createTracker: vi.fn(),
  getLinearApiKey: vi.fn(),
  linearGetIssue: vi.fn(),
  linearGetIssueState: vi.fn(),
}));

vi.mock('child_process', () => {
  function execFile(): void {
    throw new Error('execFile callback form is not used in issue-closed tests');
  }

  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.execFileAsync;
  return { execFile };
});

vi.mock('../../../lib/shadow-state.js', () => ({
  getShadowState: mocks.getShadowState,
}));

vi.mock('../../../lib/tracker-utils.js', () => ({
  resolveGitHubIssue: mocks.resolveGitHubIssue,
  resolveTrackerType: mocks.resolveTrackerType,
}));

vi.mock('../../../lib/github-app.js', () => ({
  getIssueState: mocks.getIssueState,
  isGitHubAppConfigured: mocks.isGitHubAppConfigured,
}));

vi.mock('../../../lib/github-app-installations.js', () => ({
  appCoversRepo: mocks.appCoversRepo,
}));

vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../../../lib/tracker/factory.js', () => ({
  createTracker: mocks.createTracker,
}));

vi.mock('../../../lib/tracker/linear.js', () => ({
  LinearTracker: vi.fn().mockImplementation(() => ({ getIssue: mocks.linearGetIssue })),
}));

vi.mock('../../../lib/shadow-utils.js', () => ({
  getLinearApiKey: mocks.getLinearApiKey,
}));

import {
  askIssueState,
  clearIssueClosedCache,
  confirmClosedForRemoval,
  isIssueClosed,
  isTrackerIssueClosed,
  readLiveTrackerIssue,
  readLiveTrackerIssueState,
  TRACKER_CLOSED_CACHE_TTL_MS,
} from '../issue-closed.js';
import { setIssueStatesReader } from '../issue-state-index.js';
import { LinearTracker } from '../../../lib/tracker/linear.js';

/** A tracker that passes `instanceof LinearTracker` (the mocked class) with mocked reads. */
function linearTrackerInstance(): unknown {
  return Object.assign(Object.create(LinearTracker.prototype), {
    getIssue: mocks.linearGetIssue,
    getIssueState: mocks.linearGetIssueState,
  });
}

describe('issue closed detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearIssueClosedCache();
    mocks.getShadowState.mockResolvedValue(null);
    mocks.resolveTrackerType.mockReturnValue('github');
    mocks.resolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 1613,
    });
    mocks.isGitHubAppConfigured.mockReturnValue(false);
    mocks.appCoversRepo.mockImplementation(async () => mocks.isGitHubAppConfigured());
    mocks.getIssueState.mockResolvedValue({ state: 'open' });
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN' }), stderr: '' });
  });

  it.each([
    ['trackerStatus', { trackerStatus: 'closed' }],
    ['shadowStatus', { shadowStatus: 'closed' }],
    ['done canonical state', { targetCanonicalState: 'done' }],
    ['canceled canonical state', { targetCanonicalState: 'canceled' }],
  ])('returns true for closed shadow state via %s', async (_label, shadowState) => {
    mocks.getShadowState.mockResolvedValue(shadowState);

    await expect(isIssueClosed('PAN-1613')).resolves.toBe(true);
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it('returns true through the gh tracker fallback when shadow state is open', async () => {
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });

    await expect(isIssueClosed('PAN-1613')).resolves.toBe(true);
    expect(mocks.execFileAsync).toHaveBeenCalledWith('gh', [
      'issue',
      'view',
      '1613',
      '--repo',
      'eltmon/overdeck',
      '--json',
      'state',
    ], expect.objectContaining({ encoding: 'utf-8', timeout: 10_000 }));
  });

  it('returns true through the GitHub App REST tracker fallback when configured', async () => {
    mocks.isGitHubAppConfigured.mockReturnValue(true);
    mocks.getIssueState.mockResolvedValue({ state: 'closed' });

    await expect(isIssueClosed('PAN-1613')).resolves.toBe(true);

    expect(mocks.getIssueState).toHaveBeenCalledWith('eltmon', 'overdeck', 1613);
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it('reads an uncovered repository through gh even with the App configured (PAN-5153)', async () => {
    mocks.isGitHubAppConfigured.mockReturnValue(true);
    mocks.appCoversRepo.mockResolvedValue(false);
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });

    await expect(readLiveTrackerIssueState('PAN-1613')).resolves.toBe('closed');
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);

    expect(mocks.appCoversRepo).toHaveBeenCalledWith('eltmon', 'overdeck');
    expect(mocks.getIssueState).not.toHaveBeenCalled();
    expect(mocks.execFileAsync).toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'view', '1613', '--repo', 'eltmon/overdeck']), expect.anything());
  });

  it('gives the date of the close, from the App and from gh, and none for an open issue (PAN-7991)', async () => {
    const closedAt = '2026-12-26T10:00:00Z';
    mocks.execFileAsync.mockResolvedValueOnce({ stdout: JSON.stringify({ state: 'CLOSED', closedAt }), stderr: '' });
    await expect(readLiveTrackerIssue('PAN-1613')).resolves.toEqual({ state: 'closed', closedAt });
    expect(mocks.execFileAsync.mock.calls[0]![1]).toContain('state,closedAt');

    mocks.isGitHubAppConfigured.mockReturnValue(true);
    mocks.getIssueState.mockResolvedValueOnce({ state: 'closed', closedAt }).mockResolvedValueOnce({ state: 'open', closedAt });
    await expect(readLiveTrackerIssue('PAN-1613')).resolves.toEqual({ state: 'closed', closedAt });
    await expect(readLiveTrackerIssue('PAN-1613')).resolves.toEqual({ state: 'open', closedAt: null });
  });

  it('returns false for an open issue', async () => {
    await expect(isIssueClosed('PAN-1613')).resolves.toBe(false);
  });

  it('can clear one cached tracker result without clearing the whole cache', async () => {
    mocks.execFileAsync.mockResolvedValueOnce({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);

    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN' }), stderr: '' });
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);

    clearIssueClosedCache('PAN-1613');
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(false);
  });

  it('uses the 5-minute tracker cache for App REST results', async () => {
    mocks.isGitHubAppConfigured.mockReturnValue(true);
    mocks.getIssueState.mockResolvedValue({ state: 'closed' });

    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);

    expect(mocks.getIssueState).toHaveBeenCalledTimes(1);
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });
});

describe('what is remembered and what is asked (PAN-7396)', () => {
  const noAnswer = () => Object.assign(new Error('gh failed'), { stderr: 'error connecting to api.github.com' });

  beforeEach(() => {
    vi.clearAllMocks();
    clearIssueClosedCache();
    mocks.getShadowState.mockResolvedValue(null);
    mocks.resolveTrackerType.mockReturnValue('github');
    mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', number: 1613 });
    mocks.appCoversRepo.mockResolvedValue(false);
  });

  it('does not remember a missing answer as open', async () => {
    mocks.execFileAsync.mockRejectedValue(noAnswer());
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(false);
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(true);
  });

  it('never confirms a removal without an answer', async () => {
    mocks.execFileAsync.mockRejectedValue(noAnswer());
    await expect(confirmClosedForRemoval('PAN-1613')).resolves.toMatch(/no clear answer about PAN-1613/);
  });

  it.each([['open', false], ['closed', true]] as const)('an issue the dashboard calls %s costs no request', async (state, closed) => {
    const release = setIssueStatesReader(() => new Map([['PAN-1613', state]]));
    await expect(isIssueClosed('PAN-1613')).resolves.toBe(closed);
    release();
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it('asks the tracker about an issue the dashboard does not know', async () => {
    const release = setIssueStatesReader(() => new Map([['PAN-1613', 'unknown']]));
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });
    await expect(isIssueClosed('PAN-1613')).resolves.toBe(true);
    release();
  });
});

describe('linear closed detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearIssueClosedCache();
    mocks.getShadowState.mockResolvedValue(null);
    // Non-GitHub resolution so the Linear branch runs.
    mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: false });
    mocks.resolveTrackerType.mockReturnValue('linear');
    mocks.resolveProjectFromIssueSync.mockReturnValue({
      projectKey: 'myn',
      projectName: 'Mind Your Now',
      projectPath: '/projects/myn',
      linearTeam: 'MIN',
    });
    mocks.createTracker.mockReturnValue({ getIssue: mocks.linearGetIssue });
    mocks.getLinearApiKey.mockReturnValue(Effect.succeed('linear-key'));
    mocks.linearGetIssue.mockReturnValue(
      Effect.succeed({ ref: 'MIN-729', state: 'closed' }),
    );
  });

  it('returns true when the Linear issue is closed (FR-1)', async () => {
    mocks.linearGetIssue.mockReturnValue(
      Effect.succeed({ ref: 'MIN-729', state: 'closed' }),
    );

    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(true);
    expect(mocks.linearGetIssue).toHaveBeenCalledWith('MIN-729');
  });

  it('returns false and skips the API when no Linear key resolves (FR-2)', async () => {
    mocks.createTracker.mockImplementation(() => {
      throw new Error('no key');
    });
    mocks.getLinearApiKey.mockReturnValue(Effect.succeed(null));

    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(false);
    expect(mocks.linearGetIssue).not.toHaveBeenCalled();
  });

  it('returns false without building a Linear client for non-linear tracker types (FR-3)', async () => {
    mocks.resolveTrackerType.mockReturnValue('rally');

    await expect(isTrackerIssueClosed('FOO-1')).resolves.toBe(false);
    expect(mocks.createTracker).not.toHaveBeenCalled();
    expect(mocks.linearGetIssue).not.toHaveBeenCalled();
  });

  it('returns false without a Linear call when the issue resolves to no project (FR-3)', async () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);

    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(false);
    expect(mocks.createTracker).not.toHaveBeenCalled();
    expect(mocks.linearGetIssue).not.toHaveBeenCalled();
  });

  it('returns false and caches false when getIssue fails (FR-5)', async () => {
    mocks.linearGetIssue.mockReturnValue(Effect.fail(new Error('boom')));

    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(false);

    // The false verdict is cached: a second call within the TTL must not
    // re-invoke the tracker even though the mock now reports closed.
    mocks.linearGetIssue.mockReturnValue(
      Effect.succeed({ ref: 'MIN-729', state: 'closed' }),
    );
    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(false);
    expect(mocks.linearGetIssue).toHaveBeenCalledTimes(1);
  });

  it('a Linear issue is checked through getIssueState (PAN-6442)', async () => {
    mocks.createTracker.mockReturnValue(linearTrackerInstance());
    mocks.linearGetIssueState.mockReturnValue(Effect.succeed({ ref: 'MIN-1', state: 'closed' }));

    await expect(isTrackerIssueClosed('MIN-1')).resolves.toBe(true);
    expect(mocks.linearGetIssueState).toHaveBeenCalledWith('MIN-1');
    expect(mocks.linearGetIssue).not.toHaveBeenCalled();
  });

  it('a ref mismatch reads as not closed (PAN-6442)', async () => {
    mocks.createTracker.mockReturnValue(linearTrackerInstance());
    mocks.linearGetIssueState.mockReturnValue(Effect.succeed({ ref: 'MIN-2', state: 'closed' }));

    await expect(isTrackerIssueClosed('MIN-1')).resolves.toBe(false);
    expect(mocks.linearGetIssue).not.toHaveBeenCalled();
  });

  it('returns false when the returned ref does not match the requested id (FR-6)', async () => {
    mocks.linearGetIssue.mockReturnValue(
      Effect.succeed({ ref: 'MIN-7290', state: 'closed' }),
    );

    await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(false);
    expect(mocks.linearGetIssue).toHaveBeenCalledTimes(1);
  });

  describe('cache TTL', () => {
    // Fake only Date so the cache's Date.now() comparisons are controllable
    // without freezing Effect's microtask/real-timer runtime (NFR-2).
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_700_000_000_000);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('serves the cached verdict within the TTL and re-queries after expiry (FR-4)', async () => {
      mocks.linearGetIssue.mockReturnValue(
        Effect.succeed({ ref: 'MIN-729', state: 'closed' }),
      );

      await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(true);
      await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(true);
      expect(mocks.linearGetIssue).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_700_000_000_000 + TRACKER_CLOSED_CACHE_TTL_MS + 1);

      await expect(isTrackerIssueClosed('MIN-729')).resolves.toBe(true);
      expect(mocks.linearGetIssue).toHaveBeenCalledTimes(2);
    });
  });
});

it('never says that an issue of another dashboard is closed (PAN-7850)', async () => {
  clearIssueClosedCache();
  vi.clearAllMocks();
  mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', number: 1613 });
  mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' });
  const restore = usersHomeInUse();
  try {
    await expect(readLiveTrackerIssueState('PAN-1613')).rejects.toThrow('only looks at');
    await expect(confirmClosedForRemoval('PAN-1613')).resolves.toContain('only looks at');
    await expect(isTrackerIssueClosed('PAN-1613')).resolves.toBe(false);
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

describe('the three answers of askIssueState (PAN-8523)', () => {
  const noAnswer = () => Object.assign(new Error('gh failed'), { stderr: 'error connecting to api.github.com' });

  beforeEach(() => {
    vi.clearAllMocks();
    clearIssueClosedCache();
    mocks.getShadowState.mockResolvedValue(null);
    mocks.resolveTrackerType.mockReturnValue('github');
    mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', number: 1613 });
    mocks.appCoversRepo.mockResolvedValue(false);
  });

  it.each([['OPEN', 'open'], ['CLOSED', 'closed']] as const)('turns the answer %s of the tracker into %s', async (answer, state) => {
    mocks.execFileAsync.mockResolvedValue({ stdout: JSON.stringify({ state: answer }), stderr: '' });
    await expect(askIssueState('PAN-1613')).resolves.toBe(state);
  });

  it('says unknown for a missing answer, and asks again at the next call', async () => {
    mocks.execFileAsync.mockRejectedValue(noAnswer());
    await expect(askIssueState('PAN-1613')).resolves.toBe('unknown');
    await expect(askIssueState('PAN-1613')).resolves.toBe('unknown');
    expect(mocks.execFileAsync).toHaveBeenCalledTimes(2);
  });

  it('says unknown when a silent Linear is asked', async () => {
    mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: false });
    mocks.resolveTrackerType.mockReturnValue('linear');
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'myn', linearTeam: 'MIN' });
    mocks.createTracker.mockReturnValue({ getIssue: mocks.linearGetIssue });
    mocks.linearGetIssue.mockReturnValue(Effect.fail(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) })));
    await expect(askIssueState('MIN-729')).resolves.toBe('unknown');
  });

  it.each([
    ['inside the tracker read', () => mocks.execFileAsync.mockRejectedValue(new Error('HTTP 404: Not Found'))],
    ['outside the tracker read', () => mocks.resolveGitHubIssue.mockImplementation(() => { throw new Error('unreadable config'); })],
  ])('says open, and does not throw, for another error %s', async (_where, breakIt) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    breakIt();
    await expect(askIssueState('PAN-1613')).resolves.toBe('open');
    await expect(isIssueClosed('PAN-1613')).resolves.toBe(false);
    warn.mockRestore();
  });
});
