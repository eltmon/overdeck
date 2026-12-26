/**
 * messageSocket — the server process that takes this page's messages over `/ws/rpc` (PAN-7164).
 *
 * Its own module, so that a page whose transport is replaced (the browser tests
 * do that) has no such process and sends over HTTP.
 */
let boot: string | null = null;

/**
 * The id of the server process this page last heard from, when that server said at sign-in that this
 * session may send messages over `/ws/rpc`; else null, and messages use HTTP.
 */
export function messageSocketBoot(): string | null {
  return boot;
}

/** What the server said at sign-in. */
export function setMessageSocketBoot(id: string | null): void {
  boot = id;
}

/** The process that answered a message on the socket: after a restart, no longer the one of the sign-in. */
export function noteMessageSocketBoot(id: string): void {
  if (boot !== null) boot = id;
}
