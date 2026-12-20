import { describe, expect, it } from 'vitest';
import { appNameFor, buildManifest, isGitHubLogin, manifestFormAction, ownerChoices } from '../../../src/lib/github-app-manifest.js';

const user = { kind: 'user', login: 'octo' } as const;
const org = { kind: 'organization', login: 'acme' } as const;

describe('buildManifest', () => {
  it('asks for exactly the required rows and makes a private App', () => {
    expect(buildManifest({ owner: user, suffix: 'ab12', relayUrl: 'https://smee.io/x', redirectUrl: 'http://localhost:3011/cb' })).toEqual({
      name: 'overdeck-octo',
      url: 'https://overdeck.ai',
      hook_attributes: { url: 'https://smee.io/x', active: true },
      redirect_url: 'http://localhost:3011/cb',
      public: false,
      default_permissions: {
        metadata: 'read', pull_requests: 'write', contents: 'write', checks: 'write', statuses: 'write', issues: 'write', actions: 'read',
      },
      default_events: [
        'pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread',
        'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'issues', 'issue_comment',
      ],
    });
  });
});

describe('appNameFor', () => {
  it('cuts a long login to 34 characters and never ends in a dash', () => {
    const name = appNameFor({ kind: 'user', login: 'a'.repeat(39) }, 'ab12');
    expect(name).toBe(`overdeck-${'a'.repeat(25)}`);
    expect(name).toHaveLength(34);
    expect(appNameFor({ kind: 'user', login: `${'a'.repeat(24)}-bcd` }, 'ab12')).toBe(`overdeck-${'a'.repeat(24)}`);
  });

  it('uses the suffix when no login is known', () => {
    expect(appNameFor({ kind: 'user', login: null }, 'ab12')).toBe('overdeck-ab12');
  });
});

describe('manifestFormAction', () => {
  it('targets the account or the organization, with the state encoded', () => {
    expect(manifestFormAction(user, 'a b&c')).toBe('https://github.com/settings/apps/new?state=a%20b%26c');
    expect(manifestFormAction(org, 'a b&c')).toBe('https://github.com/organizations/acme/settings/apps/new?state=a%20b%26c');
  });
});

describe('logins', () => {
  it.each(['octo', 'a', 'octo-cat', 'octo_acme', 'A1', 'a'.repeat(39)])('accepts %s', (login) => {
    expect(isGitHubLogin(login)).toBe(true);
  });

  it.each(['', '-octo', '_octo', 'a/b', '../x', 'a b', 'a"><script>', 'a'.repeat(40)])('refuses %j', (login) => {
    expect(isGitHubLogin(login)).toBe(false);
    expect(() => manifestFormAction({ kind: 'organization', login }, 's')).toThrow('not a valid GitHub login');
    expect(() => appNameFor({ kind: 'organization', login }, 's')).toThrow('not a valid GitHub login');
  });
});

describe('ownerChoices', () => {
  const owners = (...names: string[]) => names.map((owner) => ({ owner, projects: [] }));

  it('lists the gh login first and each other project owner once', () => {
    expect(ownerChoices({ ghLogin: 'octo', appSlug: null, owners: owners('acme', 'Octo', 'ACME', 'beta', 'no good') })).toEqual([
      { kind: 'user', login: 'octo' },
      { kind: 'organization', login: 'acme' },
      { kind: 'organization', login: 'beta' },
    ]);
  });

  it('still offers the user without a gh login', () => {
    expect(ownerChoices({ ghLogin: null, appSlug: null, owners: owners('acme') })).toEqual([
      { kind: 'user', login: null },
      { kind: 'organization', login: 'acme' },
    ]);
  });
});
