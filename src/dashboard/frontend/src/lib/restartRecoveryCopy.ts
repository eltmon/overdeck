/**
 * Shared copy for the restart-recovery offer (PAN-5803, D-13): the cause
 * badge the dialog and the Needs-you card both show, and the time formats.
 * `reboot` covers host reboots, OOM kills, power loss and crashes, so its
 * badge says "Unclean restart".
 */
import type { BackendRestartCause } from '@overdeck/contracts';

export const CAUSE_BADGE: Record<BackendRestartCause, string> = {
  reboot: 'Unclean restart',
  'backend-restart': 'Herdr restarted',
  shutdown: 'pan shutdown',
};

const pad = (n: number) => String(n).padStart(2, '0');

/** Local `HH:MM` of an ISO time, or an empty string when it is missing or invalid. */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local `YYYY-MM-DD HH:MM` of an ISO time, or an empty string. */
export function formatStamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${formatClock(iso)}`;
}
