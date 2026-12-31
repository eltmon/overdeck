/**
 * Claude Code's status line: model, folder, branch, context, cost and the usage limits of the plan
 * (PAN-6054, PAN-6606). Built to statusline.cjs. Claude Code sends its state as JSON on stdin with
 * each update, so this starts no program and opens no connection: the usage comes from stdin, and
 * else from the dashboard's last copy, however old it is.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { isObject, overdeckHomeOf } from './lib/context.js';

const STALE_AFTER_SECONDS = 900;
const LIVE_DROP_SECONDS = 15;

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const MAGENTA = '\x1b[35m';
const CYAN = '\x1b[36m';
const WHITE = '\x1b[37m';

interface Window {
  percent: number;
  /** Unix seconds or an ISO time, as the source has it. */
  resetsAt: unknown;
}

interface Usage {
  fiveHour?: Window;
  sevenDay?: Window;
  stale: boolean;
}

function at(value: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((found, key) => (isObject(found) ? found[key] : undefined), value);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A plain number that is not negative, also when it comes as text. */
function numberOf(value: unknown): number | undefined {
  return (typeof value === 'number' || typeof value === 'string') && /^\d+(\.\d+)?$/.test(String(value)) ? Number(value) : undefined;
}

/** Rounds .5 to the even number, as printf does. */
function whole(value: number): string {
  const floor = Math.floor(value);
  const rest = value - floor;
  return String(rest > 0.5 || (rest === 0.5 && floor % 2 === 1) ? floor + 1 : floor);
}

function tokens(count: number): string {
  if (count < 1000) return String(count);
  const [value, unit] = count >= 1_000_000 ? [count / 1_000_000, 'M'] : [count / 1000, 'k'];
  return `${(value % 1 === 0.25 ? value - 0.01 : value).toFixed(1)}${unit}`;
}

function percentColor(percent: number): string {
  if (percent >= 80) return RED;
  return percent >= 50 ? YELLOW : GREEN;
}

/** `2h5m`, `now`, or nothing for a reset time that is none. */
function timeLeft(resetsAt: unknown, now: number): string {
  const value = typeof resetsAt === 'number' ? String(resetsAt) : text(resetsAt);
  let end = Number.NaN;
  if (/^\d{1,12}$/.test(value)) end = Number(value);
  else if (/^\d{4}-\d\d-\d\d/.test(value)) end = Math.floor(Date.parse(value) / 1000);
  if (Number.isNaN(end)) return '';
  const seconds = end - now;
  if (seconds <= 0) return 'now';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

function ageOf(path: string, now: number): number {
  try {
    return now - Math.floor(statSync(path).mtimeMs / 1000);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function windowOf(percent: unknown, resetsAt: unknown): Window | undefined {
  const value = numberOf(percent);
  return value === undefined ? undefined : { percent: value, resetsAt };
}

/** The dashboard's copy: `five_hour`/`seven_day`, or rows in `limits`. */
function cachedUsage(path: string, now: number): Usage {
  let cache: unknown;
  try {
    cache = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { stale: false };
  }
  const limits = at(cache, 'limits');
  const read = (name: string, kind: string): Window | undefined => {
    const row: unknown = Array.isArray(limits) ? limits.find((entry) => at(entry, 'kind') === kind) : undefined;
    return windowOf(at(cache, name, 'utilization') ?? at(row, 'percent'), at(cache, name, 'resets_at') ?? at(row, 'resets_at'));
  };
  return { fiveHour: read('five_hour', 'session'), sevenDay: read('seven_day', 'weekly_all'), stale: ageOf(path, now) > STALE_AFTER_SECONDS };
}

/** Gives Claude Code's own `rate_limits` to the dashboard (`src/lib/plan-usage/live-drop.ts`), at most every 15 seconds. */
function dropRateLimits(path: string, rateLimits: unknown, now: number): void {
  if (ageOf(path, now) < LIVE_DROP_SECONDS) return;
  const temp = `${path}.${process.pid}`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, JSON.stringify(rateLimits));
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
  }
}

/**
 * One source for both windows: with a window on stdin, a missing one stays missing and is not taken
 * from the copy. PAN-6055: while Claude's usage access is "Don't allow", nothing is read or dropped.
 */
function usageOf(input: unknown, env: NodeJS.ProcessEnv, now: number): Usage {
  const dir = join(overdeckHomeOf(env), 'cache', 'plan-usage');
  if (existsSync(join(dir, 'claude-access-off'))) return { stale: false };
  const rateLimits = at(input, 'rate_limits');
  // A session behind a gateway can report another account.
  if (rateLimits && !env.ANTHROPIC_BASE_URL) dropRateLimits(join(dir, 'live', 'claude-statusline.json'), rateLimits, now);
  const read = (name: string) => windowOf(at(rateLimits, name, 'used_percentage'), at(rateLimits, name, 'resets_at'));
  const fiveHour = read('five_hour');
  const sevenDay = read('seven_day');
  return fiveHour || sevenDay ? { fiveHour, sevenDay, stale: false } : cachedUsage(join(dir, 'claude-native.json'), now);
}

/** The branch of the repository around `dir`, read from its HEAD file. A worktree has a `.git` file, so the checkout above it counts. */
function branchOf(dir: string): string {
  for (let path = dir; path && path !== '.' && path !== dirname(path); path = dirname(path)) {
    try {
      return readFileSync(join(path, '.git', 'HEAD'), 'utf8').trimEnd().replace(/^ref: refs\/heads\//, '');
    } catch {
      // Go on above.
    }
  }
  return '';
}

/** The dashboard watches the context of an agent by these files. */
function storeContext(percent: string, env: NodeJS.ProcessEnv): void {
  if (!env.OVERDECK_AGENT_ID) return;
  const dir = join(overdeckHomeOf(env), 'agents', env.OVERDECK_AGENT_ID);
  if (!existsSync(dir)) return;
  try {
    writeFileSync(join(dir, 'context-pct'), percent);
    writeFileSync(join(dir, 'initial-context-pct'), percent, { flag: 'wx' });
  } catch {
    // The first percentage stays.
  }
}

/** The lines to print. `now` is in Unix seconds. */
export function renderStatusline(input: unknown, env: NodeJS.ProcessEnv, now: number): string {
  const count = (...path: string[]): number => Math.trunc(numberOf(at(input, ...path)) ?? 0);
  const model = text(at(input, 'model', 'display_name'));
  const modelId = text(at(input, 'model', 'id'));
  const dir = text(at(input, 'workspace', 'current_dir'));
  const branch = branchOf(dir);
  const context = numberOf(at(input, 'context_window', 'used_percentage')) ?? 0;
  const added = count('cost', 'total_lines_added');
  const removed = count('cost', 'total_lines_removed');
  storeContext(whole(context), env);

  const first = [
    model && `${MAGENTA}${model}${RESET}`,
    modelId && ` ${DIM}(${modelId})${RESET}`,
    dir && `  ${CYAN}${dir}${RESET}`,
    branch && `  ${DIM}${GREEN}${branch}${RESET}`,
  ].join('');

  const second = [
    `${DIM}ctx${RESET} ${percentColor(context)}${whole(context)}%${RESET}`,
    `${WHITE}${tokens(count('context_window', 'current_usage', 'input_tokens'))}${RESET}/${DIM}${tokens(count('context_window', 'context_window_size'))}${RESET}`,
    `${DIM}out${RESET} ${tokens(count('context_window', 'current_usage', 'output_tokens'))}`,
    `${DIM}cost${RESET} ${YELLOW}$${(numberOf(at(input, 'cost', 'total_cost_usd')) ?? 0).toFixed(4)}${RESET}`,
    ...(added > 0 || removed > 0 ? [`${GREEN}+${added}${RESET}/${RED}-${removed}${RESET}`] : []),
  ].join('  ');

  const usage = usageOf(input, env, now);
  const windows = ([['5h', usage.fiveHour], ['7d', usage.sevenDay]] as const).flatMap(([name, window]) => {
    if (!window) return [];
    const left = timeLeft(window.resetsAt, now);
    return [`${DIM}${name}${RESET} ${percentColor(window.percent)}${whole(window.percent)}%${RESET}${left && ` ${DIM}(${left})${RESET}`}`];
  });
  const third = windows.length > 0 ? [`${windows.join('  ')}${usage.stale ? ` ${DIM}(stale)${RESET}` : ''}`] : [];

  return `${[first, second, ...third].join('\n')}\n`;
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  let input: unknown;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // Then the lines show zeros.
  }
  process.stdout.write(renderStatusline(input, process.env, Math.floor(Date.now() / 1000)));
}

// A test imports this file and starts nothing.
if (basename(process.argv[1] ?? '') === 'statusline.cjs') void main();
