/** Bindings and injected dependencies of the vault Worker (PAN-4297). */
import type { DeviceStatusResult, VaultEntitlementResult, VerifyResult } from '../../account/src/contract.ts';
import type { VaultHost } from './vault-host.ts';

/** The account service's `AccountRpc` entrypoint, as far as this Worker uses it. */
export interface AccountBinding {
  verifyDevice(token: string): Promise<VerifyResult>;
  deviceStatus(deviceId: string): Promise<DeviceStatusResult>;
  vaultEntitlement(userId: string): Promise<VaultEntitlementResult>;
}

/** What the Worker calls on a vault's Durable Object: the RPC methods of `Vault` in index.ts. */
export type VaultStub = Pick<VaultHost, 'info' | 'pullRefs' | 'batchRefs' | 'readKeywrap' | 'writeKeywrap' | 'findObject' | 'reserveObject' | 'commitObject' | 'abandonObject' | 'deleteAccountData'>;

export interface Env {
  /** One object per account: `idFromName(userId)`. */
  VAULTS: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): VaultStub };
  BUCKET: R2Bucket;
  ACCOUNT: AccountBinding;
  /** Per device token and per address. Absent in unit tests; wrangler.jsonc always binds both. */
  REQUEST_LIMIT?: RateLimit;
  IP_LIMIT?: RateLimit;
}

export interface VaultDeps {
  now(): number;
  randomUUID(): string;
}

export const productionDeps: VaultDeps = {
  now: () => Date.now(),
  randomUUID: () => crypto.randomUUID(),
};
