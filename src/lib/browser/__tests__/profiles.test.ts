import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from '../partitions.js';
import { createSqliteProfileStore, type ProfileStore } from '../profile-store.js';
import { SESSION_COOKIE_FILE } from '../session-cookies.js';
import { createSqliteSiteStore } from '../site-store.js';
import { createSqliteExtensionInstallStore } from '../extensions/install-store.js';
import { createOsSeal } from '../passwords/os-seal.js';
import { createPasswordVaults, vaultFilePath } from '../passwords/vaults.js';
import {
  BrowserProfileLimitError,
  BrowserProfileNameError,
  BrowserProfileReadOnlyError,
  BrowserSameProfileError,
  make,
  type BrowserProfilesDeps,
} from '../profiles.js';
import { BrowserProfileNotFoundError } from '../server-browser.js';
import type { BrowserProfileSettings } from '../settings.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from './browser-host-fakes.js';

// PAN-6044 WI-6: the BrowserProfiles service (§5.6).

describe('BrowserProfiles (PAN-6044, §5.6)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let profiles: ProfileStore;
  let settings: BrowserProfileSettings;
  let harness: HostHarness;
  let removed: string[];
  let entries: string[];
  let workspaces: Set<string>;
  let nextId: number;

  const config = (): NormalizedBrowserConfig => ({
    ...DEFAULT_NORMALIZED_BROWSER,
    defaultProfile: settings.defaultProfile,
    profileScope: settings.profileScope,
    identity: settings.identity,
  });

  const deps = (overrides: Partial<BrowserProfilesDeps> = {}): BrowserProfilesDeps => ({
    profiles,
    sites: createSqliteSiteStore(),
    resolution: {
      profiles,
      readConfig: config,
      projectForIssue: async () => 'overdeck',
      projectForConversation: async () => null,
      now: () => 1_000,
    },
    readConfig: config,
    readSettings: async () => settings,
    // PAN-6050: a fixed preview-tunnel decision keeps the machine's managed policy out of the test.
    previewTunnel: async () => ({ allowed: true, locked: false, reason: null }),
    saveSettings: vi.fn(async (input: unknown) => {
      settings = { ...settings, ...(input as Partial<BrowserProfileSettings>) };
      return settings;
    }),
    profilesDir: () => '/test/browser/profiles',
    extensions: createSqliteExtensionInstallStore(),
    extensionsDir: () => '/test/browser/extensions',
    linkedEnvironmentIds: async () => [],
    readdir: async () => entries,
    rm: async (path) => void removed.push(path),
    workspaceState: async (issueId) => (workspaces.has(issueId) ? 'present' : 'gone'),
    projectState: async () => 'present',
    newProfileId: () => `p-${String(nextId++).padStart(8, '0')}`,
    now: () => Date.parse('2026-12-05T00:00:00.000Z'),
    warn: () => undefined,
    forgetPasswordVault: async () => true,
    ...overrides,
  });

  const service = async (overrides: Partial<BrowserProfilesDeps> = {}) => make(await harness.host(), deps(overrides));
  const runP = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-profiles-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    profiles = createSqliteProfileStore();
    settings = { defaultProfile: 'default', profileScope: 'shared', identity: 'standard', desktop: { nativeRender: true, previewTunnel: true, previewTunnelSet: false } } as BrowserProfileSettings;
    removed = [];
    entries = [];
    workspaces = new Set();
    nextId = 1;
    harness = hostHarness({ config: {} });
  });

  afterEach(async () => {
    await stopServerBrowser();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('lists the built-ins and user profiles with tab counts and bindings', async () => {
    const profilesService = await service();
    const work = await runP(profilesService.create({ name: ' Work ', bindTo: { kind: 'project', projectKey: 'overdeck' } }));
    expect(work).toMatchObject({ id: 'p-00000001', name: 'Work', kind: 'persistent', builtIn: false, openTabs: 0 });
    expect(work.bindings).toEqual([{ kind: 'project', projectKey: 'overdeck' }]);
    await runP((await harness.host()).openTab({ owner: { kind: 'floating' }, profileId: 'p-00000001' }));
    harness.contexts.get('p-00000001')!.cookieJar = [{ name: 'a', domain: 'a.test' }, { name: 'b', domain: 'b.test' }];

    const list = await runP(profilesService.list);
    expect(list.profiles.map((profile) => [profile.id, profile.kind, profile.builtIn])).toEqual([
      ['default', 'persistent', true],
      ['incognito', 'ephemeral', true],
      // PAN-6042 D-9: the built-in profile tabs agents open use.
      ['agents', 'persistent', true],
      ['p-00000001', 'persistent', false],
    ]);
    expect(list.profiles[3]!.openTabs).toBe(1);
    expect(list.profiles[3]!.cookies).toBe(2);
    // A partition that is not open has no cookie count.
    expect(list.profiles[1]!.cookies).toBeNull();
    expect(list).toMatchObject({ defaultProfileId: 'default', scope: 'shared', identity: 'standard', limits: { maxProfiles: 24, nameMaxLength: 48 } });
  });

  it('creates an imported profile that records its source (PAN-6045)', async () => {
    const profilesService = await service();
    const source = { browserFamily: 'Chrome', profileName: 'Personal', importedAt: '2026-12-06T12:00:00.000Z' };
    const created = await runP(profilesService.create({ name: 'ACME', source }));
    expect(created).toMatchObject({ name: 'ACME', kind: 'imported', source });
    expect(await profiles.getProfile(created.id)).toMatchObject({ kind: 'imported', source });
  });

  it('rewrites the session-cookie snapshot when cookies are cleared (PAN-6045 H-4)', async () => {
    const profilesDir = join(home, 'profiles');
    harness = hostHarness({ config: {}, deps: { profilesDir: () => profilesDir } });
    const profilesService = await service();
    const work = await runP(profilesService.create({ name: 'Work' }));
    await runP((await harness.host()).openTab({ owner: { kind: 'floating' }, profileId: work.id }));
    const context = harness.contexts.get(work.id)!;
    const session = (name: string, domain: string) => ({ name, value: `${name}-v`, domain, path: '/', expires: -1 });
    context.cookieJar = [session('g', '.google.com'), session('s', 'a.test')];
    // The fake pool does not run onContextOpen itself; attach the keeper the way the real pool does.
    await harness.contextsOptions()!.onContextOpen!(context as never, work.id, undefined);
    const snapshot = join(partitionDirectory(profilesDir, work.id, LOCAL_EXECUTION_HOST), SESSION_COOKIE_FILE);
    mkdirSync(dirname(snapshot), { recursive: true });

    await runP(profilesService.clearCookies(work.id, 'google'));
    const saved = JSON.parse(readFileSync(snapshot, 'utf8')) as { cookies: Array<{ domain: string }> };
    expect(saved.cookies.map((cookie) => cookie.domain)).toEqual(['a.test']);

    await runP(profilesService.clearCookies(work.id, 'all'));
    expect(existsSync(snapshot)).toBe(false);
  });

  it('refuses a 25th user profile', async () => {
    const profilesService = await service();
    for (let index = 0; index < 24; index += 1) await runP(profilesService.create({ name: `Profile ${index}` }));
    const error = await failure(profilesService.create({ name: 'One more' }));
    expect(error).toBeInstanceOf(BrowserProfileLimitError);
    expect(error.message).toBe('You have 24 profiles, the most a browser keeps. Delete one first.');
  });

  it('refuses empty, too long and case-insensitive duplicate names', async () => {
    const profilesService = await service();
    await runP(profilesService.create({ name: 'Work' }));
    expect(await failure(profilesService.create({ name: 'work' }))).toBeInstanceOf(BrowserProfileNameError);
    expect(await failure(profilesService.create({ name: 'DEFAULT' }))).toBeInstanceOf(BrowserProfileNameError);
    expect(await failure(profilesService.create({ name: '   ' }))).toBeInstanceOf(BrowserProfileNameError);
    expect(await failure(profilesService.create({ name: 'n'.repeat(49) }))).toBeInstanceOf(BrowserProfileNameError);
    // A rename to its own name with other casing is fine.
    expect((await runP(profilesService.rename('p-00000001', 'WORK'))).name).toBe('WORK');
  });

  it('refuses renaming or deleting built-ins and renaming managed profiles', async () => {
    const profilesService = await service();
    expect(await failure(profilesService.rename('default', 'Mine'))).toBeInstanceOf(BrowserProfileReadOnlyError);
    expect(await failure(profilesService.remove('default'))).toBeInstanceOf(BrowserProfileReadOnlyError);
    expect(await failure(profilesService.remove('incognito'))).toBeInstanceOf(BrowserProfileReadOnlyError);
    settings = { ...settings, profileScope: 'workspace' };
    await runP(profilesService.resolveProfile({ kind: 'issue', issueId: 'PAN-1' }));
    expect(await failure(profilesService.rename('m-issue-PAN-1', 'Mine'))).toBeInstanceOf(BrowserProfileReadOnlyError);
    expect(await failure(profilesService.rename('p-missing', 'Mine'))).toBeInstanceOf(BrowserProfileNotFoundError);
  });

  it('deletes a profile: closes its tabs, removes its directories and resets default_profile', async () => {
    const save = vi.fn(async (input: unknown) => {
      settings = { ...settings, ...(input as Partial<BrowserProfileSettings>) };
      return settings;
    });
    const profilesService = await service({ saveSettings: save });
    await runP(profilesService.create({ name: 'Work', bindTo: { kind: 'issue', issueId: 'PAN-1' } }));
    settings = { ...settings, defaultProfile: 'p-00000001' };
    const host = await harness.host();
    await runP(host.openTab({ owner: { kind: 'floating' }, profileId: 'p-00000001' }));
    await runP(host.openTab({ owner: { kind: 'floating' }, profileId: 'p-00000001' }));
    entries = ['default', 'p-00000001', 'p-00000001@0123456789abcdef', 'p-000000010'];

    expect(await runP(profilesService.remove('p-00000001'))).toEqual({ closedTabs: 2 });
    await settle();
    expect(removed).toEqual([
      '/test/browser/profiles/p-00000001',
      '/test/browser/profiles/p-00000001@0123456789abcdef',
      '/test/browser/extensions/prepared/p-00000001',
    ]);
    expect(save).toHaveBeenCalledWith({ defaultProfile: 'default' });
    expect(settings.defaultProfile).toBe('default');
    expect(await profiles.getProfile('p-00000001')).toBeNull();
    expect(await profiles.listBindings()).toEqual([]);
    expect((await runP(host.listTabs({ includeHidden: true }))).tabs).toEqual([]);
  });

  it('deleting a profile removes its extension rows and prepared folder and keeps other profiles (PAN-6048)', async () => {
    const extensions = createSqliteExtensionInstallStore({ warn: () => undefined });
    const profilesService = await service({ extensions });
    await runP(profilesService.create({ name: 'Work' }));
    await extensions.setProfileState('p-00000001', 'cjpalhdlnbpafiamejdnhcphjbkeiagm', { enabled: true });
    await extensions.setProfileState('p-00000001', 'nngceckbapebfimnlniiiahkandclblb', { pinned: true });
    await extensions.setProfileState('default', 'cjpalhdlnbpafiamejdnhcphjbkeiagm', { enabled: true });

    await runP(profilesService.remove('p-00000001'));
    await settle();

    expect(await extensions.listProfileStates('p-00000001')).toEqual([]);
    expect((await extensions.listProfileStates()).map((row) => row.profileId)).toEqual(['default']);
    expect(removed).toContain('/test/browser/extensions/prepared/p-00000001');
  });

  it('deletes the profile\'s saved-password vault with it (PAN-6046 D-20)', async () => {
    const seal = createOsSeal({ platform: 'linux', passwordsDir: '/unused', homeTag: 't', machine: 'm', keyProvider: () => Buffer.alloc(32, 1) });
    await seal.availability();
    const vaults = createPasswordVaults({ passwordsDir: join(home, 'browser', 'passwords'), seal, machine: 'm' });
    const profilesService = await service({ forgetPasswordVault: (profileId) => vaults.forget(profileId) });
    await runP(profilesService.create({ name: 'Work' }));
    await vaults.vaultFor('p-00000001')!.add({ origin: 'https://a.test', username: 'u', password: ['p', 'w'].join('') });
    const file = vaultFilePath(join(home, 'browser', 'passwords'), 'p-00000001');
    expect(existsSync(file)).toBe(true);

    await runP(profilesService.remove('p-00000001'));
    expect(existsSync(file)).toBe(false);
  });

  it('still deletes the profile when its vault cannot be deleted, warning with the profile id only', async () => {
    const warn = vi.fn();
    const profilesService = await service({ warn, forgetPasswordVault: () => Promise.reject(new Error('EBUSY secret detail')) });
    await runP(profilesService.create({ name: 'Work' }));
    await runP(profilesService.remove('p-00000001'));
    expect(await profiles.getProfile('p-00000001')).toBeNull();
    expect(warn).toHaveBeenCalledWith('[browser] could not delete saved passwords for profile p-00000001');
  });

  it('GC deletes a managed profile whose workspace is gone and keeps one that has tabs', async () => {
    settings = { ...settings, profileScope: 'workspace' };
    const profilesService = await service();
    for (const issueId of ['PAN-1', 'PAN-2', 'PAN-3']) await runP(profilesService.resolveProfile({ kind: 'issue', issueId }));
    workspaces.add('PAN-3');
    await runP((await harness.host()).openTab({ owner: { kind: 'floating' }, profileId: 'm-issue-PAN-2' }));

    await runP(profilesService.sweep);

    const ids = (await profiles.listProfiles()).map((profile) => profile.profileId);
    expect(ids).toEqual(['m-issue-PAN-2', 'm-issue-PAN-3']);
  });

  it('GC keeps a managed profile when its owner lookup is unknown or throws (security review)', async () => {
    settings = { ...settings, profileScope: 'project' };
    const resolution = (projectKey: string) => ({
      profiles,
      readConfig: config,
      projectForIssue: async () => projectKey,
      projectForConversation: async () => null,
      now: () => 1_000,
    });
    const make1 = async (overrides: Partial<BrowserProfilesDeps>) => service(overrides);
    // Three project-managed profiles.
    for (const key of ['alpha', 'beta', 'gamma']) {
      const created = await make1({ resolution: resolution(key) });
      await runP(created.resolveProfile({ kind: 'issue', issueId: 'PAN-9' }));
    }
    settings = { ...settings, profileScope: 'workspace' };
    const workspaceManaged = await service();
    await runP(workspaceManaged.resolveProfile({ kind: 'issue', issueId: 'PAN-1' }));

    const profilesService = await service({
      projectState: async (key) => {
        if (key === 'alpha') return 'unknown';
        if (key === 'beta') throw new Error('projects.yaml unreadable');
        return 'gone';
      },
      workspaceState: async () => {
        throw new Error('lookup failed');
      },
    });
    await runP(profilesService.sweep);

    expect((await profiles.listProfiles()).map((profile) => profile.profileId).sort()).toEqual([
      'm-issue-PAN-1',
      'm-project-alpha',
      'm-project-beta',
    ]);
  });

  it('the partition sweep deletes nothing when the linked machines cannot be told (re-check item 3)', async () => {
    entries = ['default', 'p-1@0123456789abcdef'];
    await runP((await service({ linkedEnvironmentIds: async () => null })).sweep);
    expect(removed).toEqual([]);
    // With a readable link list, a partition of an unlinked machine is deleted.
    await runP((await service({ linkedEnvironmentIds: async () => ['env-still-linked'] })).sweep);
    expect(removed).toEqual(['/test/browser/profiles/p-1@0123456789abcdef']);
  });

  it('listing profiles never deletes a managed profile (security review)', async () => {
    settings = { ...settings, profileScope: 'workspace' };
    const profilesService = await service();
    await runP(profilesService.resolveProfile({ kind: 'issue', issueId: 'PAN-1' }));
    // PAN-1's workspace is gone, but a read must not delete.
    const listed = await runP(profilesService.list);
    expect(listed.profiles.map((profile) => profile.id)).toContain('m-issue-PAN-1');
    expect(await profiles.getProfile('m-issue-PAN-1')).not.toBeNull();
  });

  it('writes bindings and refuses a binding to an unknown profile', async () => {
    const profilesService = await service();
    await runP(profilesService.setBinding({ kind: 'issue', issueId: 'PAN-1' }, 'incognito'));
    expect((await profiles.getBinding({ kind: 'issue', issueId: 'PAN-1' }))?.profileId).toBe('incognito');
    expect(await failure(profilesService.setBinding({ kind: 'issue', issueId: 'PAN-1' }, 'p-nope'))).toBeInstanceOf(
      BrowserProfileNotFoundError,
    );
    await runP(profilesService.setBinding({ kind: 'issue', issueId: 'PAN-1' }, null));
    expect(await profiles.getBinding({ kind: 'issue', issueId: 'PAN-1' })).toBeNull();
  });

  it('reads and writes settings with the route names', async () => {
    const profilesService = await service();
    expect(await runP(profilesService.readSettings)).toEqual({ defaultProfileId: 'default', scope: 'shared', identity: 'standard', desktop: { nativeRender: true, previewTunnel: true, previewTunnelLocked: false, previewTunnelReason: null, platform: process.platform } });
    expect(await runP(profilesService.writeSettings({ scope: 'project', identity: 'chrome' }))).toEqual({
      defaultProfileId: 'default',
      scope: 'project',
      identity: 'chrome',
      desktop: { nativeRender: true, previewTunnel: true, previewTunnelLocked: false, previewTunnelReason: null, platform: process.platform },
    });
    expect(await failure(profilesService.writeSettings({ defaultProfileId: 'p-nope' }))).toBeInstanceOf(BrowserProfileNotFoundError);
  });

  it('reopens a tab in another profile and refuses the same profile', async () => {
    const profilesService = await service();
    const host = await harness.host();
    const opened = await runP(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test', hidden: true }));
    expect(await failure(profilesService.reopen(opened.tabId, 'default'))).toBeInstanceOf(BrowserSameProfileError);

    const reopened = await runP(profilesService.reopen(opened.tabId, 'incognito'));
    expect(reopened).toMatchObject({ profileId: 'incognito', owner: { kind: 'issue', issueId: 'PAN-1' }, hidden: true });
    expect(harness.contexts.get('incognito')!.pagesOpened[0]!.gotos).toEqual(['https://a.test/']);
    const tabs = (await runP(host.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId);
    expect(tabs).toEqual([reopened.tabId]);
  });
});
