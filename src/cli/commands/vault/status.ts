/**
 * pan vault status
 *
 * Backend, the last key rotation, this machine's identity, owned record count, last sync and the
 * machine list, read from the local clone and index. With the vault off,
 * prints VAULT_OFF_MESSAGE and exits 0 (AC-1). For the vault on overdeck.ai it also asks the service
 * for the storage, the machine places and the end of a plan.
 */
import { readAccount } from '../../../lib/account/store.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { readMachineRecord, type MachineRecord } from '../../../lib/vault/format.js';
import { listOwned, readListCache } from '../../../lib/vault/local-index.js';
import { HostedVaultClient } from '../../../lib/vault/store/hosted-client.js';
import type { HostedVaultInfo } from '../../../lib/vault/store/hosted-wire.js';
import { isHostedBackend } from '../../../lib/vault/store/hosted.js';
import { VaultOfflineError, VaultRefusedError } from '../../../lib/vault/store/types.js';
import { readTolerant } from '../../../lib/vault/sync.js';
import { defaultIo, formatBytes, openVault, type CliIo } from './shared.js';

export interface StatusOptions {
  json?: boolean;
}

/** The answer of the service, or why there is none. */
async function readHosted(): Promise<{ info: HostedVaultInfo } | { info: null; reason: string }> {
  try {
    return { info: await new HostedVaultClient(await readAccount()).info() };
  } catch (error) {
    if (error instanceof VaultOfflineError) return { info: null, reason: 'offline' };
    if (error instanceof VaultRefusedError) return { info: null, reason: error.message };
    throw error;
  }
}

function hostedLines(hosted: Awaited<ReturnType<typeof readHosted>>): string[] {
  if (hosted.info === null) return [`Storage:        unknown (${hosted.reason})`];
  const { usedBytes, capBytes, machines, lapse } = hosted.info;
  const date = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const cap = formatBytes(capBytes);
  return [
    `Storage:        ${formatBytes(usedBytes)} of ${cap}`,
    `Saving machines: ${machines.used}${machines.max === null ? '' : ` of ${machines.max}`}`,
    ...(lapse ? [`Your plan ended on ${date(lapse.lapsedAt)}. If the vault is still over ${cap} on ${date(lapse.deletesAt)}, it is deleted.`] : []),
  ];
}

export async function statusCommand(options: StatusOptions = {}, io: CliIo = defaultIo): Promise<void> {
  const vault = await openVault(io);
  if (!vault) return;
  const me = await ensureEnvironmentIdentity();
  const owned = await listOwned();
  const cache = await readListCache();
  const machines: MachineRecord[] = [];
  for (const { name } of await vault.store.listRefs('m/')) {
    const ref = await vault.store.readRef(name);
    if (!ref) continue;
    // A ref under a retired or unknown key is skipped, not fatal (PAN-4333).
    const read = await readTolerant(name, ref.value, vault.keys, readMachineRecord);
    if (read !== 'retired' && read !== 'unreadable' && read.value) machines.push(read.value);
  }
  machines.sort((a, b) => a.label.localeCompare(b.label));
  const mine = machines.find((machine) => machine.environmentId === me.environmentId);
  const hosted = vault.config.backend && isHostedBackend(vault.config.backend) ? await readHosted() : null;
  const summary = {
    backend: vault.config.backend,
    keyRotatedAt: vault.rotatedAt,
    machine: { label: me.label, environmentId: me.environmentId },
    ownedRecords: Object.keys(owned).length,
    listedRecords: cache.filter((row) => !row.tombstone).length,
    lastSyncAt: mine?.updatedAt ?? null,
    evict: vault.config.evict,
    machines: machines.map((machine) => ({ label: machine.label, environmentId: machine.environmentId, lastSyncAt: machine.updatedAt })),
    ...(hosted ? { hosted: hosted.info } : {}),
  };
  if (options.json) {
    io.out(JSON.stringify(summary, null, 2));
    return;
  }
  io.out(`Backend:        ${summary.backend}`);
  io.out(`Key rotated:    ${summary.keyRotatedAt ?? 'never'}`);
  io.out(`This machine:   ${summary.machine.label} (${summary.machine.environmentId})`);
  io.out(`Owned records:  ${summary.ownedRecords}`);
  io.out(`Listed records: ${summary.listedRecords}`);
  io.out(`Last sync:      ${summary.lastSyncAt ?? 'never'}`);
  for (const line of hosted ? hostedLines(hosted) : []) io.out(line);
  io.out(`Eviction:       ${summary.evict ? 'on (pending-deletion batch, confirmation required)' : 'off'}`);
  io.out('Machines:');
  if (machines.length === 0) io.out('  (none synced yet)');
  for (const machine of summary.machines) {
    const here = machine.environmentId === me.environmentId ? ' (this machine)' : '';
    io.out(`  ${machine.label}${here}  ${machine.environmentId}  last sync ${machine.lastSyncAt}`);
  }
}
