import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import {
  managedProfileName,
  profileExists,
  resolveProfileForOwner,
  type ProfileResolutionDeps,
} from '../profile-resolution.js';
import { createSqliteProfileStore, type ProfileStore, type StoredProfile } from '../profile-store.js';

// PAN-6044 WI-6, §5.4: first match wins.

const userProfile = (profileId: string): StoredProfile => ({
  profileId,
  name: profileId,
  kind: 'persistent',
  owner: null,
  source: null,
  createdAt: 1,
  updatedAt: 1,
});

describe('resolveProfileForOwner (PAN-6044, §5.4)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let profiles: ProfileStore;
  let config: Pick<NormalizedBrowserConfig, 'defaultProfile' | 'profileScope'>;

  const deps = (overrides: Partial<ProfileResolutionDeps> = {}): ProfileResolutionDeps => ({
    profiles,
    readConfig: () => config,
    projectForIssue: async (issueId) => (issueId.startsWith('PAN-') ? 'overdeck' : null),
    projectForConversation: async (name) => (name === 'conv-a' ? 'overdeck' : null),
    now: () => 1_000,
    ...overrides,
  });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-resolution-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    profiles = createSqliteProfileStore();
    config = { defaultProfile: 'default', profileScope: 'shared' };
    for (const id of ['p-own', 'p-project', 'p-default']) await profiles.insertProfile(userProfile(id));
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const issue = { kind: 'issue', issueId: 'PAN-1' } as const;

  it('picks the owner binding, then the project binding, then the scope rule, then the default profile', async () => {
    config = { defaultProfile: 'p-default', profileScope: 'project' };
    await profiles.setBinding({ kind: 'issue', issueId: 'PAN-1' }, 'p-own');
    await profiles.setBinding({ kind: 'project', projectKey: 'overdeck' }, 'p-project');
    expect(await resolveProfileForOwner(issue, deps())).toBe('p-own');

    await profiles.deleteBinding({ kind: 'issue', issueId: 'PAN-1' });
    expect(await resolveProfileForOwner(issue, deps())).toBe('p-project');

    await profiles.deleteBinding({ kind: 'project', projectKey: 'overdeck' });
    expect(await resolveProfileForOwner(issue, deps())).toBe('m-project-overdeck');

    expect(await resolveProfileForOwner({ kind: 'issue', issueId: 'ZZZ-1' }, deps())).toBe('p-default');
    expect(await resolveProfileForOwner({ kind: 'floating' }, deps())).toBe('p-default');
  });

  it('uses a conversation binding and the conversation project binding', async () => {
    await profiles.setBinding({ kind: 'project', projectKey: 'overdeck' }, 'p-project');
    expect(await resolveProfileForOwner({ kind: 'conversation', name: 'conv-a' }, deps())).toBe('p-project');
    await profiles.setBinding({ kind: 'conversation', name: 'conv-a' }, 'incognito');
    expect(await resolveProfileForOwner({ kind: 'conversation', name: 'conv-a' }, deps())).toBe('incognito');
  });

  it('skips a binding whose profile no longer exists', async () => {
    await profiles.setBinding({ kind: 'issue', issueId: 'PAN-1' }, 'p-deleted');
    await profiles.setBinding({ kind: 'project', projectKey: 'overdeck' }, 'p-project');
    expect(await resolveProfileForOwner(issue, deps())).toBe('p-project');
  });

  it("falls back to 'default' when browser.default_profile names a missing profile", async () => {
    config = { defaultProfile: 'p-gone', profileScope: 'shared' };
    expect(await resolveProfileForOwner(issue, deps())).toBe('default');
  });

  it("with scope 'workspace', creates the issue's managed profile exactly once", async () => {
    config = { defaultProfile: 'default', profileScope: 'workspace' };
    expect(await resolveProfileForOwner(issue, deps())).toBe('m-issue-PAN-1');
    expect(await resolveProfileForOwner(issue, deps())).toBe('m-issue-PAN-1');
    const managed = (await profiles.listProfiles()).filter((profile) => profile.kind === 'managed');
    expect(managed).toEqual([
      expect.objectContaining({
        profileId: 'm-issue-PAN-1',
        name: 'feature-pan-1',
        owner: { kind: 'issue', issueId: 'PAN-1' },
      }),
    ]);
    // A conversation with a project gets the project's managed profile; one without, the default.
    expect(await resolveProfileForOwner({ kind: 'conversation', name: 'conv-a' }, deps())).toBe('m-project-overdeck');
    expect(await resolveProfileForOwner({ kind: 'conversation', name: 'conv-b' }, deps())).toBe('default');
  });

  it("with scope 'shared', never creates a managed profile", async () => {
    expect(await resolveProfileForOwner(issue, deps())).toBe('default');
    expect(await profiles.listProfiles()).toHaveLength(3);
  });

  it('names managed profiles after the project key or feature-<issue>', () => {
    expect(managedProfileName({ kind: 'project', projectKey: 'acme' })).toBe('acme');
    expect(managedProfileName({ kind: 'issue', issueId: 'ACME-42' })).toBe('feature-acme-42');
  });

  it('knows built-in and stored profiles', async () => {
    expect(await profileExists('default', { profiles })).toBe(true);
    expect(await profileExists('incognito', { profiles })).toBe(true);
    expect(await profileExists('p-own', { profiles })).toBe(true);
    expect(await profileExists('p-nope', { profiles })).toBe(false);
  });
});
