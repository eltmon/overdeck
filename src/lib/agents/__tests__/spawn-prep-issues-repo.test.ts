/** PAN-8020: "in progress" and "in review" go to the ticket, never to the issue of the code repository with its number. */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({ createTracker: vi.fn() }));
vi.mock('../../tracker/factory.js', async (original) => ({ ...(await original<object>()), createTracker: mocks.createTracker }));

import { OVERDECK_HOME } from '../../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { transitionIssueToInProgress, transitionIssueToInReview } from '../spawn-prep.js';

const transitionIssue = vi.fn(() => Effect.void);
const register = (extra: Partial<ProjectConfig> = {}) => saveProjectsConfig({ projects: { app: { name: 'App', path: '/nowhere/app', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra } } });

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  mocks.createTracker.mockReset().mockReturnValue({ transitionIssue });
  transitionIssue.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { rmSync(PROJECTS_CONFIG_FILE, { force: true }); vi.restoreAllMocks(); });

describe('the state of a ticket at a spawn', () => {
  it('is written in issues_repo', async () => {
    register();
    await transitionIssueToInProgress('ABC-12', '/nowhere/app/workspaces/feature-abc-12');
    await transitionIssueToInReview('ABC-12', '/nowhere/app/workspaces/feature-abc-12');
    expect(mocks.createTracker.mock.calls).toEqual([[{ type: 'github', owner: 'o', repo: 'tickets' }], [{ type: 'github', owner: 'o', repo: 'tickets' }]]);
    expect(transitionIssue).toHaveBeenCalledTimes(2);
  });

  it('is written in github_repo when the tickets are with the code', async () => {
    register({ issues_repo: undefined });
    await transitionIssueToInProgress('ABC-12', '/nowhere/app/workspaces/feature-abc-12');
    expect(mocks.createTracker).toHaveBeenCalledWith({ type: 'github', owner: 'o', repo: 'code' });
  });

  it('is written nowhere while issues_repo is not a repository', async () => {
    register({ issues_repo: 'tickets' });
    await transitionIssueToInProgress('ABC-12', '/nowhere/app/workspaces/feature-abc-12').catch(() => undefined);
    expect(mocks.createTracker).not.toHaveBeenCalled();
  });
});
