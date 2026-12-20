/** PAN-6924 WI-5: the tracker factory and the doctor's resolver choose the same site and credentials. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { trackerKeys } = vi.hoisted(() => ({ trackerKeys: {} as Record<string, string | undefined> }));
vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { trackerKeys } }),
  loadConfigNoMigration: async () => ({ config: { trackerKeys } }),
}));

import { createJiraTrackerForProject } from '../../../../src/lib/tracker/factory.js';
import { TrackerAuthError } from '../../../../src/lib/tracker/interface.js';
import { markDisconnected, selectBinding } from '../../../../src/lib/tracker/jira-bindings.js';
import { type JiraProjectConfig, resolveJiraCredentials } from '../../../../src/lib/tracker/jira-config.js';
import { setJiraOAuthTransport } from '../../../../src/lib/tracker/jira-request.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';

const A = 'https://a.atlassian.net';
const B = 'https://b.atlassian.net';
const DC = 'https://jira.example.com';
// Built at runtime so push protection never sees a token-shaped literal (NFR-3).
const token = ['fake', 'jira', 'token'].join('-');
const project = (jira?: JiraProjectConfig): ProjectConfig => ({ name: 'P', path: '/p', issue_prefix: 'PROJ', tracker: 'jira', ...(jira ? { jira } : {}) }) as unknown as ProjectConfig;

let home = '';
const oauthCalls: string[] = [];
const direct = vi.fn(async (input: RequestInfo | URL) => Response.json({ accountId: 'a', name: 'a', url: String(input) }));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-jira-factory-'));
  vi.stubEnv('OVERDECK_HOME', home);
  for (const name of ['JIRA_API_TOKEN', 'JIRA_EMAIL', 'JIRA_BASE_URL']) vi.stubEnv(name, '');
  for (const key of Object.keys(trackerKeys)) delete trackerKeys[key];
  Object.assign(trackerKeys, { jira: token, jiraEmail: 'dev@example.com', jiraBaseUrl: B });
  oauthCalls.length = 0;
  direct.mockClear();
  vi.stubGlobal('fetch', direct);
  setJiraOAuthTransport(async (request) => {
    oauthCalls.push(request.workspaceId);
    return { status: 200, retryAfter: null, body: JSON.stringify({ accountId: 'a' }) };
  });
  await selectBinding(A, { cloudId: 'cloud-1', workspaceId: '1'.repeat(64), deviceId: 'd' }, null);
});
afterEach(async () => {
  setJiraOAuthTransport(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('createJiraTracker and resolveJiraCredentials (PAN-6924)', () => {
  it('CLI and dashboard select the same site and the same kind of credentials', async () => {
    const cases: Array<[JiraProjectConfig | undefined, string, 'oauth' | 'token']> = [
      [{ site: A }, A, 'oauth'],
      [{ site: `${A}/` }, A, 'oauth'],
      [undefined, B, 'token'],
      [{ site: DC }, DC, 'token'],
      [{ site: A, deployment: 'datacenter' }, A, 'token'],
    ];
    for (const [jira, site, kind] of cases) {
      oauthCalls.length = 0;
      direct.mockClear();
      const config = project(jira);
      const tracker = createJiraTrackerForProject('p', config);
      const resolved = await resolveJiraCredentials(config);
      const label = JSON.stringify(jira ?? null);
      expect(tracker.site, label).toBe(site);
      expect(resolved?.site.replace(/\/$/, ''), label).toBe(site);
      expect(resolved?.kind ?? 'token', label).toBe(kind);
      await Effect.runPromise(tracker.currentUser());
      expect(oauthCalls, label).toEqual(kind === 'oauth' ? ['1'.repeat(64)] : []);
      expect(direct.mock.calls.length > 0, label).toBe(kind === 'token');
    }
  });

  it('uses the connected default when nothing names a site', async () => {
    for (const key of Object.keys(trackerKeys)) delete trackerKeys[key];
    expect(createJiraTrackerForProject('p', project()).site).toBe(A);
    await expect(resolveJiraCredentials(project())).resolves.toMatchObject({ kind: 'oauth', site: A });
    expect(() => createJiraTrackerForProject('p', project({ site: B }))).toThrow(TrackerAuthError);
  });

  it('a disconnected site never goes back to a token by itself', async () => {
    await markDisconnected('1'.repeat(64));
    vi.stubEnv('JIRA_API_TOKEN', token);
    expect(() => createJiraTrackerForProject('p', project({ site: A }))).toThrow(/disconnected/);
    await expect(resolveJiraCredentials(project({ site: A }))).rejects.toThrow(/disconnected/);
    expect(createJiraTrackerForProject('p', project()).site).toBe(B);
  });
});
