import { Socket } from 'node:net';

/**
 * PAN-7409: a test that forgets to replace a dashboard call reached the
 * dashboard of the person running it: some read its Flywheel status, others
 * posted events and an agent heartbeat. On CI nothing listens there, so the
 * connection is refused and the test passes. This guard refuses it on every
 * computer, so a test behaves the same with and without a running Overdeck.
 *
 * It works on the socket, so it covers `fetch`, `http` and WebSocket clients
 * of this process, not of a child process. No side effects on import.
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/** The target of the forms `connect` takes: `(options)`, `(port, host)` and the array `net.connect` passes on. */
function targetOf(args: readonly unknown[]): { host: string; port: number } {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const { port, host } = typeof first === 'object' && first !== null
    ? first as { port?: unknown; host?: unknown }
    : { port: first, host: args[1] };
  return { host: typeof host === 'string' ? host : 'localhost', port: Number(port) };
}

/** Refuse this process's connections to `ports` of this computer. Returns the undo. */
export function refuseLoopbackPorts(ports: readonly number[]): () => void {
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    const { host, port } = targetOf(args);
    if (!LOOPBACK.has(host) || !ports.includes(port)) return Reflect.apply(connect, this, args) as Socket;
    process.nextTick(() => this.destroy(Object.assign(
      new Error(`connect ECONNREFUSED ${host}:${port} (tests never reach the live dashboard, PAN-7409)`),
      { code: 'ECONNREFUSED', syscall: 'connect', address: host, port },
    )));
    return this;
  } as typeof connect;
  return () => { Socket.prototype.connect = connect; };
}
