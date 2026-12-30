/**
 * Worker entry: the ONLY module that imports `cloudflare:workers` (D-24, NFR-6).
 * It delegates to handle() for HTTP, runMaintenance() for the cron and (from account-device-credentials on)
 * verifyDeviceToken() for the AccountRpc service binding consumed by the hosted vault (PAN-4297).
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { redeemConnectCode } from './connect-install.ts';
import type { DeviceStatusResult, RedeemConnectCodeInput, RedeemConnectCodeResult, RedeemResult, RedeemWebCodeInput, SignOutResult, VaultEntitlementResult, VerifyResult } from './contract.ts';
import { deviceStatus, signOutDeviceToken, vaultEntitlement, verifyDeviceToken } from './devices.ts';
import type { Env } from './env.ts';
import { productionDeps, rpcContext } from './env.ts';
import { redeemWebCode } from './pkce.ts';
import { handle } from './routes.ts';
import { runMaintenance } from './maintenance.ts';

/**
 * Service binding consumed by the hosted vault (PAN-4297): `env.ACCOUNT.verifyDevice(token)` (FR-6), and by the
 * share Worker's browser sign-in (PAN-4481): `redeemWebCode(input)` and `signOutDevice(token)`.
 */
export class AccountRpc extends WorkerEntrypoint<Env> {
  async verifyDevice(token: string): Promise<VerifyResult> {
    return verifyDeviceToken(rpcContext(this.env, this.ctx, productionDeps), token);
  }

  async redeemWebCode(input: RedeemWebCodeInput): Promise<RedeemResult> {
    return redeemWebCode(rpcContext(this.env, this.ctx, productionDeps), input);
  }

  async signOutDevice(token: string): Promise<SignOutResult> {
    return signOutDeviceToken(rpcContext(this.env, this.ctx, productionDeps), token);
  }

  /** PAN-5701: the connect and share Workers re-check open sockets' devices with this. */
  async deviceStatus(deviceId: string): Promise<DeviceStatusResult> {
    return deviceStatus(rpcContext(this.env, this.ctx, productionDeps), deviceId);
  }

  /** PAN-4297: the vault Worker asks this before it deletes a lapsed vault. */
  async vaultEntitlement(userId: string): Promise<VaultEntitlementResult> {
    return vaultEntitlement(rpcContext(this.env, this.ctx, productionDeps), userId);
  }

  /** PAN-6957: the connect Worker's owner check for integration sign-in links. */
  async redeemConnectCode(input: RedeemConnectCodeInput): Promise<RedeemConnectCodeResult> {
    return redeemConnectCode(rpcContext(this.env, this.ctx, productionDeps), input);
  }
}

export default {
  fetch(req, env, ctx) {
    return handle(req, env, ctx, productionDeps);
  },
  scheduled(_event, env, ctx) {
    ctx.waitUntil(runMaintenance(env, productionDeps));
  },
} satisfies ExportedHandler<Env>;
