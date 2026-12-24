/**
 * readGate — reads leave room for sends (PAN-7164).
 *
 * Over HTTP/1.1 a browser opens at most six connections per host, for all tabs
 * together. When polled reads hang they take all six, and a message or an
 * upload then waits in the browser until it is aborted. So every `GET` or
 * `HEAD` to `/api/` goes through this gate, and nothing else does:
 *
 * - at most four reads are open at a time. The browser's lock manager shares
 *   that limit between tabs. It is per tab without one (an insecure origin), and
 *   for a read that waited five seconds for the other tabs;
 * - the same read is never open twice. A caller that asks while it is open
 *   waits for one new read, which it shares with everyone else who waits. It is
 *   not given the open one, which may have started before the caller's change;
 * - a read that gives no answer in 60 seconds is aborted, so it frees its place.
 *
 * A place is held until the response headers arrive, so a long body can keep a
 * connection without one. `POST` and the other writes, `XMLHttpRequest` uploads,
 * WebSockets and the two server probes never wait here.
 *
 * It is installed only on a plain HTTP page: HTTPS uses HTTP/2, which has no
 * such limit.
 */

export const MAX_OPEN_READS = 4;
export const READ_LIMIT_MS = 60_000;
/** How long a read waits for the other tabs. A hidden or paused tab may hold its places with its timers stopped. */
export const SHARED_WAIT_MS = 5_000;

/** The probes that decide whether the server is reachable. Held up behind hung reads, they would call it down. */
const UNGATED_PATHS: ReadonlySet<string> = new Set(['/api/health', '/api/version']);

type LockManagerLike = Pick<LockManager, 'request'>;

export interface ReadGateTarget {
  fetch: typeof fetch;
  location: { readonly origin: string; readonly protocol: string };
}

interface Caller {
  readonly resolve: (response: Response) => void;
  readonly reject: (reason: unknown) => void;
}

interface Read {
  readonly key: string;
  readonly args: Parameters<typeof fetch>;
  readonly callers: Set<Caller>;
  readonly controller: AbortController;
}

/**
 * Holds one of the four names that all tabs share. Resolves with its release, or after `SHARED_WAIT_MS`
 * with nothing to release. Rejects only when `signal` aborts.
 */
function takeSharedPlace(locks: LockManagerLike | undefined, signal: AbortSignal): Promise<() => void> {
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    const rest = new AbortController();
    let settled = false;
    const settle = (done: () => void): void => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      done();
      rest.abort(); // withdraws the requests for the other names
    };
    function cancel(): void {
      if (!settled) settle(() => reject(signal.reason));
    }
    const timer = setTimeout(() => { if (!settled) settle(() => resolve(() => {})); }, SHARED_WAIT_MS);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    for (let place = 0; place < MAX_OPEN_READS; place += 1) {
      locks.request(`overdeck-read-${place}`, { signal: rest.signal }, () => {
        if (settled) return undefined; // another name was free first: give this one back
        return new Promise<void>((release) => settle(() => resolve(release)));
      }).catch(() => {
        // Withdrawn above, or the browser refuses locks here: then the limit is per tab.
        if (!settled) settle(() => resolve(() => {}));
      });
    }
  });
}

/** The key of a gated read, or null when the request does not wait here. */
function readKey(target: ReadGateTarget, [input, init]: Parameters<typeof fetch>): string | null {
  const request = typeof input === 'object' && 'method' in input ? input : null;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  let url: URL;
  try {
    url = new URL(request ? request.url : String(input), target.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== target.location.origin || !url.pathname.startsWith('/api/') || UNGATED_PATHS.has(url.pathname)) return null;
  const headers = [...new Headers(init?.headers ?? request?.headers)];
  return JSON.stringify([method, url.href, headers, init?.credentials ?? null, init?.cache ?? null]);
}

/** Wraps `target.fetch`. Returns the uninstaller, or null when the page needs no gate. */
export function installReadGate(
  target: ReadGateTarget = window,
  locks: LockManagerLike | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks,
): (() => void) | null {
  if (target.location.protocol !== 'http:') return null;
  const innerFetch = target.fetch;
  const send: typeof fetch = (...args) => innerFetch.apply(target, args);
  const waiting: Read[] = [];
  const open = new Map<string, Read>();

  async function run(read: Read): Promise<void> {
    const { controller, args: [input, init] } = read;
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      release = await takeSharedPlace(locks, controller.signal);
      timer = setTimeout(() => controller.abort(new DOMException(`No answer in ${READ_LIMIT_MS / 1000} s`, 'TimeoutError')), READ_LIMIT_MS);
      const response = await send(input, { ...init, signal: controller.signal });
      // Every copy is made before anyone reads a body.
      const answers = [...read.callers].map((caller, index) => [caller, index === 0 ? response : response.clone()] as const);
      for (const [caller, answer] of answers) caller.resolve(answer);
    } catch (error) {
      for (const caller of read.callers) caller.reject(error);
    } finally {
      clearTimeout(timer);
      release?.();
      open.delete(read.key);
      startNext();
    }
  }

  function startNext(): void {
    for (let index = 0; index < waiting.length && open.size < MAX_OPEN_READS;) {
      const read = waiting[index]!;
      if (open.has(read.key)) { index += 1; continue; }
      waiting.splice(index, 1);
      open.set(read.key, read);
      void run(read);
    }
  }

  target.fetch = ((...args: Parameters<typeof fetch>) => {
    const key = readKey(target, args);
    if (key === null) return send(...args);
    const [input, init] = args;
    const signal = init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : null);
    if (signal?.aborted) return Promise.reject(signal.reason);

    let read = waiting.find((candidate) => candidate.key === key);
    if (!read) {
      read = { key, args, callers: new Set(), controller: new AbortController() };
      waiting.push(read);
    }
    const joined = read;
    return new Promise<Response>((resolve, reject) => {
      const caller: Caller = { resolve, reject };
      joined.callers.add(caller);
      // One caller's abort ends only its own wait. The request itself ends when no caller is left,
      // also while a body is read.
      signal?.addEventListener('abort', () => {
        joined.callers.delete(caller);
        reject(signal.reason);
        if (joined.callers.size > 0) return;
        const index = waiting.indexOf(joined);
        if (index >= 0) waiting.splice(index, 1);
        joined.controller.abort(signal.reason);
      }, { once: true });
      startNext();
    });
  }) as typeof fetch;

  return () => { target.fetch = innerFetch; };
}
