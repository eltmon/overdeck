/**
 * readGate — reads leave room for sends (PAN-7164).
 *
 * Over HTTP/1.1 a browser opens at most six connections per host, for all tabs
 * together. When polled reads hang they take all six, and a message or an
 * upload then waits in the browser until it is aborted. So every `GET` or
 * `HEAD` to `/api/` goes through this gate, and nothing else does:
 *
 * - a tab opens at most four reads at a time, and a read it has made before (a
 *   poll) gets at most three of them, after the reads that are new;
 * - all tabs together open at most four, through the browser's lock manager. A
 *   read that waited five seconds may take a fifth place. One connection is
 *   always left for a send. One tab never holds all five, so a paused tab does
 *   not stop the others. Without a lock manager (an insecure origin) only the
 *   limit per tab holds;
 * - the same read is never open twice. A caller that asks while it is open
 *   waits for one new read, which it shares with everyone else who waits. It is
 *   not given the open one, which may have started before the caller's change;
 * - a read that gives no answer in 60 seconds, or gets no place in that time, is
 *   aborted.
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
/** How long a read waits for one of the four shared places before it may also take the fifth. */
export const EXTRA_PLACE_AFTER_MS = 5_000;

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
  /** This page made the same read before, so it is most likely a poll. */
  readonly repeated: boolean;
  readonly args: Parameters<typeof fetch>;
  readonly callers: Set<Caller>;
  readonly controller: AbortController;
}

const timeout = (what: string): DOMException => new DOMException(`${what} in ${READ_LIMIT_MS / 1000} s`, 'TimeoutError');

/**
 * Holds one of the places that all tabs share, and resolves with its release.
 * Rejects when `signal` aborts, or when no place is free within the read limit:
 * a read never goes out over the shared limit, because then a send has no
 * connection left.
 */
function takeSharedPlace(locks: LockManagerLike | undefined, signal: AbortSignal): Promise<() => void> {
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    const rest = new AbortController();
    let settled = false;
    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(extra);
      clearTimeout(limit);
      signal.removeEventListener('abort', cancel);
      done();
      rest.abort(); // withdraws the requests for the other places
    };
    const cancel = (): void => settle(() => reject(signal.reason));
    const ask = (place: number): void => {
      locks.request(`overdeck-read-${place}`, { signal: rest.signal }, () => {
        if (settled) return undefined; // another place was free first: give this one back
        return new Promise<void>((release) => settle(() => resolve(release)));
      }).catch(() => {
        // Withdrawn above, or the browser refuses locks here: then only the limit per tab holds.
        settle(() => resolve(() => {}));
      });
    };
    const extra = setTimeout(() => ask(MAX_OPEN_READS), EXTRA_PLACE_AFTER_MS);
    const limit = setTimeout(() => settle(() => reject(timeout('No free connection'))), READ_LIMIT_MS);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    for (let place = 0; place < MAX_OPEN_READS; place += 1) ask(place);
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
  if (window.localStorage.getItem('measure:gate') === 'off') return null; // measurement branch only
  const innerFetch = target.fetch;
  const send: typeof fetch = (...args) => innerFetch.apply(target, args);
  const waiting: Read[] = [];
  const open = new Map<string, Read>();
  const made = new Set<string>();

  async function run(read: Read): Promise<void> {
    const { controller, args: [input, init] } = read;
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      release = await takeSharedPlace(locks, controller.signal);
      timer = setTimeout(() => controller.abort(timeout('No answer')), READ_LIMIT_MS);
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

  /** New reads first: someone just opened something. Polls leave one place for them. */
  function nextRead(): Read | undefined {
    if (open.size >= MAX_OPEN_READS) return undefined;
    const ready = waiting.filter((read) => !open.has(read.key));
    const polls = [...open.values()].filter((read) => read.repeated).length;
    return ready.find((read) => !read.repeated) ?? (polls < MAX_OPEN_READS - 1 ? ready[0] : undefined);
  }

  function startNext(): void {
    for (let read = nextRead(); read; read = nextRead()) {
      waiting.splice(waiting.indexOf(read), 1);
      open.set(read.key, read);
      made.add(read.key);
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
      read = { key, repeated: made.has(key), args, callers: new Set(), controller: new AbortController() };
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
