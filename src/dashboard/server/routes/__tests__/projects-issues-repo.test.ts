/**
 * PAN-8091: GET and POST /api/projects/:projectKey/issues-repo, with a real projects.yaml and the real door. Only
 * GitHub and the two caches are mocked. The refusal and the warning are compared with the ones of the command.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rest: vi.fn(), membership: vi.fn(), tracker: vi.fn() }));
vi.mock('../../../../lib/github-quota/github-rest.js', async (original) => ({ ...(await original<object>()), githubRest: mocks.rest }));
vi.mock('../../services/pipeline-membership.js', () => ({ getProjectPipelineMembership: { invalidate: mocks.membership } }));
vi.mock('../../services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ invalidateTracker: mocks.tracker }) }));
vi.mock('../../../../cli/exit.js', () => ({ exitCli: async (code: number) => { throw new Error(`exit ${code}`); } }));

import { projectIssuesRepoCommand } from '../../../../cli/commands/project-issues-repo.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome, OVERDECK_HOME } from '../../../../lib/paths.js';
import { getProjectSync, invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../../lib/projects.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { projectsIssuesRepoRouteLayer } from '../projects-issues-repo.js';

let root: string;
const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const yaml = () => readFileSync(PROJECTS_CONFIG_FILE, 'utf-8');

async function request(method: 'GET' | 'POST', key: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost/api/projects/${key}/issues-repo`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(projectsIssuesRepoRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))));
  const bytes = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(bytes ? new TextDecoder().decode(bytes) : '{}') as Record<string, unknown> };
}

/** What the command prints for the same change. */
async function command(repository: string): Promise<string> {
  const lines: string[] = [];
  const print = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  const spies = [vi.spyOn(console, 'log').mockImplementation(print), vi.spyOn(console, 'error').mockImplementation(print)];
  await projectIssuesRepoCommand('web', repository).catch(() => undefined);
  for (const spy of spies) spy.mockRestore();
  return lines.join('\n');
}

function resetAuth() {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
}

const register = (extra: object = {}) => saveProjectsConfig({ projects: { web: { name: 'Web', path: root, issue_prefix: 'WEB', github_repo: 'acme/web', ...extra } } });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'projects-issues-repo-'));
  mkdirSync(OVERDECK_HOME, { recursive: true });
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  resetAuth();
  mocks.membership.mockReset();
  mocks.tracker.mockReset().mockResolvedValue(undefined);
  mocks.rest.mockReset().mockResolvedValue({ status: 200, body: { private: false }, nextPath: null });
  register();
});

afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  invalidateProjectsConfigCache();
  resetAuth();
});

describe('GET', () => {
  it('answers the setting and asks GitHub nothing', async () => {
    register({ issues_repo: 'acme/tickets' });
    expect(await request('GET', 'web')).toEqual({ status: 200, body: { value: 'acme/tickets', code: 'acme/web', unsupported: null, openWorkspaces: [] } });
    expect(mocks.rest).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown project', async () => {
    expect((await request('GET', 'nope')).status).toBe(404);
  });
});

describe('POST', () => {
  it('saves, gives the warning of the command, and reads the issues again', async () => {
    const answer = await request('POST', 'web', { value: 'acme/tickets' });
    expect(answer).toEqual({ status: 200, body: { value: 'acme/tickets', code: 'acme/web', unsupported: null, openWorkspaces: [], warning: 'acme/tickets is public. Everyone can read the tickets in it.' } });
    expect(getProjectSync('web')?.issues_repo).toBe('acme/tickets');
    expect(mocks.membership).toHaveBeenCalledWith(root);
    expect(mocks.tracker).toHaveBeenCalledWith('github');
    register();
    expect(await command('acme/tickets')).toContain(answer.body.warning);
  });

  it('removes the setting with null, and does not poll again when nothing changed', async () => {
    register({ issues_repo: 'acme/tickets' });
    expect((await request('POST', 'web', { value: null })).body.value).toBeNull();
    expect(getProjectSync('web')?.issues_repo).toBeUndefined();
    await request('POST', 'web', { value: null });
    expect(mocks.tracker).toHaveBeenCalledTimes(1);
  });

  it('answers 409 with the refusal of the command while a workspace is open', async () => {
    mkdirSync(join(root, 'workspaces', 'feature-web-3'), { recursive: true });
    writeFileSync(join(root, 'workspaces', 'feature-web-3', 'README.md'), 'x');
    const before = yaml();
    const answer = await request('POST', 'web', { value: 'acme/tickets' });
    expect(answer).toEqual({ status: 409, body: { error: 'web has open workspaces: WEB-3. Finish or remove them first.' } });
    expect(await command('acme/tickets')).toContain(answer.body.error);
    expect(yaml()).toBe(before);
    expect(mocks.tracker).not.toHaveBeenCalled();
  });

  it.each<[string, string, unknown, Record<string, string>, number[]]>([
    ['without the mutation headers', 'web', { value: 'acme/tickets' }, {}, [401, 403]],
    ['for an unknown project', 'nope', { value: 'acme/tickets' }, AUTHED, [404]],
    ['with a number', 'web', { value: 7 }, AUTHED, [400]],
    ['without a value', 'web', {}, AUTHED, [400]],
    ['with a null body', 'web', null, AUTHED, [400]],
  ])('refuses %s and writes nothing', async (_name, key, body, headers, statuses) => {
    const before = yaml();
    expect(statuses).toContain((await request('POST', key, body, headers)).status);
    expect(yaml()).toBe(before);
    expect(mocks.rest).not.toHaveBeenCalled();
  });
});
