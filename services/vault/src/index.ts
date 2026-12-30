/**
 * Entry of the vault Worker (PAN-4297): the only module that imports `cloudflare:workers`. HTTP goes to
 * handle() in routes.ts, which calls the RPC methods of the account's `Vault` object; each of them is the
 * method of the same name in vault-host.ts.
 */
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';
import { productionDeps } from './env.ts';
import type { RefBatchPart, RefBatchResult, RefsPage } from './refs.ts';
import { handle } from './routes.ts';
import type { VaultCaller, VaultState } from './vault-host.ts';
import { VaultHost } from './vault-host.ts';

/** One instance per account: `env.VAULTS.idFromName(userId)`. */
export class Vault extends DurableObject<Env> {
  private readonly host: VaultHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.host = new VaultHost(ctx.storage, productionDeps);
  }

  info(caller: VaultCaller): Promise<VaultState> {
    return this.host.info(caller);
  }

  pullRefs(caller: VaultCaller, since: number, vault: string | null): Promise<RefsPage> {
    return this.host.pullRefs(caller, since, vault);
  }

  batchRefs(caller: VaultCaller, part: RefBatchPart): Promise<RefBatchResult> {
    return this.host.batchRefs(caller, part);
  }

  readKeywrap(caller: VaultCaller): Promise<Uint8Array | null> {
    return this.host.readKeywrap(caller);
  }

  writeKeywrap(caller: VaultCaller, value: Uint8Array | null): Promise<void> {
    return this.host.writeKeywrap(caller, value);
  }

  override alarm(): Promise<void> {
    return this.host.alarm();
  }
}

export default {
  fetch(req, env) {
    return handle(req, env);
  },
} satisfies ExportedHandler<Env>;
