/**
 * Optional permissions a person granted (PAN-6048 D-10): stored per profile, then the extension is
 * reloaded in that profile's open partition from a prepared folder whose manifest lists the grant
 * as a required permission (prepare.ts). Shared by the `BrowserExtensions` service and the
 * permission prompt (tab-extensions.ts).
 *
 * As in Chrome, an extension may request only access its manifest declares: a permission named in
 * `permissions` or `optional_permissions`, and origins covered by a pattern in `host_permissions`,
 * `optional_host_permissions` or a host pattern in `optional_permissions`. A request naming
 * anything else is refused whole, before any prompt and again here before anything is stored.
 */
import type { BrowserExtensionGrants } from '@overdeck/contracts';

import { BrowserExtensionError } from './errors.js';
import type { ExtensionInstallStore } from './install-store.js';
import { extensionMatchPatternCovers } from './match-pattern.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';
import { isHostPattern } from './permission-warnings.js';

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

/** The entries of a grant request the manifest does not declare; empty when all of it is declared. */
export function undeclaredAccess(manifest: Readonly<Record<string, unknown>>, request: BrowserExtensionGrants): string[] {
  const named = [...strings(manifest.permissions), ...strings(manifest.optional_permissions)];
  const permissions = new Set(named.filter((entry) => !isHostPattern(entry)));
  const hosts = [...named.filter(isHostPattern), ...strings(manifest.host_permissions), ...strings(manifest.optional_host_permissions)];
  return [
    ...request.permissions.filter((permission) => !permissions.has(permission)),
    ...request.hostPermissions.filter((origin) => !isHostPattern(origin) || !hosts.some((pattern) => extensionMatchPatternCovers(pattern, origin))),
  ];
}

export async function grantOptionalPermissions(
  store: Pick<ExtensionInstallStore, 'getInstall' | 'getProfileState' | 'setProfileState'>,
  runtime: Pick<PartitionExtensionRuntime, 'status' | 'reload'> | null,
  profileId: string,
  extensionId: string,
  request: BrowserExtensionGrants,
): Promise<BrowserExtensionGrants> {
  const install = await store.getInstall(extensionId);
  if (install === null) throw new BrowserExtensionError('not_found');
  const outside = undeclaredAccess(install.manifest, request);
  if (outside.length > 0) throw new BrowserExtensionError('invalid_input', `The extension did not declare ${outside.join(', ')}.`);
  const current = (await store.getProfileState(profileId, extensionId))?.granted ?? { permissions: [], hostPermissions: [] };
  const granted = {
    permissions: [...new Set([...current.permissions, ...request.permissions])],
    hostPermissions: [...new Set([...current.hostPermissions, ...request.hostPermissions])],
  };
  await store.setProfileState(profileId, extensionId, { granted });
  if (runtime?.status().state === 'loaded') await runtime.reload(extensionId);
  return granted;
}
