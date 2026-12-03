// PAN-5491 (PAN-5058 S-B, NFR-2): one JSON object per line on stdout.
// LogFields is the whole allow-list: a ticket, key, certificate, client IP,
// user id or device id has no field to go in, so the type system keeps them
// out of the log.

export type LogEvent =
  | 'listening'
  | 'tunnel_open'
  | 'tunnel_close'
  | 'stream_end'
  | 'conn_refused'
  | 'cert_loaded'
  | 'cert_issued'
  | 'cert_failed'
  | 'shutdown';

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
