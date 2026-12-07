// PAN-5491 (PAN-5058 S-B, NFR-2): one JSON object per line on stdout.
// LogFields is the whole allow-list: a ticket, key, certificate, client IP,
// user id or device id has no field to go in, so the type system keeps them
// out of the log. PAN-6243 (PAN-6240 D-15): the overdeck.ai account id is
// allowed only on gateway_request, the one line per gateway HTTP request.

export type LogEvent =
  | 'listening'
  | 'tunnel_open'
  | 'tunnel_close'
  | 'stream_end'
  | 'conn_refused'
  | 'cert_loaded'
  | 'cert_issued'
  | 'cert_failed'
  | 'shutdown'
  | 'gateway_request';

export interface LogFields {
  hostname?: string;
  streamId?: string;
  bytesIn?: number;
  bytesOut?: number;
  durationMs?: number;
  outcome?: string;
  tunnels?: number;
  port?: number;
  expiresAt?: string;
  /** gateway_request only: the fixed route name. */
  route?: string;
  /** gateway_request only: the HTTP status answered. */
  status?: number;
  /** gateway_request only: the signed-in overdeck.ai account id. */
  accountId?: string;
}

export type RelayLog = (event: LogEvent, fields?: LogFields) => void;

function writeStdout(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function jsonLineLog(write: (line: string) => void = writeStdout, now: () => number = Date.now): RelayLog {
  return (event, fields) => {
    write(JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields }));
  };
}
