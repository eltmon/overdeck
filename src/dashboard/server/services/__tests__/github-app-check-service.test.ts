import type { GitHubAppCheck, GitHubAppMissing, GitHubAppSetupState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../github-app-activation.js', () => ({ activateGitHubApp: vi.fn() }));

import {
  GITHUB_APP_CHECK_BOOT_DELAY_MS,
  GITHUB_APP_CHECK_DUE_DELAY_MS,
  GITHUB_APP_CHECK_INTERVAL_MS,
  gitHubAppCheckSnapshot,
  runGitHubAppCheck,
  startGitHubAppCheckService,
  stopGitHubAppCheckService,
  type GitHubAppCheckServiceDeps,
} from '../github-app-check-service.js';
import { KeptAnswers } from '../../../../lib/kept-answers.js';
import { setKeptStarts } from '../kept-starts.js';

const START = Date.parse('2026-12-20T00:00:00Z');
const ROW: GitHubAppMissing = {
  kind: 'event', name: 'workflow_run', label: 'Workflow run', access: null, tier: 'required', reason: 'A reason.', current: null,
};
const OPTIONAL_ROW: GitHubAppMissing = { ...ROW, name: 'push', tier: 'optional' };
const result = (missing: GitHubAppMissing[], error: string | null = null, optionalMissing: GitHubAppMissing[] = []): GitHubAppCheck => ({
  checkedAt: new Date(Date.now()).toISOString(), slug: 'overdeck-octo', permissionsUrl: 'https://github.com/settings/apps/overdeck-octo/permissions',
  missing, optionalMissing, installations: [], error,
});

let state: GitHubAppSetupState;
let missing: GitHubAppMissing[];
let optionalMissing: GitHubAppMissing[];
let error: string | null;
const check = vi.fn(async () => (error === null ? result(missing, null, optionalMissing) : result([], error)));
const findInstallation = vi.fn(async (): Promise<string | null> => null);
const writeInstallationId = vi.fn(async () => { state = 'connected'; });
const activate = vi.fn(async () => undefined);
const start = (overrides: Partial<GitHubAppCheckServiceDeps> = {}) => startGitHubAppCheckService({
  readState: async () => state, check, findInstallation, writeInstallationId, activate, mayWrite: () => true, keptMark: () => '1:2:list', ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const mock of [check, findInstallation, writeInstallationId, activate]) mock.mockClear();
  state = 'connected';
  missing = [];
  optionalMissing = [];
  error = null;
});
afterEach(() => {
  stopGitHubAppCheckService();
  setKeptStarts(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the schedule', () => {
  it('runs after 2 minutes, then every 6 hours, also while a row is missing', async () => {
    start();
    start();
    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_BOOT_DELAY_MS - 1);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_INTERVAL_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    missing = [ROW];
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_INTERVAL_MS - 1);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('no-item-tests.ac3: missing optional rows are kept but do not count as missing', async () => {
    start();
    optionalMissing = [OPTIONAL_ROW];
    await runGitHubAppCheck();
    expect(gitHubAppCheckSnapshot()).toMatchObject({ missingSince: null, check: { missing: [], optionalMissing: [OPTIONAL_ROW] } });
  });

  it('runs one pass for two requests at once, and none after it stops', async () => {
    start();
    await Promise.all([runGitHubAppCheck(), runGitHubAppCheck()]);
    expect(check).toHaveBeenCalledTimes(1);
    stopGitHubAppCheckService();
    await vi.advanceTimersByTimeAsync(2 * GITHUB_APP_CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('a restart (PAN-7439)', () => {
  const HOUR = 60 * 60_000;
  /** The home outlives the service: what `kept-starts.ts` holds stays. */
  async function restartAfter(ms: number, overrides: Partial<GitHubAppCheckServiceDeps> = {}) {
    stopGitHubAppCheckService();
    await vi.advanceTimersByTimeAsync(ms);
    check.mockClear();
    start(overrides);
  }
  beforeEach(() => { setKeptStarts(new KeptAnswers('starts', { path: '/nonexistent/kept-starts.json' })); });

  it('within 6 hours asks nothing until the check is due, and shows the last result', async () => {
    missing = [ROW];
    start();
    await runGitHubAppCheck();
    const before = gitHubAppCheckSnapshot();
    await restartAfter(HOUR);
    expect(gitHubAppCheckSnapshot()).toEqual(before);
    await vi.advanceTimersByTimeAsync(5 * HOUR - 1);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('sends a check started by hand at once', async () => {
    start();
    await runGitHubAppCheck();
    await restartAfter(HOUR);
    await runGitHubAppCheck();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another App or list', { keptMark: () => '9:2:list' }],
    ['no App', { keptMark: () => null }],
  ])('checks after 2 minutes for %s', async (_name, overrides) => {
    start();
    await runGitHubAppCheck();
    await restartAfter(HOUR, overrides);
    expect(gitHubAppCheckSnapshot().check).toBeNull();
    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_BOOT_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it.each([[0, 10], [0.5, 20]])('with a kept result that is due, comes at a random time after minute 10 (PAN-7615)', async (random, minute) => {
    expect(GITHUB_APP_CHECK_DUE_DELAY_MS).toEqual([10 * 60_000, 30 * 60_000]);
    start();
    await runGitHubAppCheck();
    await restartAfter(7 * HOUR, { random: () => random });
    await vi.advanceTimersByTimeAsync(minute * 60_000 - 1);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('keeps no result with an error', async () => {
    error = 'Overdeck could not reach GitHub.';
    start();
    await runGitHubAppCheck();
    await restartAfter(HOUR);
    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_BOOT_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('the snapshot', () => {
  it('holds since when a row is missing, and clears it when the row is granted', async () => {
    start();
    missing = [ROW];
    await runGitHubAppCheck();
    const since = gitHubAppCheckSnapshot().missingSince;
    expect(since).toBe('2026-12-20T00:00:00.000Z');
    await vi.advanceTimersByTimeAsync(GITHUB_APP_CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
    expect(gitHubAppCheckSnapshot().missingSince).toBe(since);
    missing = [];
    await runGitHubAppCheck();
    expect(gitHubAppCheckSnapshot()).toMatchObject({ missingSince: null, check: { missing: [] } });
  });

  it('keeps the last good rows when a pass fails', async () => {
    start();
    missing = [ROW];
    await runGitHubAppCheck();
    const since = gitHubAppCheckSnapshot().missingSince;
    error = 'Overdeck could not reach GitHub.';
    await runGitHubAppCheck();
    expect(gitHubAppCheckSnapshot()).toMatchObject({ missingSince: since, check: { missing: [ROW], error } });
  });

  it('does not raise a row when the first pass fails', async () => {
    start();
    error = 'Overdeck could not reach GitHub.';
    await runGitHubAppCheck();
    expect(gitHubAppCheckSnapshot()).toMatchObject({ missingSince: null, check: { missing: [], error } });
  });

  it.each(['none', 'incomplete'] as const)('asks GitHub nothing in state %s', async (setup) => {
    start();
    missing = [ROW];
    await runGitHubAppCheck();
    check.mockClear();
    state = setup;
    await runGitHubAppCheck();
    expect(check).not.toHaveBeenCalled();
    expect(findInstallation).not.toHaveBeenCalled();
    expect(gitHubAppCheckSnapshot()).toEqual({ check: null, missingSince: null });
  });
});

describe('an App that is created but not connected', () => {
  it('picks up an installation made while the dashboard was down', async () => {
    start();
    state = 'created';
    await runGitHubAppCheck();
    expect(writeInstallationId).not.toHaveBeenCalled();
    findInstallation.mockResolvedValueOnce('77');
    await runGitHubAppCheck();
    expect(writeInstallationId).toHaveBeenCalledWith('77');
    expect(activate).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('still checks when the search fails, and writes nothing where it may not', async () => {
    start({ findInstallation: async () => { throw new Error('GitHub could not answer (500).'); } });
    state = 'created';
    await runGitHubAppCheck();
    expect(check).toHaveBeenCalledTimes(1);
    stopGitHubAppCheckService();
    start({ mayWrite: () => false });
    await runGitHubAppCheck();
    expect(findInstallation).not.toHaveBeenCalled();
    expect(writeInstallationId).not.toHaveBeenCalled();
  });
});
