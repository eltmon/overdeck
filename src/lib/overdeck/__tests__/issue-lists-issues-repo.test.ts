/** PAN-8020: the lists that ask GitHub for a project's issues ask the repository that has the tickets. */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({ gh: vi.fn(), graphql: vi.fn(), createTracker: vi.fn(), prs: vi.fn(async () => []) }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.gh }));
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.graphql }));
vi.mock('../../tracker/index.js', async (original) => ({ ...(await original<object>()), createTracker: mocks.createTracker }));
vi.mock('../../config.js', async (original) => ({ ...(await original<object>()), loadConfigSync: () => ({ trackers: { primary: 'github' } }) }));

import { listCommand } from '../../../cli/commands/issues.js';
import { jsonResponse } from '../../../dashboard/server/http-helpers.js';
import { listSubstrateIssues, resetSubstrateIssuesForTests } from '../../flywheel/substrate-issues.js';
import { OVERDECK_HOME, packageRoot } from '../../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { handleRetrospectiveConversationCreate } from '../conversation-retrospective.js';

const register = (extra: Partial<ProjectConfig> = {}) => saveProjectsConfig({ projects: { app: { name: 'App', path: '/nowhere/app', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra } } });

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  vi.clearAllMocks();
  mocks.gh.mockResolvedValue({ stdout: '[]' });
  mocks.createTracker.mockReturnValue({ listIssues: () => Effect.succeed([]) });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  resetSubstrateIssuesForTests();
});
afterEach(() => { rmSync(PROJECTS_CONFIG_FILE, { force: true }); vi.restoreAllMocks(); });

describe('a split project', () => {
  it('pan issues lists the tickets repository', async () => {
    register();
    await listCommand({});
    expect(mocks.createTracker).toHaveBeenCalledWith(expect.objectContaining({ type: 'github', owner: 'o', repo: 'tickets' }));
  });

  it('the substrate list asks the tickets repository', async () => {
    register();
    mocks.graphql.mockResolvedValue({ errors: [], data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
    await listSubstrateIssues('/nowhere/app', new Date('2026-12-01T00:00:00Z'));
    expect(JSON.stringify(mocks.graphql.mock.calls)).toContain('tickets');
    expect(JSON.stringify(mocks.graphql.mock.calls)).not.toContain('code');
  });

  const kickoff = async () => {
    let message = '';
    await handleRetrospectiveConversationCreate({ window: '24h' }, {
      createConversation: async (body) => { message = String(body.message); return jsonResponse({}); },
      loadTemplate: async () => '{{PROJECT_LINES}}\n{{EVIDENCE}}',
    });
    return message;
  };

  it('the retrospective reads the tickets repository and names both', async () => {
    register();
    expect(await kickoff()).toContain('- app: repo /nowhere/app; github o/code; tickets o/tickets');
    const lists = mocks.gh.mock.calls.map(([args]) => (args as string[]).join(' ')).filter((line) => line.startsWith('issue list'));
    expect(lists).toEqual([expect.stringContaining('--repo o/tickets')]);
  });

  it('the retrospective says so when issues_repo is not a repository, and its line stays as it was without one', async () => {
    register({ issues_repo: 'tickets' });
    expect(await kickoff()).toContain('issues_repo of the project is not owner/repo');
    expect(mocks.gh.mock.calls.filter(([args]) => (args as string[])[0] === 'issue')).toEqual([]);
    register({ issues_repo: undefined });
    expect((await kickoff()).split('\n')[0]).toBe('- app: repo /nowhere/app; github o/code');
  });
});

it('every gh issue command an agent is told to run names the tickets repository', () => {
  for (const file of ['roles/flywheel.md', 'roles/retrospective.md', 'sync-sources/skills/pan-flywheel/SKILL.md']) {
    const text = readFileSync(join(packageRoot, file), 'utf8');
    // The list of forbidden writes in the retrospective names the bare verbs.
    const commands = text.split('\n').filter((line) => !line.startsWith('- no `gh issue')).join('\n').match(/`gh issue [^`]+`/g) ?? [];
    expect(commands.length, file).toBeGreaterThan(0);
    for (const command of commands) expect(command, file).toContain('--repo <tickets repo>');
  }
});
