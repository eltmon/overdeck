// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/extensions/browser-extension-permission-warnings.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/permissions/browser-extension-permission-summary.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/shared/browser/extensions/browser-extension-unsupported-features.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/renderer/src/components/browser-pane/assemble-chrome/extensions/browser-extension-permission-messages.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12): which access raises an install warning, after
// Chromium's permission messages, and its plain-language wording. Ported as is: the warning keys,
// host labels, the update check (`newBrowserExtensionWarnings`), the manifest permission summary and
// the unsupported-feature list. Overdeck adaptations: the wording lives on the server (the install
// preview and held updates carry finished strings) in English only, without i18n; `summarizeExtensionAccess`
// bundles warnings, site access and unsupported features for one manifest.
import type { BrowserExtensionUnsupportedFeature } from '@overdeck/contracts';

export type BrowserExtensionPermissionWarning =
  | 'history'
  | 'historyWrite'
  | 'bookmarks'
  | 'clipboardRead'
  | 'clipboardWrite'
  | 'downloads'
  | 'nativeMessaging'
  | 'notifications'
  | 'privacy'
  | 'management'
  | 'proxy'
  | 'contentSettings'
  | 'geolocation'
  | 'topSites'
  | 'blockContent'
  | 'debugger'
  | 'screenCapture'
  | 'email';

/** The access lists an install prompt and an update check work from. */
export interface BrowserExtensionAccessLists {
  readonly permissions: string[];
  readonly hostPermissions: string[];
}

export function isHostPattern(permission: string): boolean {
  return permission === '<all_urls>' || permission.includes('://');
}

export function browserExtensionPermissionWarning(permission: string): BrowserExtensionPermissionWarning | null {
  switch (permission) {
    case 'tabs':
    case 'webNavigation':
    case 'declarativeNetRequestFeedback':
      return 'history';
    case 'history':
      return 'historyWrite';
    case 'bookmarks':
    case 'clipboardRead':
    case 'clipboardWrite':
    case 'downloads':
    case 'nativeMessaging':
    case 'notifications':
    case 'privacy':
    case 'management':
    case 'proxy':
    case 'contentSettings':
    case 'geolocation':
    case 'topSites':
    case 'debugger':
      return permission;
    case 'declarativeNetRequest':
      return 'blockContent';
    case 'desktopCapture':
    case 'tabCapture':
      return 'screenCapture';
    case 'identity.email':
      return 'email';
    default:
      return null;
  }
}

/** `*://*.example.com/*` → `example.com`; null when the pattern covers every site. */
export function browserExtensionHostLabel(pattern: string): string | null {
  if (pattern === '<all_urls>') {
    return null;
  }
  const host = /^[^:]+:\/\/([^/]*)/.exec(pattern)?.[1] ?? '';
  if (host === '*' || host === '') {
    return null;
  }
  return host.replace(/^\*\./, '');
}

export type BrowserExtensionHostWarning = { kind: 'allSites' } | { kind: 'sites'; hosts: string[] } | null;

export function browserExtensionHostWarning(hostPermissions: readonly string[]): BrowserExtensionHostWarning {
  if (hostPermissions.length === 0) {
    return null;
  }
  const labels = hostPermissions.map(browserExtensionHostLabel);
  if (labels.includes(null)) {
    return { kind: 'allSites' };
  }
  return { kind: 'sites', hosts: [...new Set(labels.filter((label): label is string => label !== null))] };
}

function permissionWarningCovered(
  warning: BrowserExtensionPermissionWarning,
  granted: ReadonlySet<BrowserExtensionPermissionWarning>,
): boolean {
  // Why: Chrome folds "read history" into "read and change history".
  return granted.has(warning) || (warning === 'history' && granted.has('historyWrite'));
}

/**
 * The part of `candidate` whose warnings `granted` does not already show. Empty lists mean an
 * update can apply without asking, as Chrome does when its warning set does not grow.
 */
export function newBrowserExtensionWarnings(
  candidate: BrowserExtensionAccessLists,
  granted: BrowserExtensionAccessLists,
): BrowserExtensionAccessLists {
  const grantedWarnings = new Set(
    granted.permissions.map(browserExtensionPermissionWarning).filter((warning) => warning !== null),
  );
  const permissions = candidate.permissions.filter((permission) => {
    const warning = browserExtensionPermissionWarning(permission);
    return warning !== null && !permissionWarningCovered(warning, grantedWarnings);
  });
  const grantedHosts = browserExtensionHostWarning(granted.hostPermissions);
  const hostPermissions =
    grantedHosts?.kind === 'allSites'
      ? []
      : candidate.hostPermissions.filter((pattern) => {
          const label = browserExtensionHostLabel(pattern);
          return label === null || !grantedHosts?.hosts.includes(label);
        });
  return { permissions, hostPermissions };
}

export function hasBrowserExtensionWarnings(access: BrowserExtensionAccessLists): boolean {
  return access.permissions.length > 0 || access.hostPermissions.length > 0;
}

// ── Manifest summary (browser-extension-permission-summary.ts) ────────────

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

/**
 * What an extension can do, read from its manifest for the install prompt and the update check.
 * hostPermissions: host_permissions, host entries of `permissions`, and content script matches.
 */
export function summarizeManifestPermissions(manifest: unknown): BrowserExtensionAccessLists {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { permissions: [], hostPermissions: [] };
  }
  const fields = new Map(Object.entries(manifest));
  const declared = strings(fields.get('permissions'));
  const contentScripts = fields.get('content_scripts');
  const contentScriptMatches = Array.isArray(contentScripts)
    ? contentScripts.flatMap((script: unknown) =>
        script !== null && typeof script === 'object' ? strings(new Map(Object.entries(script)).get('matches')) : [],
      )
    : [];
  return {
    permissions: sortedUnique(declared.filter((permission) => !isHostPattern(permission))),
    hostPermissions: sortedUnique([...declared.filter(isHostPattern), ...strings(fields.get('host_permissions')), ...contentScriptMatches]),
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Chrome refuses a store download whose manifest differs from the one the user approved. */
export function samePermissionSummary(a: BrowserExtensionAccessLists, b: BrowserExtensionAccessLists): boolean {
  return sameList(a.permissions, b.permissions) && sameList(a.hostPermissions, b.hostPermissions);
}

// ── Unsupported features (browser-extension-unsupported-features.ts) ──────

function featureFor(permission: string): BrowserExtensionUnsupportedFeature | null {
  switch (permission) {
    case 'identity':
    case 'identity.email':
      return 'identity';
    default:
      return null;
  }
}

/** Features an extension asks for that Overdeck's browser cannot give it (D-21). */
export function unsupportedBrowserExtensionFeatures(permissions: readonly string[]): BrowserExtensionUnsupportedFeature[] {
  const features = permissions.map(featureFor).filter((feature) => feature !== null);
  return [...new Set(features)];
}

// ── Wording (browser-extension-permission-messages.ts) ─────────────────────

const MAX_NAMED_HOSTS = 3;

function permissionMessage(warning: BrowserExtensionPermissionWarning): string {
  switch (warning) {
    case 'history':
      return 'Read your browsing history';
    case 'historyWrite':
      return 'Read and change your browsing history';
    case 'bookmarks':
      return 'Read and change your bookmarks';
    case 'clipboardRead':
      return 'Read data you copy and paste';
    case 'clipboardWrite':
      return 'Modify data you copy and paste';
    case 'downloads':
      return 'Manage your downloads';
    case 'nativeMessaging':
      return 'Communicate with cooperating native applications';
    case 'notifications':
      return 'Display notifications';
    case 'privacy':
      return 'Change your privacy-related settings';
    case 'management':
      return 'Manage your other extensions';
    case 'proxy':
      return 'Change your proxy settings';
    case 'contentSettings':
      return 'Change which sites can use cookies, JavaScript, your camera, microphone and location';
    case 'geolocation':
      return 'Detect your physical location';
    case 'topSites':
      return 'Read a list of your most frequently visited websites';
    case 'blockContent':
      return 'Block content on any page';
    case 'debugger':
      return 'Access the page debugger backend';
    case 'screenCapture':
      return 'Capture content of your screen';
    case 'email':
      return 'Know your email address';
  }
}

function hostMessage(hostPermissions: readonly string[]): string | null {
  const warning = browserExtensionHostWarning(hostPermissions);
  if (!warning) {
    return null;
  }
  if (warning.kind === 'allSites') {
    return 'Read and change all your data on all websites';
  }
  const { hosts } = warning;
  if (hosts.length <= MAX_NAMED_HOSTS) {
    return `Read and change your data on ${hosts.join(', ')}`;
  }
  const count = hosts.length - MAX_NAMED_HOSTS;
  return `Read and change your data on ${hosts.slice(0, MAX_NAMED_HOSTS).join(', ')} and ${count} other ${count === 1 ? 'site' : 'sites'}`;
}

/** Why skip unsupported ones: the warnings must not promise what Overdeck does not do; they get their own line. */
export function describeBrowserExtensionAccess(permissions: readonly string[], hostPermissions: readonly string[]): string[] {
  const messages = [
    hostMessage(hostPermissions),
    ...permissions
      .filter((permission) => unsupportedBrowserExtensionFeatures([permission]).length === 0)
      .map(browserExtensionPermissionWarning)
      .map((warning) => (warning ? permissionMessage(warning) : null)),
  ];
  return [...new Set(messages.filter((message): message is string => message !== null))];
}

/** The sites an extension can read and change: `All sites`, or the host labels. */
export function describeBrowserExtensionHostAccess(hostPermissions: readonly string[]): string[] {
  const warning = browserExtensionHostWarning(hostPermissions);
  if (warning === null) return [];
  return warning.kind === 'allSites' ? ['All sites'] : warning.hosts;
}

/** An install prompt's warnings, site access and unsupported features for one manifest. */
export function summarizeExtensionAccess(manifest: unknown): {
  warnings: string[];
  hostAccess: string[];
  unsupported: BrowserExtensionUnsupportedFeature[];
} {
  const access = summarizeManifestPermissions(manifest);
  return {
    warnings: describeBrowserExtensionAccess(access.permissions, access.hostPermissions),
    hostAccess: describeBrowserExtensionHostAccess(access.hostPermissions),
    unsupported: unsupportedBrowserExtensionFeatures(access.permissions),
  };
}
