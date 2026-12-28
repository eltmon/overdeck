/**
 * Which revoked devices the connect Worker's directory has deleted the records of (PAN-7699).
 *
 * `/revoke-device` deletes a revoked device's client rows there and says how many. A device whose push
 * was not confirmed keeps `directory_forgotten_at` NULL, and the hourly cron pushes it until it is.
 */
import { pushDeviceRevocation } from './directory-view.ts';
import type { RequestContext } from './env.ts';

type ForgetContext = Pick<RequestContext, 'env' | 'deps'>;

/** Devices pushed per cron run, under the free Workers plan's 50 subrequests per invocation. */
const FORGET_BATCH = 25;

/** Pushes one revocation (`deviceId` null: every device of the user) and records it once confirmed. */
export async function forgetInDirectory(rc: ForgetContext, userId: string, deviceId: string | null): Promise<void> {
  if (!(await pushDeviceRevocation(rc.env, userId, deviceId))) return;
  const update = deviceId === null
    ? rc.env.DB.prepare('UPDATE devices SET directory_forgotten_at = ? WHERE user_id = ? AND revoked_at IS NOT NULL AND directory_forgotten_at IS NULL')
      .bind(rc.deps.now(), userId)
    : rc.env.DB.prepare('UPDATE devices SET directory_forgotten_at = ? WHERE device_id = ? AND user_id = ?').bind(rc.deps.now(), deviceId, userId);
  await update.run();
}

/**
 * Pushes the oldest revoked devices the directory has not confirmed, once each, and returns how many it
 * confirmed. Devices revoked by an account deletion are left out: the deletion job empties the whole
 * directory.
 */
export async function forgetRevokedDevices(rc: ForgetContext): Promise<number> {
  if (!rc.env.DIRECTORY) return 0;
  const { results } = await rc.env.DB.prepare(
    `SELECT device_id, user_id FROM devices
     WHERE revoked_at IS NOT NULL AND directory_forgotten_at IS NULL AND COALESCE(revoked_by, '') != 'account-deletion'
     ORDER BY revoked_at ASC, device_id ASC LIMIT ?`,
  )
    .bind(FORGET_BATCH)
    .all<{ device_id: string; user_id: string }>();
  const confirmed: string[] = [];
  for (const device of results) {
    if (await pushDeviceRevocation(rc.env, device.user_id, device.device_id, 1)) confirmed.push(device.device_id);
  }
  if (confirmed.length === 0) return 0;
  const marks = confirmed.map(() => '?').join(', ');
  await rc.env.DB.prepare(`UPDATE devices SET directory_forgotten_at = ? WHERE device_id IN (${marks})`)
    .bind(rc.deps.now(), ...confirmed)
    .run();
  return confirmed.length;
}
