/**
 * The last net for a dropped connection (PAN-7249).
 *
 * The rule is that every socket has its own `error` listener (`connection-guard.ts` for the ones we
 * accept). When one is missed, the error reaches `uncaughtException`. `isDroppedConnectionError` tells
 * the process handler (`telemetry/service.ts`) that this error is only a peer that went away, so the
 * process goes on. It accepts three codes, and only from a socket: any other error still ends the
 * process, because its state may be damaged. Pipes look like sockets to Node but are not connections:
 * an error of our own stdout or stderr, or of a child process's streams, ends the process as before.
 * To survive a broken stdout would be worse, because the report itself writes there and would fail
 * again without end.
 *
 * The error itself does not name its socket, so `trackSockets` notes, through Node's diagnostics
 * channels, where each socket was opened, and `describeDroppedConnection` puts that and the last routes
 * in the log. Tracking only observes: `errorMonitor` listeners do not count as handling an error.
 */
import type { ChildProcess } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { errorMonitor, type EventEmitter } from 'node:events';
import type { Socket } from 'node:net';

const DROPPED_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);
/** Messages Node itself gives a dropped connection that has no failed system call behind it. */
const NODE_SOCKET_MESSAGES = new Set([
  'socket hang up',
  'aborted',
  'This socket has been ended by the other party',
  'Client network socket disconnected before secure TLS connection was established',
]);

const pipeErrors = new WeakSet<Error>();
const ownOutputErrors = new WeakSet<Error>();
let watchingPipes = false;

/** Mark every error of our own stdout and stderr and of each child process's streams. Idempotent. */
export function watchPipes(): void {
  if (watchingPipes) return;
  watchingPipes = true;
  const watch = (stream: unknown): void => {
    (stream as EventEmitter | null)?.on(errorMonitor, (error: Error) => { pipeErrors.add(error); });
  };
  for (const stream of [process.stdout, process.stderr]) {
    watch(stream);
    (stream as EventEmitter).on(errorMonitor, (error: Error) => { ownOutputErrors.add(error); });
  }
  subscribe('child_process', (message) => {
    const { process: child } = message as { process: ChildProcess };
    // Published before the streams exist; they do by the next tick, before any of them can fail.
    process.nextTick(() => { for (const stream of child.stdio ?? []) watch(stream); });
  });
}

/** True when our own stdout or stderr failed: whoever started this process has stopped reading, as the desktop app does when it quits. */
export function isOwnOutputError(error: unknown): boolean {
  return error instanceof Error && ownOutputErrors.has(error);
}

/**
 * True for ECONNRESET, EPIPE or ECONNABORTED raised by a socket, never by a pipe (`watchPipes`). A socket's error message starts with
 * the call and the code (`read ECONNRESET`); a file or FIFO error reads `EPIPE: broken pipe, write`.
 */
export function isDroppedConnectionError(error: unknown): error is NodeJS.ErrnoException {
  if (!(error instanceof Error) || pipeErrors.has(error)) return false;
  const { code, syscall, message } = error as NodeJS.ErrnoException;
  if (code === undefined || !DROPPED_CODES.has(code)) return false;
  return NODE_SOCKET_MESSAGES.has(message) || (syscall !== undefined && message.startsWith(`${syscall} ${code}`));
}

const MAX_ROUTES = 10;
const routes: string[] = [];

/** Remember a request for the log. Never the query, a trigger's secret path, or a share or join code: each can admit someone. */
export function noteRoute(method: string | undefined, url: string | undefined): void {
  const path = (url ?? '').split('?')[0]!.replace(/^\/hooks\/.*/, '/hooks/…').replace(/^(\/api\/(?:shares|joins)\/)[^/]+/, '$1…').slice(0, 200);
  routes.push(`${new Date().toISOString()} ${method ?? '?'} ${path}`);
  if (routes.length > MAX_ROUTES) routes.shift();
}

const socketNotes = new WeakMap<Error, string>();
const OPENER_FRAMES = 25;

function noteSocketErrors(socket: Socket, origin: () => string): void {
  // net.Socket's own overloads leave out errorMonitor, which every EventEmitter accepts.
  (socket as EventEmitter).on(errorMonitor, (error: Error) => { socketNotes.set(error, origin()); });
}

let tracking = false;

/** Start noting requests and sockets. Called once by a long-running server; idempotent. */
export function trackSockets(): void {
  if (tracking) return;
  tracking = true;
  subscribe('http.server.request.start', (message) => {
    const { request } = message as { request: { method?: string; url?: string } };
    noteRoute(request.method, request.url);
  });
  subscribe('net.server.socket', (message) => {
    const { socket } = message as { socket: Socket };
    // Read now: a socket that was reset no longer knows its ports.
    const { localPort, remotePort } = socket;
    noteSocketErrors(socket, () => `accepted on local port ${localPort ?? 'unknown'} from remote port ${remotePort ?? 'unknown'}`);
  });
  subscribe('net.client.socket', function onClientSocket(message) {
    const { socket } = message as { socket: Socket };
    const opener: { stack?: string } = {};
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = OPENER_FRAMES;
    Error.captureStackTrace(opener, onClientSocket);
    Error.stackTraceLimit = limit;
    let address = 'not connected yet';
    socket.once('connect', () => {
      address = `local port ${socket.localPort ?? 'none'}, remote ${socket.remoteAddress ?? 'unix socket'}:${socket.remotePort ?? ''}`;
    });
    noteSocketErrors(socket, () => {
      const caller = (opener.stack ?? '').split('\n').slice(1).filter((line) => !line.includes('node:')).slice(0, 6).join('\n');
      return `opened by this process (${address}) at\n${caller || '    unknown caller'}`;
    });
  });
}

/** The log text: what happened, which socket, the last routes, and the stack. */
export function describeDroppedConnection(error: NodeJS.ErrnoException): string {
  return [
    `[connection-net] A dropped connection that nothing handled was caught: ${error.message}. The process goes on. The socket needs its own error listener (PAN-7249).`,
    `  Socket: ${socketNotes.get(error) ?? 'unknown (a TLS socket or a request)'}`,
    `  Last requests: ${routes.length > 0 ? `\n    ${routes.join('\n    ')}` : 'none'}`,
    `  ${error.stack ?? String(error)}`,
  ].join('\n');
}
