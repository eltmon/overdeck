/**
 * What `agy models` serves for agy's own Google sign-in (PAN-6468 D1–D3).
 *
 * `agy models` reflects agy's own sign-in, not Overdeck's resolved credential, so this
 * module runs only for the `google-sign-in` method. stdout holds `<id>\t<name>` lines;
 * stripping a trailing effort suffix (`-none`, `-minimal`, `-low`, `-medium`, `-high`,
 * `-xhigh` or `-max`) from each id gives the base id a launch's `model` config option
 * accepts, with the levels agy offers for it.
 *
 * Results are cached per binary path: a success is fresh for `AGY_MODELS_TTL_MS`; after
 * that the expired map is returned at once and one background run refreshes it
 * (stale-while-revalidate, because `agy models` takes about 1.7 s). Only a binary with no
 * map yet waits for the run, and concurrent callers for that binary share one in-flight
 * run. A failure (non-zero exit, timeout or zero parsed lines) keeps the last good map
 * when there is one, else resolves `null`, and agy is not run again for
 * `AGY_MODELS_FAILURE_TTL_MS`. Rule R1: this module runs only `agy models`.
 */
import { runAgyCommand } from './antigravity-auth.js';

/** `baseId -> effort levels agy offers for it`, in first-seen order; empty for a base id with no suffix (an orchestrator). */
export type AntigravityServedModels = ReadonlyMap<string, readonly string[]>;

export const AGY_MODELS_TTL_MS = 10 * 60_000;
export const AGY_MODELS_FAILURE_TTL_MS = 60_000;
export const AGY_MODELS_TIMEOUT_MS = 30_000;

const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** Parses `agy models` stdout; `null` when no line matches `<id>\t<name>` (the stderr banner is never in stdout). */
export function parseAgyModelsOutput(stdout: string): AntigravityServedModels | null {
  const map = new Map<string, string[]>();
  let matched = false;
  for (const line of stdout.split('\n')) {
    const match = /^(\S+)\t(.+)$/.exec(line);
    if (!match) continue;
    matched = true;
    const id = match[1]!;
    const suffixMatch = EFFORT_SUFFIX.exec(id);
    const base = suffixMatch ? id.slice(0, -suffixMatch[0].length) : id;
    const level = suffixMatch?.[1];
    let levels = map.get(base);
    if (!levels) {
      levels = [];
      map.set(base, levels);
    }
    if (level && !levels.includes(level)) levels.push(level);
  }
  return matched ? map : null;
}

interface ServedModelsCacheEntry {
  lastGood?: AntigravityServedModels;
  goodAt?: number;
  inFlight?: Promise<AntigravityServedModels | null>;
  failedAt?: number;
}

const cache = new Map<string, ServedModelsCacheEntry>();

/** Forces the next `readAntigravityServedModels` call for every binary to run agy again. */
export function invalidateAntigravityServedModels(): void {
  cache.clear();
}

/**
 * The served-models map for `binaryPath`, from cache or a fresh `agy models` run (D3).
 * Never throws: a failed run or an unparseable response is a cache miss, not an error.
 */
export function readAntigravityServedModels(
  options: { binaryPath: string; run?: typeof runAgyCommand },
): Promise<AntigravityServedModels | null> {
  const { binaryPath } = options;
  const run = options.run ?? runAgyCommand;
  let entry = cache.get(binaryPath);
  if (!entry) {
    entry = {};
    cache.set(binaryPath, entry);
  }
  const current = entry;

  const now = Date.now();
  if (current.goodAt !== undefined && now - current.goodAt < AGY_MODELS_TTL_MS) {
    return Promise.resolve(current.lastGood ?? null);
  }

  const failedRecently = current.failedAt !== undefined && now - current.failedAt < AGY_MODELS_FAILURE_TTL_MS;

  const startRefresh = (): Promise<AntigravityServedModels | null> => {
    const refresh = run(binaryPath, ['models'], AGY_MODELS_TIMEOUT_MS)
      .then((result) => (result.code === 0 ? parseAgyModelsOutput(result.stdout) : null))
      .then((parsed) => {
        if (parsed) {
          current.lastGood = parsed;
          current.goodAt = Date.now();
          current.failedAt = undefined;
          return parsed;
        }
        current.failedAt = Date.now();
        return current.lastGood ?? null;
      })
      .finally(() => {
        current.inFlight = undefined;
      });
    current.inFlight = refresh;
    return refresh;
  };

  if (current.lastGood !== undefined) {
    // Expired: stale-while-revalidate. Only a fresh refresh is started; a recent failure holds off.
    if (!current.inFlight && !failedRecently) startRefresh();
    return Promise.resolve(current.lastGood);
  }

  // No map yet: await the run (shared when one is already in flight), unless a recent failure skips it.
  if (current.inFlight) return current.inFlight;
  if (failedRecently) return Promise.resolve(null);
  return startRefresh();
}
