/**
 * PAN-6443: hand CLI PostHog capture batches at exit to a detached child process.
 *
 * `posthog-node` accepts a custom `fetch`. Once the CLI is exiting
 * (`isCliExitingForProcess()`), a capture batch (`POST …/batch/` with a string
 * body) is written to `<OVERDECK_HOME>/telemetry-outbox/<uuid>.json`, a detached
 * Node child sends it, and the function resolves HTTP 200 at once, so the CLI
 * exits without waiting on PostHog's network round trip. Every other request, and
 * every request before exit (a long-running `pan mcp serve`), uses the real fetch.
 *
 * The outbox file carries the install ID, so the directory is 0700 and the file
 * 0600, created exclusively.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PostHogOptions } from 'posthog-node';
import { getOverdeckHome } from '../paths.js';
import { isCliExitingForProcess } from './process-mode.js';

type PostHogFetch = NonNullable<PostHogOptions['fetch']>;
type PostHogFetchResponse = Awaited<ReturnType<PostHogFetch>>;

/** Unclaimed outbox files older than this are deleted instead of sent. */
export const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * CommonJS run by `node -e <script> <file>` (argv[1] is the outbox file). It never
 * throws and always exits 0. A file is claimed by renaming it to
 * `<name>.sending-<pid>`, deleted only after a 2xx (or a permanent 4xx other than
 * 429), and renamed back for a later replay after three failed attempts
 * (`OVERDECK_TELEMETRY_RETRY_DELAY_MS`, default 1000, times the attempt number).
 * After its own file is delivered, it replays up to 5 unclaimed outbox files older
 * than 60 s, deletes unclaimed files older than OUTBOX_MAX_AGE_MS, and restores
 * claims whose ctime is older than 10 minutes (a sender that died).
 */
export const DETACHED_SEND_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const own = process.argv[1];
const dir = path.dirname(own);
const delayMs = Number(process.env.OVERDECK_TELEMETRY_RETRY_DELAY_MS || 1000);
const MAX_AGE_MS = ${OUTBOX_MAX_AGE_MS};
const UNCLAIMED = /^[0-9a-f-]{36}\\.json$/;
const CLAIMED = /^([0-9a-f-]{36}\\.json)\\.sending-\\d+$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const unlink = (file) => { try { fs.unlinkSync(file); } catch {} };
async function sendFile(file) {
  const claimed = file + '.sending-' + process.pid;
  try { fs.renameSync(file, claimed); } catch { return false; }
  let request;
  try { request = JSON.parse(fs.readFileSync(claimed, 'utf8')); } catch { unlink(claimed); return false; }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(delayMs * attempt);
    try {
      const res = await fetch(request.url, { method: 'POST', headers: request.headers, body: request.body, signal: AbortSignal.timeout(10000) });
      if (res.ok) { unlink(claimed); return true; }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) { unlink(claimed); return false; }
    } catch {}
  }
  try { fs.renameSync(claimed, file); } catch {}
  return false;
}
(async () => {
  const delivered = await sendFile(own);
  const now = Date.now();
  let replayed = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    let stats;
    try { stats = fs.statSync(file); } catch { continue; }
    const stale = CLAIMED.exec(name);
    if (stale) {
      if (now - stats.ctimeMs > 10 * 60 * 1000) { try { fs.renameSync(file, path.join(dir, stale[1])); } catch {} }
      continue;
    }
    if (!UNCLAIMED.test(name)) continue;
    const age = now - stats.mtimeMs;
    if (age > MAX_AGE_MS) { unlink(file); continue; }
    if (!delivered || age < 60000 || replayed >= 5) continue;
    replayed++;
    await sendFile(file);
  }
})().catch(() => {}).finally(() => process.exit(0));
`;

export interface DetachedFetchDeps {
  readonly isExiting?: () => boolean;
  readonly outboxDir?: () => string;
  readonly spawnChild?: typeof spawn;
  readonly realFetch?: PostHogFetch;
}

const ACCEPTED_RESPONSE: PostHogFetchResponse = {
  status: 200,
  text: async () => '{"status":1}',
  json: async () => ({ status: 1 }),
  headers: { get: () => null },
};

function isCaptureBatch(url: string, method: string, body: unknown): body is string {
  if (method !== 'POST' || typeof body !== 'string') return false;
  try {
    return new URL(url).pathname.endsWith('/batch/');
  } catch {
    return false;
  }
}

export function createDetachedPostHogFetch(deps: DetachedFetchDeps = {}): PostHogFetch {
  const isExiting = deps.isExiting ?? isCliExitingForProcess;
  const outboxDir = deps.outboxDir ?? (() => join(getOverdeckHome(), 'telemetry-outbox'));
  const spawnChild = deps.spawnChild ?? spawn;
  const realFetch: PostHogFetch = deps.realFetch
    ?? ((url, options) => fetch(url, options as RequestInit) as ReturnType<PostHogFetch>);

  return (url, options) => {
    if (!isExiting() || !isCaptureBatch(url, options.method, options.body)) {
      return realFetch(url, options);
    }

    let file: string | undefined;
    try {
      const dir = outboxDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = join(dir, `${randomUUID()}.json`);
      writeFileSync(target, JSON.stringify({ url, headers: options.headers, body: options.body }), {
        mode: 0o600,
        flag: 'wx',
      });
      file = target;
      const child = spawnChild(process.execPath, ['-e', DETACHED_SEND_SCRIPT, target], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, NODE_OPTIONS: '' },
      });
      // A spawn failure such as EAGAIN arrives as an event; unhandled, it would
      // crash the CLI. The file stays in the outbox for a later replay.
      child.on('error', () => {});
      child.unref();
      return Promise.resolve(ACCEPTED_RESPONSE);
    } catch {
      if (file) rmSync(file, { force: true });
      return realFetch(url, options);
    }
  };
}
