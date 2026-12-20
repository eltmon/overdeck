import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { gitHubAppMissingCount, gitHubAppRowId } from '@overdeck/contracts';
import {
  checkGitHubApp,
  fetchAppInstallations,
  findHomeInstallationId,
  gitHubAppRequirements,
  pickHomeInstallation,
  type AppInstallation,
} from '../../../src/lib/github-app-check.js';
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from '../../../src/lib/github-app-requirements.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const KEY = { appId: '4242', privateKey };
const required = <T extends { tier: string }>(rows: readonly T[]) => rows.filter(({ tier }) => tier === 'required');
const complete = () => ({
  permissions: Object.fromEntries(required(GITHUB_APP_PERMISSIONS).map(({ name, access }) => [name, access as string])),
  events: required(GITHUB_APP_EVENTS).map(({ name }) => name),
});
const without = (permission: string | null, event: string | null) => {
  const grants = complete();
  if (permission) delete grants.permissions[permission];
  return { ...grants, events: grants.events.filter((name) => name !== event) };
};
const app = (grants = complete(), owner = { login: 'octo', type: 'User' }) => ({ slug: 'overdeck-octo', owner, ...grants });
const installation = (id: number, login: string, grants = complete(), extra: Record<string, unknown> = {}) => ({
  id, account: { login }, html_url: `https://github.com/settings/installations/${id}`, suspended_at: null, ...grants, ...extra,
});

function github(registration: unknown, installations: unknown[], status = 200) {
  const mock = vi.fn(async (url: string | URL | Request) => {
    const { pathname, searchParams } = new URL(String(url));
    if (status !== 200) return new Response('{"message":"private answer"}', { status });
    if (pathname === '/app') return Response.json(registration);
    const page = Number(searchParams.get('page'));
    return Response.json(installations.slice((page - 1) * 100, page * 100));
  });
  return mock as typeof mock & typeof fetch;
}
const run = (fetchImpl: typeof fetch) => checkGitHubApp({ fetchImpl, readKey: async () => KEY, now: () => 0 });

describe('checkGitHubApp', () => {
  it('reports nothing required for a complete App, also with stronger and extra permissions, but names every optional gap only at the registration', async () => {
    const more = complete();
    more.permissions.metadata = 'write';
    more.permissions.contents = 'admin';
    more.permissions.packages = 'write';
    const check = await run(github(app(more), [installation(1, 'octo', more)]));
    expect(check).toMatchObject({
      checkedAt: '1970-01-01T00:00:00.000Z',
      slug: 'overdeck-octo',
      permissionsUrl: 'https://github.com/settings/apps/overdeck-octo/permissions',
      missing: [],
      error: null,
    });
    const optionalRowIds = gitHubAppRequirements().filter(({ tier }) => tier === 'optional').map((row) => gitHubAppRowId(row));
    expect(check.optionalMissing?.map((row) => gitHubAppRowId(row))).toEqual(optionalRowIds);
    expect(check.installations).toEqual([
      { id: '1', account: 'octo', missing: [], optionalMissing: [], reviewUrl: 'https://github.com/settings/installations/1' },
    ]);
  });

  it("optional-missing.ac1: names the operator's App's eight optional gaps and no required one", async () => {
    const grants = {
      permissions: { checks: 'read', statuses: 'write', contents: 'write', issues: 'read', metadata: 'read', pull_requests: 'write' },
      events: [
        'pull_request', 'pull_request_review', 'pull_request_review_thread', 'check_run', 'check_suite', 'status',
        'workflow_run', 'push', 'issues',
      ],
    };
    const check = await run(github(app(grants), [installation(1, 'octo', grants)]));
    expect(check.missing).toEqual([]);
    expect(gitHubAppMissingCount(check)).toBe(0);
    expect(check.optionalMissing?.map((row) => gitHubAppRowId(row))).toEqual([
      'checks:write', 'issues:write', 'actions:read', 'workflows:write', 'deployments:read',
      'pull_request_review_comment', 'issue_comment', 'deployment_status',
    ]);
  });

  it('optional-missing.ac2: a missing checks permission names one required row and one optional row', async () => {
    const noChecks = complete();
    delete noChecks.permissions.checks;
    const check = await run(github(app(noChecks), []));
    expect(check.missing).toContainEqual(expect.objectContaining({ kind: 'permission', name: 'checks', access: 'read' }));
    expect(check.optionalMissing).toContainEqual(expect.objectContaining({ kind: 'permission', name: 'checks', access: 'write' }));
  });

  it("optional-missing.ac3: an installation lacking an optional row the registration has gets it in its own optionalMissing", async () => {
    const registrationGrants = complete();
    registrationGrants.permissions.issues = 'write';
    const installationGrants = complete();
    const check = await run(github(app(registrationGrants), [installation(1, 'octo', installationGrants)]));
    expect(check.installations[0]!.missing).toEqual([]);
    expect(check.installations[0]!.optionalMissing).toMatchObject([{ kind: 'permission', name: 'issues', access: 'write' }]);
    expect(gitHubAppMissingCount(check)).toBe(0);
  });

  it('optional-missing.ac4: names the optional permission an event brings, only for workflow_run', () => {
    const byName = new Map(gitHubAppRequirements().map((row) => [row.name, row]));
    expect(byName.get('workflow_run')?.alsoAsks).toBe('Actions (read-only)');
    expect(byName.get('issue_comment')?.alsoAsks).toBeUndefined();
  });

  it('names a missing permission and event with reasons, and not again under the installation', async () => {
    const short = without('issues', 'check_suite');
    const check = await run(github(app(short), [installation(1, 'octo', short)]));
    expect(check.missing.map(({ kind, name, access, current }) => [kind, name, access, current])).toEqual([
      ['permission', 'issues', 'read', null],
      ['event', 'check_suite', null, null],
    ]);
    for (const { reason } of check.missing) expect(reason).not.toBe('');
    expect(check.permissionsUrl).toBe('https://github.com/settings/apps/overdeck-octo/permissions');
    expect(check.installations[0]!.missing).toEqual([]);
  });

  it('says what access is there when it is too weak', async () => {
    const weak = complete();
    weak.permissions.contents = 'read';
    const check = await run(github(app(weak), []));
    expect(check.missing).toMatchObject([{ name: 'contents', access: 'write', current: 'read' }]);
  });

  it('puts a change that waits for one account under that installation, with its page', async () => {
    const check = await run(github(app(), [
      installation(1, 'octo'),
      installation(2, 'acme', without('issues', 'check_suite'), { html_url: 'https://github.com/organizations/acme/settings/installations/2' }),
    ]));
    expect(check.missing).toEqual([]);
    expect(check.installations.map(({ account, missing, reviewUrl }) => [account, missing.map(({ kind, name }) => `${kind}:${name}`), reviewUrl])).toEqual([
      ['octo', [], 'https://github.com/settings/installations/1'],
      ['acme', ['permission:issues', 'event:check_suite'], 'https://github.com/organizations/acme/settings/installations/2'],
    ]);
  });

  it('links to GitHub only', async () => {
    const check = await run(github(app(), [installation(7, 'octo', complete(), { html_url: 'https://evil.example/x' })]));
    expect(check.installations[0]!.reviewUrl).toBe('https://github.com/settings/installations/7');
  });

  it('ignores a suspended installation', async () => {
    const check = await run(github(app(), [installation(1, 'octo', without('issues', null), { suspended_at: '2026-01-01T00:00:00Z' })]));
    expect(check.installations).toEqual([]);
  });

  it('links to the organization that owns the App', async () => {
    const check = await run(github(app(without('issues', null), { login: 'acme', type: 'Organization' }), []));
    expect(check.permissionsUrl).toBe('https://github.com/organizations/acme/settings/apps/overdeck-octo/permissions');
  });

  it('turns a refusal into a sentence with the status and no rows', async () => {
    const check = await run(github(app(), [], 401));
    expect(check).toMatchObject({ missing: [], installations: [], error: 'GitHub refused this App\'s key (401).' });
    expect(JSON.stringify(check)).not.toContain('private answer');
  });

  it('turns a network fault and a bad key into a sentence', async () => {
    const broken = vi.fn(async () => { throw new Error('socket text'); }) as unknown as typeof fetch;
    expect((await run(broken)).error).toBe('Overdeck could not reach GitHub.');
    const badKey = await checkGitHubApp({ fetchImpl: broken, readKey: async () => ({ appId: '1', privateKey: 'not a key' }) });
    expect(badKey.error).toBe('Overdeck could not use this App\'s private key.');
  });
});

describe('installations', () => {
  it('reads every page', async () => {
    const fetchImpl = github(app(), Array.from({ length: 101 }, (_, index) => installation(index + 1, `account-${index + 1}`)));
    expect(await fetchAppInstallations(KEY, { fetchImpl })).toHaveLength(101);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('picks the owner\'s installation, else the lowest id, else none', () => {
    const rows = [['30', 'beta'], ['4', 'acme'], ['12', 'Octo']].map(([id, account]) => ({ id, account, htmlUrl: null, permissions: {}, events: [] }) as AppInstallation);
    expect(pickHomeInstallation(rows, 'octo')?.id).toBe('12');
    expect(pickHomeInstallation(rows, 'nobody')?.id).toBe('4');
    expect(pickHomeInstallation([], 'octo')).toBeNull();
  });

  it('finds the home installation id', async () => {
    const readKey = async () => KEY;
    expect(await findHomeInstallationId({ readKey, fetchImpl: github(app(), []) })).toBeNull();
    expect(await findHomeInstallationId({ readKey, fetchImpl: github(app(), [installation(9, 'acme')]) })).toBe('9');
    expect(await findHomeInstallationId({ readKey, fetchImpl: github(app(), [installation(9, 'acme'), installation(11, 'octo')]) })).toBe('11');
    expect(await findHomeInstallationId({ readKey: async () => null, fetchImpl: github(app(), []) })).toBeNull();
  });
});
