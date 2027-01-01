/**
 * `alarm()` of the IntegrationInstall Durable Object (PAN-7696). Web APIs only. A shared file ends (PAN-8329). Every
 * other kind of object deletes its expired ids, and then the connection that nobody signed in to again within 30 days
 * (PAN-7697). A connection in status `active` is never touched.
 */
import type { Deps } from '../env.ts';
import { endSharedFile } from './google-chat-shared-file.ts';
import type { InstallHostBase } from './install-base.ts';
import { expireRows, RECONNECT_RETRY_MS, waitingInstall } from './install-expiry.ts';

/** `hostOf` must answer the host that also serves the object's requests, because its queue lives in that instance. */
export async function installAlarm(
  ctx: DurableObjectState, deps: Pick<Deps, 'now'>, hostOf: (provider: string) => InstallHostBase,
): Promise<void> {
  // A shared file is deleted whole, its other tables too, so nothing may run after it.
  if (await endSharedFile(ctx)) return;
  const now = deps.now();
  // This also sets the next try, before the first one: an object that stops in the middle goes on an hour later.
  await expireRows(ctx, now, now + RECONNECT_RETRY_MS);
  const waiting = waitingInstall(ctx);
  if (waiting !== null && waiting.deletesAt <= now) await hostOf(waiting.provider).endUnrenewed();
}
