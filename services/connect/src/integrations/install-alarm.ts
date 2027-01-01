/**
 * `alarm()` of the IntegrationInstall Durable Object (PAN-7696). Web APIs only. A shared file ends (PAN-8329); every
 * other kind of object deletes its expired rows. Nothing here touches a connection's record, token or allowlist.
 */
import type { Deps } from '../env.ts';
import { endSharedFile } from './google-chat-shared-file.ts';
import { expireRows } from './install-expiry.ts';

export async function installAlarm(ctx: DurableObjectState, deps: Pick<Deps, 'now'>): Promise<void> {
  // A shared file is deleted whole, its other tables too, so nothing may run after it.
  if (await endSharedFile(ctx)) return;
  await expireRows(ctx, deps.now());
}
