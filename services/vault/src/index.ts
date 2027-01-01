/**
 * Entry of the vault Worker (PAN-4297): the only module that imports `cloudflare:workers`. HTTP goes to
 * handle() in routes.ts, which calls the RPC methods of the account's `Vault` object; each of them is the
 * method of the same name in vault-host.ts.
 */
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { AccountDataHolder } from '../../account/src/contract.ts';
import type { Env } from './env.ts';
import { productionDeps } from './env.ts';
import type { RefBatchPart } from './refs.ts';
import { handle } from './routes.ts';
import type { VaultCaller } from './vault-host.ts';
import { VaultHost } from './vault-host.ts';

/** One instance per account: `env.VAULTS.idFromName(userId)`. */
export class Vault extends DurableObject<Env> {
  private readonly host: VaultHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.host = new VaultHost(ctx.storage, productionDeps, env);
  }

  info(caller: VaultCaller): ReturnType<VaultHost['info']> {
    return this.host.info(caller);
  }

  pullRefs(caller: VaultCaller, since: number, vault: string | null): ReturnType<VaultHost['pullRefs']> {
    return this.host.pullRefs(caller, since, vault);
  }

  batchRefs(caller: VaultCaller, part: RefBatchPart): ReturnType<VaultHost['batchRefs']> {
    return this.host.batchRefs(caller, part);
  }

  readKeywrap(caller: VaultCaller): ReturnType<VaultHost['readKeywrap']> {
    return this.host.readKeywrap(caller);
  }

  writeKeywrap(caller: VaultCaller, value: Uint8Array | null): ReturnType<VaultHost['writeKeywrap']> {
    return this.host.writeKeywrap(caller, value);
  }

  findObject(caller: VaultCaller, objectId: string): ReturnType<VaultHost['findObject']> {
    return this.host.findObject(caller, objectId);
  }

  reserveObject(caller: VaultCaller, objectId: string, size: number): ReturnType<VaultHost['reserveObject']> {
    return this.host.reserveObject(caller, objectId, size);
  }

  commitObject(uploadId: string, size: number): ReturnType<VaultHost['commitObject']> {
    return this.host.commitObject(uploadId, size);
  }

  abandonObject(uploadId: string): ReturnType<VaultHost['abandonObject']> {
    return this.host.abandonObject(uploadId);
  }

  deleteAccountData(userId: string): Promise<{ deleted: true }> {
    return this.host.deleteAccountData(userId);
  }

  override alarm(): Promise<void> {
    return this.host.alarm();
  }
}

/** What the account service's `VAULT` binding calls when an account is deleted (services/account/src/deletion.ts). */
export class VaultRpc extends WorkerEntrypoint<Env> implements AccountDataHolder {
  async deleteAccountData(userId: string): Promise<{ deleted: true }> {
    return this.env.VAULTS.get(this.env.VAULTS.idFromName(userId)).deleteAccountData(userId);
  }
}

export default {
  fetch(req, env) {
    return handle(req, env);
  },
} satisfies ExportedHandler<Env>;
