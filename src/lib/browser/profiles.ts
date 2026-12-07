/**
 * Browser profiles (PAN-6044, PRD §5.4, §5.6): the `BrowserProfiles` Effect service behind the
 * profile routes, the CLI and Settings → Browser. It lists profiles with live cookie and tab
 * counts, creates, renames and deletes them, writes bindings and the three profile settings,
 * reopens a tab in another profile, and collects managed profiles whose owner is gone.
 *
 * Profiles and bindings are user data in `overdeck.db` (profile-store.ts); the settings are
 * config (settings.ts). Nothing derivable is stored: cookie counts, tab counts and "in use"
 * are read live. The service reaches pages only through `ServerBrowser` seams.
 *
 * GC (`sweep`): managed profiles whose issue workspace or project is gone, and linked-machine
 * partition directories whose link is gone, are deleted once at server start; a read (`list`)
 * never deletes anything. A profile is deleted only when its owner is known to be gone: any
 * lookup error, a missing or unreadable projects.yaml, or an unresolvable project means keep.
 * A managed profile with tabs (open or restorable) is kept until its tabs close.
 */
import { randomBytes } from 'node:crypto';
import { access, readdir, rm } from 'node:fs/promises';
import * as NodePath from 'node:path';

import {
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_SITE_PERMISSIONS,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
  type BrowserIdentityMode,
  type BrowserProfileBindingScope,
  type BrowserProfileList,
  type BrowserProfileScope,
  type BrowserProfileSource,
  type BrowserProfileView,
  type BrowserRecordingFrameRate,
  type BrowserAppearance,
  type BrowserGeneralSettings,
  type BrowserExecutionHost,
  type BrowserNetworkSettings,
  type BrowserSitePermission,
  type BrowserSiteSettings,
  type BrowserTabSnapshot,
} from '@overdeck/contracts';
import { Context, Effect, Layer, Schema } from 'effect';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { readBrowserConfig } from './config.js';
import { clearProfileCookies } from './cookie-clear.js';
import { withCookieMutationLock } from './cookie-import/mutation-lock.js';
import { browserProfilesDir } from './host-lock.js';
import { isPartitionOfProfile, sweepUnlinkedPartitions } from './partitions.js';
import {
  defaultProfileResolutionDeps,
  profileExists,
  resolveProfileForOwner,
  type ProfileResolutionDeps,
} from './profile-resolution.js';
import { createSqliteProfileStore, scopeColumns, type ProfileStore, type StoredProfile } from './profile-store.js';
import { normalizeZoomPercent, siteKey } from './site-display.js';
import { applyPartitionPermissions, clearSessionDecision } from './site-permissions.js';
import { forgetPasswordVault } from './passwords/vaults.js';
import { createSqliteSiteStore, type SiteStore } from './site-store.js';
import { documentUrlForAddress } from './documents/document-address.js';
import { documentAddressOf } from './documents/document-grants.js';
import {
  browserExtensionsDir,
  createSqliteExtensionInstallStore,
  preparedProfileDirectory,
  type ExtensionInstallStore,
} from './extensions/install-store.js';
import {
  BrowserExecutionHostError,
  BrowserOperationError,
  BrowserProfileNotFoundError,
  ServerBrowser,
  type ServerBrowserError,
} from './server-browser.js';
import {
  BrowserConfigSyntaxError,
  BrowserSettingsValidationError,
  readBrowserProfileSettings,
  saveBrowserProfileSettings,
  type BrowserProfileSettings,
} from './settings.js';
import type { NormalizedBrowserDesktop } from '../config-yaml/browser.js';
import { readPreviewTunnelPolicy, type PreviewTunnelDecision } from './desktop/tunnel-policy.js';

export class BrowserProfileNameError extends Schema.TaggedErrorClass<BrowserProfileNameError>()('BrowserProfileNameError', {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class BrowserProfileLimitError extends Schema.TaggedErrorClass<BrowserProfileLimitError>()('BrowserProfileLimitError', {
  maxProfiles: Schema.Number,
}) {
  override get message() {
    return `You have ${this.maxProfiles} profiles, the most a browser keeps. Delete one first.`;
  }
}

export class BrowserProfileReadOnlyError extends Schema.TaggedErrorClass<BrowserProfileReadOnlyError>()(
  'BrowserProfileReadOnlyError',
  { profileId: Schema.String },
) {
  override get message() {
    return `The profile "${this.profileId}" is managed by Overdeck and cannot be changed here.`;
  }
}

export class BrowserSameProfileError extends Schema.TaggedErrorClass<BrowserSameProfileError>()('BrowserSameProfileError', {
  profileId: Schema.String,
}) {
  override get message() {
    return `The tab already uses the profile "${this.profileId}".`;
  }
}

/** A site, origin, permission or display value the routes cannot use (route → 400). */
export class BrowserSiteInputError extends Schema.TaggedErrorClass<BrowserSiteInputError>()('BrowserSiteInputError', {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** No trusted certificate with that id exists (route → 404 `certificate_not_found`). */
export class BrowserCertificateNotFoundError extends Schema.TaggedErrorClass<BrowserCertificateNotFoundError>()(
  'BrowserCertificateNotFoundError',
  { id: Schema.String },
) {
  override get message() {
    return 'No trusted certificate with that id exists.';
  }
}

/** The settings write was refused: bad values (400) or a config.yaml syntax error (422). */
export class BrowserSettingsError extends Schema.TaggedErrorClass<BrowserSettingsError>()('BrowserSettingsError', {
  kind: Schema.Literals(['invalid', 'syntax']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export type BrowserProfilesError =
  | ServerBrowserError
  | BrowserProfileNameError
  | BrowserProfileLimitError
  | BrowserProfileReadOnlyError
  | BrowserSameProfileError
  | BrowserCertificateNotFoundError
  | BrowserSiteInputError
  | BrowserSettingsError;

/** The settings as the routes, CLI and Settings page name them; PAN-6039 adds the General keys and `executable`. */
export interface BrowserProfileSettingsView extends BrowserGeneralSettings {
  readonly defaultProfileId: string;
  readonly scope: BrowserProfileScope;
  readonly identity: BrowserIdentityMode;
  /** Absolute path of an external Chromium, or null for the bundled engine. */
  readonly executable: string | null;
  /** PAN-6047: `browser.network`. A write takes any subset of its fields. */
  readonly network: BrowserNetworkSettings;
  // PAN-6052: Settings → Browser → Agents & memory → Captures.
  readonly captureRetentionDays: number;
  readonly recordingFrameRate: BrowserRecordingFrameRate;
  readonly recordingShowInput: boolean;
  /** PAN-6050 D-20: Settings → Browser → Desktop app. A write takes `nativeRender` and/or `previewTunnel`. */
  readonly desktop: BrowserDesktopSettingsView;
}

/** PAN-6050 D-20: the desktop app's settings and the preview tunnel's effective switch. */
export interface BrowserDesktopSettingsView {
  readonly nativeRender: boolean;
  readonly previewTunnel: boolean;
  /** True when the managed policy decides the tunnel, so the toggle is disabled. */
  readonly previewTunnelLocked: boolean;
  /** Why the tunnel is off, or null when it is on. */
  readonly previewTunnelReason: string | null;
  /** The server's platform: the default-browser note depends on it (D-17). */
  readonly platform: NodeJS.Platform;
}

/** PAN-6039: the settings keys the routes pass to the door under their own names. */
export const BROWSER_GENERAL_SETTING_KEYS = [
  'searchEngine',
  'customSearchUrl',
  'openLinksIn',
  'homePage',
  'defaultZoom',
  'defaultAppearance',
  'defaultViewport',
  'downloadsDir',
  'executable',
  'keepSessionCookies',
  'offerToSavePasswords',
  'passwordFillReauth',
  'network',
  'captureRetentionDays',
  'recordingFrameRate',
  'recordingShowInput',
  'desktop',
] as const satisfies ReadonlyArray<keyof BrowserProfileSettingsView>;

export interface BrowserProfilesDeps {
  readonly profiles: ProfileStore;
  readonly sites: SiteStore;
  readonly resolution: ProfileResolutionDeps;
  readonly readConfig: () => NormalizedBrowserConfig;
  readonly readSettings: () => Promise<BrowserProfileSettings>;
  readonly saveSettings: (input: unknown) => Promise<BrowserProfileSettings>;
  /** PAN-6050 D-20: the preview tunnel's switch for these settings (default: config + managed policy). */
  readonly previewTunnel?: (desktop: NormalizedBrowserDesktop) => Promise<PreviewTunnelDecision>;
  readonly profilesDir: () => string;
  /** PAN-6048: extension rows and prepared folders go with a deleted profile. */
  readonly extensions: Pick<ExtensionInstallStore, 'deleteProfileRows'>;
  /** `~/.overdeck/browser/extensions`; a profile's prepared folder is `prepared/<enc(profileId)>` under it. */
  readonly extensionsDir: () => string;
  /**
   * The linked machines' environment ids, or null when they cannot be told (no machine-link file,
   * an unreadable one, or no links): the partition sweep then deletes nothing.
   */
  readonly linkedEnvironmentIds: () => Promise<string[] | null>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
  readonly rm: (path: string, options: { recursive: true; force: true }) => Promise<void>;
  /** Whether an issue's workspace directory still exists; `unknown` when it cannot be told. */
  readonly workspaceState: (issueId: string) => Promise<OwnerState>;
  /** Whether a project is still registered; `unknown` when it cannot be told. */
  readonly projectState: (projectKey: string) => Promise<OwnerState>;
  readonly newProfileId: () => string;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
  /** PAN-6046 (D-20): deletes the profile's saved-password vault; false or a rejection when it could not. */
  readonly forgetPasswordVault: (profileId: string) => Promise<boolean>;
}

/** What the GC knows about a managed profile's owner. Only `gone` deletes. */
export type OwnerState = 'present' | 'gone' | 'unknown';

/** The registered projects, or null when projects.yaml is missing, empty or unreadable (keep everything). */
async function registeredProjects(): Promise<Record<string, { path?: string; workspace?: { workspaces_dir?: string } }> | null> {
  const { loadProjectsConfig } = await import('../projects.js');
  const config = await Effect.runPromise(loadProjectsConfig()).catch(() => null);
  if (config === null || Object.keys(config.projects ?? {}).length === 0) return null;
  return config.projects as Record<string, { path?: string; workspace?: { workspaces_dir?: string } }>;
}

export async function defaultWorkspaceState(issueId: string): Promise<OwnerState> {
  const projects = await registeredProjects();
  if (projects === null) return 'unknown';
  const [{ resolveProjectFromIssue }, { defaultWorkspacePath }] = await Promise.all([
    import('../projects.js'),
    import('../workspace/stack-health.js'),
  ]);
  const resolved = await Effect.runPromise(resolveProjectFromIssue(issueId)).catch(() => null);
  const project = resolved ? projects[resolved.projectKey] : undefined;
  const path = project ? defaultWorkspacePath(issueId, project as Parameters<typeof defaultWorkspacePath>[1]) : null;
  if (path === null) return 'unknown';
  try {
    await access(path);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown';
  }
}

export async function defaultProjectState(projectKey: string): Promise<OwnerState> {
  const projects = await registeredProjects();
  if (projects === null) return 'unknown';
  return Object.hasOwn(projects, projectKey) ? 'present' : 'gone';
}

export function defaultBrowserProfilesDeps(overrides: Partial<BrowserProfilesDeps> = {}): BrowserProfilesDeps {
  const sites = overrides.sites ?? createSqliteSiteStore();
  const profiles = overrides.profiles ?? createSqliteProfileStore({ sites });
  return {
    profiles,
    sites,
    resolution: defaultProfileResolutionDeps({ profiles }),
    readConfig: readBrowserConfig,
    readSettings: () => readBrowserProfileSettings(),
    saveSettings: (input) => saveBrowserProfileSettings(input),
    profilesDir: browserProfilesDir,
    extensions: createSqliteExtensionInstallStore(),
    extensionsDir: browserExtensionsDir,
    linkedEnvironmentIds: async () => {
      // listLinks answers [] for a missing, unreadable or corrupt file alike, so no links means unknown.
      const { listLinks } = await import('../anywhere/link-store.js');
      const links = await listLinks().catch(() => []);
      return links.length === 0 ? null : links.map((link) => link.environmentId);
    },
    readdir: (path) => readdir(path),
    rm: (path, options) => rm(path, options),
    workspaceState: defaultWorkspaceState,
    projectState: defaultProjectState,
    newProfileId: () => `p-${randomBytes(4).toString('hex')}`,
    now: Date.now,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    forgetPasswordVault,
    ...overrides,
  };
}

export class BrowserProfiles extends Context.Service<
  BrowserProfiles,
  {
    /** Every profile with live counts. Never deletes anything. */
    readonly list: Effect.Effect<BrowserProfileList, BrowserProfilesError>;
    readonly create: (input: {
      readonly name: string;
      readonly bindTo?: BrowserProfileBindingScope;
      /** PAN-6045: where an imported profile's cookies came from; with it the kind is `imported`. */
      readonly source?: BrowserProfileSource;
    }) => Effect.Effect<BrowserProfileView, BrowserProfilesError>;
    readonly rename: (profileId: string, name: string) => Effect.Effect<BrowserProfileView, BrowserProfilesError>;
    /** Closes the profile's tabs and partitions, deletes its directories and rows. */
    readonly remove: (profileId: string) => Effect.Effect<{ readonly closedTabs: number }, BrowserProfilesError>;
    /** `profileId: null` removes the binding. */
    readonly setBinding: (scope: BrowserProfileBindingScope, profileId: string | null) => Effect.Effect<void, BrowserProfilesError>;
    readonly readSettings: Effect.Effect<BrowserProfileSettingsView, BrowserProfilesError>;
    readonly writeSettings: (input: Partial<BrowserProfileSettingsView>) => Effect.Effect<BrowserProfileSettingsView, BrowserProfilesError>;
    /**
     * Clears the profile's cookies (§5.11). `all` also forgets its trusted certificates and, when
     * it had any, restarts the partition (D-8). Incognito `all` closes the incognito context.
     */
    readonly clearCookies: (
      profileId: string,
      scope: 'all' | 'google',
    ) => Effect.Effect<{ readonly removed: number; readonly reloadedTabs: number }, BrowserProfilesError>;
    /**
     * Forgets a trusted certificate and restarts its profile's partition, because Chromium keeps
     * an allowed certificate for the life of the partition's process (D-8). Answers how many live
     * tabs were unloaded.
     */
    readonly forgetCertificate: (id: string) => Effect.Effect<{ readonly reloadedTabs: number }, BrowserProfilesError>;
    /** Opens the tab's page again in another profile, then closes the old tab. */
    /**
     * Opens the tab's page again in another profile, on another execution host, or both (PAN-6047),
     * then closes the old tab. A reopen that changes neither answers `same_partition`.
     */
    readonly reopen: (
      tabId: string,
      /** A profile id, or the profile and/or execution host to move to. */
      target: string | { readonly profileId?: string; readonly executionHost?: BrowserExecutionHost },
    ) => Effect.Effect<BrowserTabSnapshot, BrowserProfilesError>;
    /** P6 seam: the profile a new tab of this owner would use. */
    readonly resolveProfile: (owner: BrowserTabSnapshot['owner']) => Effect.Effect<string, BrowserProfilesError>;
    readonly profileExists: (profileId: string) => Effect.Effect<boolean, BrowserProfilesError>;
    /** The profile's site permissions, site display and trusted certificates. */
    readonly siteSettings: (profileId: string) => Effect.Effect<BrowserSiteSettings, BrowserProfilesError>;
    /** Writes a permission decision for an origin; `ask` deletes it. Re-applies the partition's grants. */
    readonly setSitePermission: (input: {
      readonly profileId: string;
      readonly origin: string;
      readonly permission: string;
      readonly decision: 'allow' | 'block' | 'ask';
    }) => Effect.Effect<BrowserSiteSettings, BrowserProfilesError>;
    /** Writes a site's zoom and appearance (an absent field keeps its value; both null deletes the row). */
    readonly setSiteDisplay: (input: {
      readonly profileId: string;
      readonly site: string;
      readonly zoomPercent?: number | null;
      readonly appearance?: BrowserAppearance | null;
    }) => Effect.Effect<BrowserSiteSettings, BrowserProfilesError>;
    /** Managed-profile GC and the unlinked-partition sweep. */
    readonly sweep: Effect.Effect<void>;
  }
>()('overdeck/browser/BrowserProfiles') {}

const toProfilesError = (cause: unknown): BrowserProfilesError => {
  if (cause instanceof BrowserSettingsValidationError) return new BrowserSettingsError({ kind: 'invalid', detail: cause.message });
  if (cause instanceof BrowserConfigSyntaxError) return new BrowserSettingsError({ kind: 'syntax', detail: cause.message });
  // Tagged errors (this module's and the host's: tab not found, engine unavailable, …) keep their type.
  if (typeof cause === 'object' && cause !== null && '_tag' in cause) return cause as BrowserProfilesError;
  return new BrowserOperationError({ detail: cause instanceof Error ? cause.message : String(cause) });
};

const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, BrowserProfilesError> =>
  Effect.tryPromise({ try: run, catch: toProfilesError });

const bindingKey = (scope: BrowserProfileBindingScope) => {
  const { kind, ref } = scopeColumns(scope);
  return `${kind}:${ref}`;
};

const navigableUrl = (snapshot: BrowserTabSnapshot): string | undefined => {
  const url =
    snapshot.lifecycle._tag === 'Crashed'
      ? snapshot.lifecycle.url
      : snapshot.navStatus._tag === 'Idle'
        ? undefined
        : snapshot.navStatus.url;
  return url === undefined || url === 'about:blank' ? undefined : url;
};

export const make = (browser: ServerBrowser['Service'], deps: BrowserProfilesDeps) => {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

  const userProfileCount = (stored: readonly StoredProfile[]) =>
    stored.filter((profile) => profile.kind === 'persistent' || profile.kind === 'imported').length;

  /** Trims and checks a name; `except` is the profile being renamed. */
  const checkName = async (raw: string, except?: string): Promise<string> => {
    const name = raw.trim();
    if (name === '') throw new BrowserProfileNameError({ detail: 'Enter a name for the profile.' });
    if (name.length > BROWSER_PROFILE_NAME_MAX_LENGTH) {
      throw new BrowserProfileNameError({ detail: `Profile names can be at most ${BROWSER_PROFILE_NAME_MAX_LENGTH} characters.` });
    }
    const taken = [
      ...BUILT_IN_BROWSER_PROFILES.map((profile) => ({ id: profile.id, name: profile.name })),
      ...(await deps.profiles.listProfiles()).map((profile) => ({ id: profile.profileId, name: profile.name })),
    ].some((profile) => profile.id !== except && profile.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new BrowserProfileNameError({ detail: `A profile named "${name}" already exists.` });
    return name;
  };

  const requireExisting = async (profileId: string) => {
    if (!(await profileExists(profileId, deps.resolution))) throw new BrowserProfileNotFoundError({ profileId });
  };

  const countCookies = async (profileId: string): Promise<number | null> => {
    const context = await run(browser.liveContext(profileId));
    if (context === null) return null;
    try {
      return (await context.cookies()).length;
    } catch {
      return null;
    }
  };

  const buildViews = async (): Promise<BrowserProfileView[]> => {
    const [stored, bindings, tabs] = await Promise.all([
      deps.profiles.listProfiles(),
      deps.profiles.listBindings(),
      run(browser.listTabs({ includeHidden: true })),
    ]);
    const openTabs = (profileId: string) => tabs.tabs.filter((tab) => tab.profileId === profileId).length;
    const boundTo = (profileId: string) => bindings.filter((binding) => binding.profileId === profileId).map((binding) => binding.scope);
    const builtIns = BUILT_IN_BROWSER_PROFILES.map(async (profile): Promise<BrowserProfileView> => ({
      id: profile.id,
      name: profile.name,
      kind: profile.kind,
      builtIn: true,
      source: null,
      owner: null,
      bindings: boundTo(profile.id),
      cookies: await countCookies(profile.id),
      openTabs: openTabs(profile.id),
      createdAt: null,
    }));
    const users = stored.map(async (profile): Promise<BrowserProfileView> => ({
      id: profile.profileId,
      name: profile.name,
      kind: profile.kind,
      builtIn: false,
      source: profile.source,
      owner: profile.owner,
      bindings: boundTo(profile.profileId),
      cookies: await countCookies(profile.profileId),
      openTabs: openTabs(profile.profileId),
      createdAt: new Date(profile.createdAt).toISOString(),
    }));
    return Promise.all([...builtIns, ...users]);
  };

  const viewOf = async (profileId: string): Promise<BrowserProfileView> => {
    const view = (await buildViews()).find((candidate) => candidate.id === profileId);
    if (!view) throw new BrowserProfileNotFoundError({ profileId });
    return view;
  };

  const desktopView = async (desktop: NormalizedBrowserDesktop): Promise<BrowserDesktopSettingsView> => {
    const decision = await (deps.previewTunnel ?? ((config) => readPreviewTunnelPolicy({ config: () => config })))(desktop);
    return {
      nativeRender: desktop.nativeRender,
      previewTunnel: desktop.previewTunnel,
      previewTunnelLocked: decision.locked,
      previewTunnelReason: decision.reason,
      platform: process.platform,
    };
  };

  const settingsView = async (settings: BrowserProfileSettings): Promise<BrowserProfileSettingsView> => ({
    defaultProfileId: settings.defaultProfile,
    scope: settings.profileScope,
    identity: settings.identity,
    searchEngine: settings.searchEngine,
    customSearchUrl: settings.customSearchUrl,
    openLinksIn: settings.openLinksIn,
    homePage: settings.homePage,
    defaultZoom: settings.defaultZoom as BrowserProfileSettingsView['defaultZoom'],
    defaultAppearance: settings.defaultAppearance,
    defaultViewport: settings.defaultViewport,
    downloadsDir: settings.downloadsDir,
    executable: settings.executable,
    keepSessionCookies: settings.keepSessionCookies,
    offerToSavePasswords: settings.offerToSavePasswords,
    passwordFillReauth: settings.passwordFillReauth,
    network: settings.network,
    captureRetentionDays: settings.captureRetentionDays,
    recordingFrameRate: settings.recordingFrameRate,
    recordingShowInput: settings.recordingShowInput,
    desktop: await desktopView(settings.desktop),
  });

  /** Deletes a profile: tabs, partition, directories, rows (extension rows and prepared folder too), and the default setting naming it. */
  const deleteProfile = async (profileId: string): Promise<number> => {
    const closedTabs = await run(browser.closeProfileTabs(profileId));
    await run(browser.restartPartition(profileId));
    const profilesDir = deps.profilesDir();
    const entries = await deps.readdir(profilesDir).catch(() => [] as readonly string[]);
    for (const entry of entries) {
      if (isPartitionOfProfile(entry, profileId)) await deps.rm(NodePath.join(profilesDir, entry), { recursive: true, force: true });
    }
    // PAN-6046 (D-20): its saved logins go with it; a failure does not stop the deletion.
    if (!(await deps.forgetPasswordVault(profileId).catch(() => false))) {
      deps.warn(`[browser] could not delete saved passwords for profile ${profileId}`);
    }
    await deps.profiles.deleteProfileRows(profileId);
    await deps.extensions.deleteProfileRows(profileId);
    await deps.rm(preparedProfileDirectory(deps.extensionsDir(), profileId), { recursive: true, force: true });
    if (deps.readConfig().defaultProfile === profileId) {
      await deps.saveSettings({ defaultProfile: DEFAULT_BROWSER_PROFILE_ID });
    }
    return closedTabs;
  };

  const sweepManagedProfiles = async () => {
    for (const profile of await deps.profiles.listProfiles()) {
      if (profile.kind !== 'managed' || profile.owner === null) continue;
      const owner = profile.owner;
      // Any lookup error means keep: a profile is deleted only when its owner is known to be gone.
      const state: OwnerState = await (owner.kind === 'issue'
        ? deps.workspaceState(owner.issueId)
        : owner.kind === 'project'
          ? deps.projectState(owner.projectKey)
          : Promise.resolve<OwnerState>('present')
      ).catch((): OwnerState => 'unknown');
      if (state !== 'gone') continue;
      if ((await run(browser.tabsForProfile(profile.profileId))).length > 0) continue;
      await deleteProfile(profile.profileId).catch((error: unknown) =>
        deps.warn(`[browser] could not delete managed profile ${profile.profileId}:`, error),
      );
    }
  };

  const sweep = Effect.promise(async () => {
    await sweepManagedProfiles().catch((error: unknown) => deps.warn('[browser] managed profile sweep failed:', error));
    await deps
      .linkedEnvironmentIds()
      .then((linkedEnvironmentIds) =>
        linkedEnvironmentIds === null
          ? []
          : sweepUnlinkedPartitions({
              profilesDir: deps.profilesDir(),
              linkedEnvironmentIds,
              // P8 opens only local partitions, which the sweep never matches.
              inUse: new Set(),
              readdir: deps.readdir,
              rm: deps.rm,
            }),
      )
      .catch((error: unknown) => deps.warn('[browser] partition sweep failed:', error));
  });

  // A read never deletes: the sweep runs at server start only (layer below).
  const list = Effect.gen(function* () {
    return yield* attempt(async (): Promise<BrowserProfileList> => {
      const settings = await deps.readSettings();
      const defaultProfileId = (await profileExists(settings.defaultProfile, deps.resolution))
        ? settings.defaultProfile
        : DEFAULT_BROWSER_PROFILE_ID;
      return {
        profiles: await buildViews(),
        defaultProfileId,
        scope: settings.profileScope,
        identity: settings.identity,
        limits: { maxProfiles: BROWSER_PROFILE_MAX_COUNT, nameMaxLength: BROWSER_PROFILE_NAME_MAX_LENGTH },
      };
    });
  });

  const create: BrowserProfiles['Service']['create'] = (input) =>
    attempt(async () => {
      const name = await checkName(input.name);
      const stored = await deps.profiles.listProfiles();
      if (userProfileCount(stored) >= BROWSER_PROFILE_MAX_COUNT) {
        throw new BrowserProfileLimitError({ maxProfiles: BROWSER_PROFILE_MAX_COUNT });
      }
      let profileId = deps.newProfileId();
      while (stored.some((profile) => profile.profileId === profileId)) profileId = deps.newProfileId();
      const now = deps.now();
      const source = input.source ?? null;
      const kind = source === null ? 'persistent' : 'imported';
      await deps.profiles.insertProfile({ profileId, name, kind, owner: null, source, createdAt: now, updatedAt: now });
      if (input.bindTo !== undefined) await deps.profiles.setBinding(input.bindTo, profileId);
      return viewOf(profileId);
    });

  const rename: BrowserProfiles['Service']['rename'] = (profileId, rawName) =>
    attempt(async () => {
      if (isBuiltInBrowserProfileId(profileId)) throw new BrowserProfileReadOnlyError({ profileId });
      const profile = await deps.profiles.getProfile(profileId);
      if (profile === null) throw new BrowserProfileNotFoundError({ profileId });
      if (profile.kind === 'managed') throw new BrowserProfileReadOnlyError({ profileId });
      const name = await checkName(rawName, profileId);
      await deps.profiles.updateProfile(profileId, { name });
      return viewOf(profileId);
    });

  const remove: BrowserProfiles['Service']['remove'] = (profileId) =>
    attempt(async () => {
      if (isBuiltInBrowserProfileId(profileId)) throw new BrowserProfileReadOnlyError({ profileId });
      if ((await deps.profiles.getProfile(profileId)) === null) throw new BrowserProfileNotFoundError({ profileId });
      return { closedTabs: await deleteProfile(profileId) };
    });

  const setBinding: BrowserProfiles['Service']['setBinding'] = (scope, profileId) =>
    attempt(async () => {
      if (profileId === null) return deps.profiles.deleteBinding(scope);
      await requireExisting(profileId);
      await deps.profiles.setBinding(scope, profileId);
      // Bindings that name deleted profiles are dropped on the next write (§5.4).
      for (const binding of await deps.profiles.listBindings()) {
        if (bindingKey(binding.scope) === bindingKey(scope)) continue;
        if (!(await profileExists(binding.profileId, deps.resolution))) await deps.profiles.deleteBinding(binding.scope);
      }
    });

  const readSettings = attempt(async () => settingsView(await deps.readSettings()));

  const writeSettings: BrowserProfiles['Service']['writeSettings'] = (input) =>
    attempt(async () => {
      if (typeof input.defaultProfileId === 'string') await requireExisting(input.defaultProfileId.trim());
      const saved = await deps.saveSettings({
        ...(input.defaultProfileId === undefined ? {} : { defaultProfile: input.defaultProfileId }),
        ...(input.scope === undefined ? {} : { profileScope: input.scope }),
        ...(input.identity === undefined ? {} : { identity: input.identity }),
        ...Object.fromEntries(BROWSER_GENERAL_SETTING_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]])),
      });
      // PAN-6045: turning it off deletes every snapshot; turning it on snapshots the open partitions.
      if (input.keepSessionCookies !== undefined) await run(browser.setSessionCookiesEnabled(saved.keepSessionCookies));
      return settingsView(saved);
    });

  const clearCookies: BrowserProfiles['Service']['clearCookies'] = (profileId, scope) =>
    attempt(async () => {
      await requireExisting(profileId);
      if (profileId === INCOGNITO_BROWSER_PROFILE_ID) {
        // FR-12: clearing all forgets the profile's trusted certificates, open or not; closing the
        // context below also drops Chromium's cached allowance.
        if (scope === 'all') await deps.sites.deleteTrustForProfile(profileId);
        // No cookies to clear when it is not open; closing it drops every incognito cookie.
        const context = await run(browser.liveContext(profileId));
        if (context === null) return { removed: 0, reloadedTabs: 0 };
        if (scope === 'google') return { ...(await clearProfileCookies(context, scope, profileId)), reloadedTabs: 0 };
        const removed = (await countCookies(profileId)) ?? 0;
        return { removed, reloadedTabs: await run(browser.restartPartition(profileId)) };
      }
      const context = await run(browser.partitionContext(profileId));
      // PAN-6045 H-4: under the cookie lock, then the session snapshot is rewritten so a stale one cannot resurrect them.
      const { removed } = await withCookieMutationLock(profileId, () => clearProfileCookies(context, scope, profileId));
      await run(browser.saveSessionCookies(profileId));
      if (scope === 'google' || (await deps.sites.deleteTrustForProfile(profileId)) === 0) return { removed, reloadedTabs: 0 };
      return { removed, reloadedTabs: await run(browser.restartPartition(profileId)) };
    });

  const forgetCertificate: BrowserProfiles['Service']['forgetCertificate'] = (id) =>
    attempt(async () => {
      const found = await deps.sites.getTrustById(id);
      if (found === null) throw new BrowserCertificateNotFoundError({ id });
      await deps.sites.deleteTrust(found.profileId, id);
      return { reloadedTabs: await run(browser.restartPartition(found.profileId)) };
    });

  const readSiteSettings = async (profileId: string): Promise<BrowserSiteSettings> => {
    await requireExisting(profileId);
    const [permissions, display, certificates] = await Promise.all([
      deps.sites.listPermissions(profileId),
      deps.sites.listDisplay(profileId),
      deps.sites.listTrust(profileId),
    ]);
    return { profileId, permissions, display, certificates };
  };

  const setSitePermission: BrowserProfiles['Service']['setSitePermission'] = (input) =>
    attempt(async () => {
      await requireExisting(input.profileId);
      const parsed = URL.parse(input.origin);
      if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw new BrowserSiteInputError({ detail: 'origin must be an http(s) origin such as https://meet.example.com.' });
      }
      if (!(BROWSER_SITE_PERMISSIONS as readonly string[]).includes(input.permission)) {
        throw new BrowserSiteInputError({ detail: `permission must be one of ${BROWSER_SITE_PERMISSIONS.join(', ')}.` });
      }
      const permission = input.permission as BrowserSitePermission;
      // A settings write replaces any session answer for this origin.
      clearSessionDecision(input.profileId, parsed.origin, permission);
      if (input.decision === 'ask') await deps.sites.deletePermission(input.profileId, parsed.origin, permission);
      else await deps.sites.setPermission(input.profileId, parsed.origin, permission, input.decision);
      const context = await run(browser.liveContext(input.profileId));
      if (context !== null) await applyPartitionPermissions(context, input.profileId, deps.sites);
      return readSiteSettings(input.profileId);
    });

  const setSiteDisplay: BrowserProfiles['Service']['setSiteDisplay'] = (input) =>
    attempt(async () => {
      await requireExisting(input.profileId);
      const site = input.site.trim().toLowerCase();
      if (site === '' || siteKey(`http://${site}/`) !== site) {
        throw new BrowserSiteInputError({ detail: 'site must be a host with an optional port, such as localhost:6006.' });
      }
      const current = await deps.sites.getDisplay(input.profileId, site);
      const zoomPercent =
        input.zoomPercent === undefined
          ? (current?.zoomPercent ?? null)
          : input.zoomPercent === null
            ? null
            : normalizeZoomPercent(input.zoomPercent);
      const appearance = input.appearance === undefined ? (current?.appearance ?? null) : input.appearance;
      await deps.sites.setDisplay(input.profileId, site, { zoomPercent, appearance });
      await run(browser.refreshSiteDisplay(input.profileId));
      return readSiteSettings(input.profileId);
    });

  // PAN-6052: a document's grant serves only its tab, so the reopened tab gets a fresh one.
  const reopenableUrl = async (url: string | undefined): Promise<string | undefined> => {
    const address = url === undefined ? null : documentAddressOf(url);
    return address === null ? url : documentUrlForAddress(address).catch(() => url);
  };

  const reopen: BrowserProfiles['Service']['reopen'] = (tabId, targetInput) =>
    attempt(async () => {
      const target = typeof targetInput === 'string' ? { profileId: targetInput } : targetInput;
      const old = await run(browser.getTab(tabId));
      const profileId = target.profileId ?? old.profileId;
      const executionHost = target.executionHost ?? old.executionHost;
      const sameHost =
        executionHost.kind === old.executionHost.kind &&
        (executionHost.kind === 'local' || (old.executionHost.kind === 'linked' && executionHost.environmentId === old.executionHost.environmentId));
      if (target.executionHost === undefined && old.profileId === profileId) throw new BrowserSameProfileError({ profileId });
      if (target.executionHost !== undefined && old.profileId === profileId && sameHost) {
        throw new BrowserExecutionHostError({ reason: 'same_partition', detail: 'The tab already browses in that profile on that machine.' });
      }
      await requireExisting(profileId);
      const url = await reopenableUrl(navigableUrl(old));
      const opened = await run(
        browser.openTab({ owner: old.owner, profileId, executionHost, hidden: old.hidden, ...(url === undefined ? {} : { url }) }),
      );
      await run(browser.closeTab(tabId));
      return opened;
    });

  return BrowserProfiles.of({
    list,
    create,
    rename,
    remove,
    setBinding,
    readSettings,
    writeSettings,
    clearCookies,
    forgetCertificate,
    reopen,
    resolveProfile: (owner) => attempt(() => resolveProfileForOwner(owner, deps.resolution)),
    profileExists: (profileId) => attempt(() => profileExists(profileId, deps.resolution)),
    siteSettings: (profileId) => attempt(() => readSiteSettings(profileId)),
    setSitePermission,
    setSiteDisplay,
    sweep,
  });
};

/** Depends on `ServerBrowser`; runs one GC sweep in the background at server start. */
export const layer = Layer.effect(
  BrowserProfiles,
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    const service = make(browser, defaultBrowserProfilesDeps());
    void Effect.runPromise(service.sweep);
    return service;
  }),
);
