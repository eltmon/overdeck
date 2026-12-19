/**
 * PAN-6862: the quota ledger files isolated agents write.
 *
 * The sandbox of an isolated agent cannot write `<home>/github-quota`, and it
 * must not: Overdeck decides from those records when to pause. Its `gh` shim
 * falls back to `<home>/agent-caches/<kind>/<id>/github-quota/`, a directory
 * only that agent's sandbox can write, so the directory name says whose calls
 * these are.
 *
 * The agent controls the content, so it is untrusted input. A file is opened
 * without following a symlink or waiting on a pipe, and read up to a size limit.
 * An entry is rebuilt from scratch: only the time, pid, bucket, operation and
 * family come from the line, each checked. A line can never be a rate-limit
 * sample, a refusal, another caller's call or cost more than one point. Nothing
 * here throws for what an agent did to its directory: its own lines are skipped.
 *
 * Sync reads, like `readLedgerWindow`, which is the only reader of these files
 * besides `foldAgentLedger`. The number of directories is bounded: the launcher
 * creates one per isolated owner and it is deleted when the owner stops.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { GITHUB_QUOTA_BUCKETS, GITHUB_QUOTA_FAMILIES, type GitHubQuotaBucket, type GitHubQuotaFamily } from '@overdeck/contracts';
import { agentCacheDir, type AgentIsolationOwnerKind } from '../agent-isolation/paths.js';

const OWNER_KINDS: readonly AgentIsolationOwnerKind[] = ['agent', 'conversation'];
/** About 4,500 shim lines: an hour of calls close to GitHub's whole hourly budget. */
const MAX_FILE_BYTES = 1024 * 1024;
/** What the shim writes as `op`: one or two plain words. */
const OP_PATTERN = /^[A-Za-z0-9_-]{1,40}( [A-Za-z0-9_-]{1,40})?$/;

export interface AgentLedgerOwner {
  kind: AgentIsolationOwnerKind;
  id: string;
}

/** The only `LedgerEntry` an agent's line can become (`ledger.ts` imports this module, so the type lives here). */
export interface AgentLedgerEntry {
  ts: string;
  pid: number;
  kind: 'call';
  caller: 'agent';
  agent: string;
  pool: 'user';
  bucket: GitHubQuotaBucket;
  cost: 1;
  estimated: true;
  outcome: 'unknown';
  op?: string;
  family?: GitHubQuotaFamily;
}

/** Where an isolated owner's `gh` shim writes when it cannot write the shared ledger. */
export function agentLedgerDir(owner: AgentLedgerOwner): string {
  return join(agentCacheDir(owner.kind, owner.id), 'github-quota');
}

/** Every owner with a ledger directory that is a real directory, not a symlink. */
export function listAgentLedgerOwners(): AgentLedgerOwner[] {
  return OWNER_KINDS.flatMap((kind) => {
    let ids: string[];
    try {
      ids = readdirSync(agentCacheDir(kind, ''));
    } catch {
      return [];
    }
    return ids.map((id) => ({ kind, id })).filter(hasLedgerDir);
  });
}

function hasLedgerDir(owner: AgentLedgerOwner): boolean {
  try {
    return lstatSync(agentLedgerDir(owner)).isDirectory();
  } catch {
    return false; // Missing, or an agent made its own directory unreadable.
  }
}

/** The start of a regular file, or '' for anything else. Never blocks on a pipe. */
function readBounded(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return '';
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return '';
    const buffer = Buffer.alloc(Math.min(stats.size, MAX_FILE_BYTES));
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

function parseLine(line: string, agent: string): AgentLedgerEntry | null {
  let raw: Record<string, unknown> | null;
  try {
    raw = JSON.parse(line) as Record<string, unknown> | null;
  } catch {
    return null; // A torn or foreign line.
  }
  if (raw === null || typeof raw !== 'object' || raw.kind !== 'call' || typeof raw.ts !== 'string') return null;
  const ms = Date.parse(raw.ts);
  const bucket = GITHUB_QUOTA_BUCKETS.find((name) => name === raw.bucket);
  if (!Number.isFinite(ms) || bucket === undefined) return null;
  const family = GITHUB_QUOTA_FAMILIES.find((name) => name === raw.family);
  return {
    ts: new Date(ms).toISOString(),
    pid: Number.isSafeInteger(raw.pid) ? raw.pid as number : 0,
    kind: 'call',
    caller: 'agent',
    agent,
    pool: 'user',
    bucket,
    cost: 1,
    estimated: true,
    outcome: 'unknown',
    ...(typeof raw.op === 'string' && OP_PATTERN.test(raw.op) ? { op: raw.op } : {}),
    ...(family === undefined ? {} : { family }),
  };
}

/** One owner's valid calls from the named hour files. */
export function readAgentLedger(owner: AgentLedgerOwner, fileNames: readonly string[]): AgentLedgerEntry[] {
  if (!hasLedgerDir(owner)) return [];
  return fileNames.flatMap((name) => readBounded(join(agentLedgerDir(owner), name)).split('\n'))
    .filter((line) => line.trim() !== '')
    .flatMap((line) => parseLine(line, owner.id) ?? []);
}
