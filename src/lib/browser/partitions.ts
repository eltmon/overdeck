/**
 * Browser partitions (PAN-6044, PRD §5.5, ORCA-16). A partition is one Chromium user-data
 * directory: the pair (profile, execution host). Each persistent partition is one Chromium
 * process (one Playwright persistent context).
 *
 * Every partition directory sits directly under `profilesDir`: a local partition is
 * `profiles/<enc(profileId)>` (the path P1 already uses), a linked-machine partition is the
 * sibling `profiles/<enc(profileId)>@<first 16 hex of sha256(environmentId)>`. The flat layout
 * keeps the host lock's leftover-Chromium reaper (`host-lock.ts`, which matches
 * `--user-data-dir=<profilesDir>` as a prefix) covering every partition.
 *
 * P8 opens only local partitions; P11 adds `executionHost` to the tab model and its route.
 */
import { createHash } from 'node:crypto';
import * as NodePath from 'node:path';

export type ExecutionHost = { readonly kind: 'local' } | { readonly kind: 'linked'; readonly environmentId: string };

export const LOCAL_EXECUTION_HOST: ExecutionHost = { kind: 'local' };

export const EXECUTION_HOST_UNSUPPORTED_MESSAGE =
  "Browsing through a linked machine is not available yet. Open the tab on that machine's own dashboard.";

/** Cache key for ServerBrowserContexts; equal for equal partitions. */
export function partitionKey(profileId: string, host: ExecutionHost): string {
  return JSON.stringify([profileId, host.kind === 'local' ? null : host.environmentId]);
}

/** The first 16 hex characters of sha256(environmentId): the linked partition suffix. */
export function environmentHash(environmentId: string): string {
  return createHash('sha256').update(environmentId).digest('hex').slice(0, 16);
}

function encodeProfileId(profileId: string): string {
  const encoded = encodeURIComponent(profileId);
  return profileId === '.' || profileId === '..' ? encoded.replaceAll('.', '%2E') : encoded;
}

/** `profiles/<enc(profileId)>` for local; `profiles/<enc(profileId)>@<16 hex>` for a linked host. */
export function partitionDirectory(profilesDir: string, profileId: string, host: ExecutionHost): string {
  const base = encodeProfileId(profileId);
  return NodePath.join(profilesDir, host.kind === 'local' ? base : `${base}@${environmentHash(host.environmentId)}`);
}

/** Every directory name a profile's partitions can use: the local one and any `@<hash>` sibling. */
export function isPartitionOfProfile(entryName: string, profileId: string): boolean {
  const base = encodeProfileId(profileId);
  return entryName === base || new RegExp(`^${escapeRegExp(base)}@[0-9a-f]{16}$`).test(entryName);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LINKED_SUFFIX = /@([0-9a-f]{16})$/;

export interface SweepUnlinkedPartitionsDeps {
  readonly profilesDir: string;
  readonly linkedEnvironmentIds: readonly string[];
  /** Absolute directories a live context uses; never deleted. */
  readonly inUse: ReadonlySet<string>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
  readonly rm: (path: string, options: { recursive: true; force: true }) => Promise<void>;
}

/**
 * Deletes partition directories (`*@<hash>`) whose environment is not in
 * `linkedEnvironmentIds`. Never touches a local partition or a directory a live context uses.
 * Returns the deleted directories.
 */
export async function sweepUnlinkedPartitions(deps: SweepUnlinkedPartitionsDeps): Promise<string[]> {
  let entries: readonly string[];
  try {
    entries = await deps.readdir(deps.profilesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const linked = new Set(deps.linkedEnvironmentIds.map(environmentHash));
  const deleted: string[] = [];
  for (const entry of entries) {
    const hash = LINKED_SUFFIX.exec(entry)?.[1];
    if (hash === undefined || linked.has(hash)) continue;
    const directory = NodePath.join(deps.profilesDir, entry);
    if (deps.inUse.has(directory)) continue;
    await deps.rm(directory, { recursive: true, force: true });
    deleted.push(directory);
  }
  return deleted;
}
