/**
 * Which Overdeck versions npm has (PAN-8413).
 *
 * `package.json` names a new version from the release commit on, and npm lists
 * it about two hours later. A text that tells somebody to run or install a
 * version asks here first. One request to the registry answers for one version:
 * whether it is listed, and if not, the newest listed one that is not newer.
 *
 * `npmAnswer` and `versionOnNpm` read memory only, so no view waits for npm or
 * causes a request. `askNpm` sends at most one request per hour and version, and
 * none after a version was found published. The answers are kept in
 * `<overdeck home>/cache/npm-versions.json`, so a restart keeps both rules.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isVersionNewer, overdeckInstallCommand } from '@overdeck/contracts';

import { NetworkPausedError, type NetworkLane } from './network/network-call.js';
import { networkFetch } from './network/outbound.js';
import { getOverdeckHome } from './paths.js';
import { withRequestLimit } from './time-limit.js';

/** The abbreviated package document: the keys of `versions` are the published versions. */
export const NPM_PACKAGE_URL = 'https://registry.npmjs.org/@overdeck%2fcore';

const ASK_EVERY_MS = 60 * 60 * 1000;
const WATCH_TICK_MS = 10 * 60 * 1000;
const FETCH_LIMIT_MS = 10_000;
/** What the version readers answer when they cannot read `package.json`. */
const NOT_A_VERSION: ReadonlySet<string> = new Set(['0.0.0', 'unknown', '']);

export type NpmAnswer =
  | { state: 'published' }
  | { state: 'missing'; newest: string | null; answeredAt: number }
  | { state: 'unknown' };

export interface AskNpmDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  cachePath?: string;
}

interface Kept {
  /** When the last request was sent, answered or not. */
  askedAt: number;
  answeredAt?: number;
  /** The version itself when published, else the newest older one, or null. */
  found?: string | null;
}

const answers = new Map<string, Kept>();
const pending = new Map<string, Promise<NpmAnswer>>();
let loading: Promise<void> | null = null;

export function npmVersionsCachePath(): string {
  return join(getOverdeckHome(), 'cache', 'npm-versions.json');
}

function isKept(value: unknown): value is Kept {
  if (typeof value !== 'object' || value === null) return false;
  const { askedAt, answeredAt, found } = value as Record<string, unknown>;
  return typeof askedAt === 'number'
    && (answeredAt === undefined || typeof answeredAt === 'number')
    && (found === undefined || found === null || typeof found === 'string');
}

async function readCache(cachePath: string): Promise<void> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
    for (const [version, kept] of Object.entries(parsed)) {
      if (isKept(kept) && !answers.has(version)) answers.set(version, kept);
    }
  } catch {
    // A missing or damaged file counts as empty.
  }
}

function load(cachePath: string): Promise<void> {
  loading ??= readCache(cachePath);
  return loading;
}

async function writeCache(cachePath: string): Promise<void> {
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(Object.fromEntries(answers)), 'utf8');
    await rename(tmpPath, cachePath);
  } catch (error) {
    // The answer stays in memory; only a restart would ask again.
    console.warn('[npm-versions] could not keep the answer:', error instanceof Error ? error.message : error);
  }
}

/** Memory only. A `missing` answer stays valid for texts, however old: `newest` is on npm for good. */
export function npmAnswer(version: string): NpmAnswer {
  const kept = answers.get(version);
  if (!kept || kept.answeredAt === undefined || kept.found === undefined) return { state: 'unknown' };
  if (kept.found === version) return { state: 'published' };
  return { state: 'missing', newest: kept.found, answeredAt: kept.answeredAt };
}

/** The version a text may name: itself when published, `newest` when missing, null when not known. */
export function versionOnNpm(version: string): string | null {
  const answer = npmAnswer(version);
  if (answer.state === 'published') return version;
  return answer.state === 'missing' ? answer.newest : null;
}

/**
 * The version a text for a linked machine names, which may be older than asked for. `mayBeMissing`:
 * nothing is known, so the name is `version` and the text says what to do on `ETARGET`. Memory only.
 */
export function namedVersion(version: string): { version: string; mayBeMissing: boolean } {
  const published = versionOnNpm(version);
  return published ? { version: published, mayBeMissing: false } : { version, mayBeMissing: true };
}

/** What to do on a host that needs exactly `version`: never names another one. Memory only. */
export function installSentence(version: string): string {
  const answer = npmAnswer(version);
  if (answer.state === 'missing') return `Overdeck ${version} is not on npm yet; try again after the release.`;
  const sentence = `Install it there with: ${overdeckInstallCommand(version)}`;
  return answer.state === 'published'
    ? sentence
    : `${sentence} If npm stops with ETARGET, npm does not have this version yet: try again after the release.`;
}

/** The newest listed version that is not newer. A stable version falls back to stable ones only. */
function newestNotNewer(version: string, listed: readonly string[]): string | null {
  if (listed.includes(version)) return version;
  const stableOnly = !version.includes('-');
  let newest: string | null = null;
  for (const candidate of listed) {
    if (stableOnly && candidate.includes('-')) continue;
    if (isVersionNewer(candidate, version)) continue;
    if (newest === null || isVersionNewer(candidate, newest)) newest = candidate;
  }
  return newest;
}

async function listedVersions(lane: NetworkLane, fetchImpl: typeof fetch): Promise<string[]> {
  return withRequestLimit('npm versions', FETCH_LIMIT_MS, async (signal) => {
    const response = await networkFetch(
      NPM_PACKAGE_URL,
      { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal },
      { lane, fetchImpl },
    );
    if (!response.ok) throw new Error(`npm versions: HTTP ${response.status}`);
    const { versions } = await response.json() as { versions?: unknown };
    if (typeof versions !== 'object' || versions === null) throw new Error('npm versions: no versions in the answer');
    return Object.keys(versions);
  });
}

/** What `askNpm` may say: a `missing` answer only while it is less than an hour old. */
function currentAnswer(version: string, now: number): NpmAnswer {
  const answer = npmAnswer(version);
  return answer.state === 'missing' && now - answer.answeredAt >= ASK_EVERY_MS ? { state: 'unknown' } : answer;
}

async function runAsk(version: string, lane: NetworkLane, deps: AskNpmDeps): Promise<NpmAnswer> {
  const now = deps.now ?? Date.now;
  const cachePath = deps.cachePath ?? npmVersionsCachePath();
  await load(cachePath);

  const kept = answers.get(version);
  const askedAt = now();
  if (npmAnswer(version).state === 'published' || (kept && askedAt - kept.askedAt < ASK_EVERY_MS)) {
    return currentAnswer(version, askedAt);
  }

  try {
    const listed = await listedVersions(lane, deps.fetchImpl ?? fetch);
    answers.set(version, { askedAt, answeredAt: now(), found: newestNotNewer(version, listed) });
  } catch (error) {
    // Not sent (offline or low-data mode) is no request, so the next caller may ask.
    if (error instanceof NetworkPausedError) return currentAnswer(version, now());
    answers.set(version, { ...kept, askedAt });
  }
  await writeCache(cachePath);
  return currentAnswer(version, now());
}

/** Asks when it is due. `unknown` when the only answer is older than an hour. Never rejects. */
export async function askNpm(version: string, lane: NetworkLane, deps: AskNpmDeps = {}): Promise<NpmAnswer> {
  if (NOT_A_VERSION.has(version)) return { state: 'unknown' };
  let asking = pending.get(version);
  if (!asking) {
    asking = runAsk(version, lane, deps)
      .catch((): NpmAnswer => ({ state: 'unknown' }))
      .finally(() => pending.delete(version));
    pending.set(version, asking);
  }
  return asking;
}

/** Asks about this server's own version now and every 10 minutes until npm has it. `askNpm` keeps the hour. */
export function startNpmVersionWatch(version: string, deps: AskNpmDeps = {}): () => void {
  if (NOT_A_VERSION.has(version)) return () => {};
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
  const tick = async (): Promise<void> => {
    if ((await askNpm(version, 'background', deps)).state === 'published') stop();
  };
  void tick().then(() => {
    if (stopped || npmAnswer(version).state === 'published') return;
    timer = setInterval(() => void tick(), WATCH_TICK_MS);
    timer.unref?.();
  });
  return stop;
}

export function resetNpmVersionsForTests(): void {
  answers.clear();
  pending.clear();
  loading = null;
}
