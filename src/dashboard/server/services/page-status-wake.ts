/**
 * The way a route announces its own write to `page-status.ts` (PAN-7177).
 * `page-status.ts` reads bodies from route files, so those files import this
 * module, which imports nothing, instead of that one: else it is a cycle.
 */

/** The statuses that a route here writes. */
type WrittenStatus = 'ttsControl' | 'notificationPause' | 'deaconPause' | 'workspaceRegistry';

let wake: ((name: WrittenStatus) => void) | null = null;

export function setPageStatusWake(next: (name: WrittenStatus) => void): void {
  wake = next;
}

/** `name` may have changed: check it soon. Does nothing while no page watches. */
export function wakePageStatus(name: WrittenStatus): void {
  wake?.(name);
}
