/**
 * The way a route announces its own write to `page-status.ts` (PAN-7177), and
 * records the large answer it gave before the first look at it (PAN-7515).
 * `page-status.ts` reads bodies from route files, so those files import this
 * module, which imports nothing, instead of that one: else it is a cycle.
 */

/**
 * The statuses that a route here writes, `codexAuth`, which the sign-in watch sees change (PAN-7429), and
 * `trackerStatus`, which names another repair when overdeck.ai starts or stops offering the Jira sign-in (PAN-8217).
 */
type WrittenStatus = 'ttsControl' | 'notificationPause' | 'deaconPause' | 'workspaceRegistry' | 'codexAuth' | 'trackerStatus' | 'homeView' | 'waitingStart';

let wake: ((name: WrittenStatus) => void) | null = null;

export function setPageStatusWake(next: (name: WrittenStatus) => void): void {
  wake = next;
}

/** `name` may have changed: check it soon. Does nothing while no page watches. */
export function wakePageStatus(name: WrittenStatus): void {
  wake?.(name);
}

/** The large answers that the first page reads from their own routes. */
type ServedAnswer =
  | 'conversations' | 'deckProjects' | 'workspaceRegistry' | 'sessionTrees' | 'flywheelStatus'
  | 'githubApp' | 'machines' | 'conversationSearch' | 'systemHealth' | 'projectFreshness';

type TakeServed = (name: ServedAnswer, data: () => unknown, readAt: number) => void;

let takeServed: TakeServed | null = null;

export function setServedPageAnswer(next: TakeServed): void {
  takeServed = next;
}

/**
 * This route has just answered with `data`, as the source of `name` reads it, and began to read it at `readAt`.
 * Never for a filtered or shortened answer: it would hide a change from every other page. It never throws.
 */
export function servedPageAnswer(name: ServedAnswer, data: () => unknown, readAt: number): void {
  takeServed?.(name, data, readAt);
}
