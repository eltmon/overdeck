/**
 * Optional permissions a person granted (PAN-6048 D-10): stored per profile, then the extension is
 * reloaded in that profile's open partition from a prepared folder whose manifest lists the grant
 * as a required permission (prepare.ts). Shared by the `BrowserExtensions` service and the
 * permission prompt (tab-extensions.ts).
 */
import type { BrowserExtensionGrants } from '@overdeck/contracts';

import type { ExtensionInstallStore } from './install-store.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';

export async function grantOptionalPermissions(
  store: Pick<ExtensionInstallStore, 'getProfileState' | 'setProfileState'>,
  runtime: Pick<PartitionExtensionRuntime, 'status' | 'reload'> | null,
  profileId: string,
  extensionId: string,
  request: BrowserExtensionGrants,
): Promise<BrowserExtensionGrants> {
  const current = (await store.getProfileState(profileId, extensionId))?.granted ?? { permissions: [], hostPermissions: [] };
  const granted = {
    permissions: [...new Set([...current.permissions, ...request.permissions])],
    hostPermissions: [...new Set([...current.hostPermissions, ...request.hostPermissions])],
  };
  await store.setProfileState(profileId, extensionId, { granted });
  if (runtime?.status().state === 'loaded') await runtime.reload(extensionId);
  return granted;
}
