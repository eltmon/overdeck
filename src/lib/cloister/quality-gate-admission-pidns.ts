/**
 * PAN-5754 D-17 (FR-15): PID-namespace-aware liveness for gate admission records.
 *
 * A gate run inside Claude Code's sandbox has its own PID namespace: every pid it reads from
 * another namespace looks dead (`kill(pid, 0)` fails), and its own pids mean nothing outside.
 * Each ticket, owner and breaker record carries the writer's PID namespace (`pidNs`); a record
 * from another namespace counts as alive until `staleMs` after its timestamp, instead of being
 * reaped at once. A record without `pidNs` (an older checkout) is judged by its pid, as before.
 */
import { readlinkSync } from 'node:fs';

/** `(pid, pidNs?, since?) => alive`: `pidNs` and `since` come from the record being judged. */
export type RecordLiveness = (pid: number, pidNs?: string, since?: number) => boolean;

let cachedPidNs: string | null | undefined;

/** This process's PID namespace (`pid:[4026531836]`), read once; undefined off Linux. */
export function currentPidNamespace(): string | undefined {
  if (cachedPidNs === undefined) {
    try {
      cachedPidNs = readlinkSync('/proc/self/ns/pid');
    } catch {
      cachedPidNs = null;
    }
  }
  return cachedPidNs ?? undefined;
}

/**
 * Wrap a pid probe so a record from another PID namespace is alive while `now() - since` is
 * within `staleMs` (or, with no `since`, always: the caller applies its own age bound).
 */
export function recordLiveness(
  isProcessAlive: (pid: number) => boolean,
  ownPidNs: string | undefined,
  now: () => number,
  staleMs: number,
): RecordLiveness {
  return (pid, pidNs, since) => {
    if (pidNs !== undefined && ownPidNs !== undefined && pidNs !== ownPidNs) {
      return since === undefined || now() - since <= staleMs;
    }
    return isProcessAlive(pid);
  };
}
