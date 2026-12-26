/**
 * PAN-7396: `git fetch` and `git ls-remote` through the network door, with the
 * host of the repository's own remote.
 *
 * For the reads a timer, a patrol or a page load makes. A fetch that guards a
 * decision (merge, rebase, verification) keeps calling git directly, or passes
 * `lane: 'foreground'`: it must run, and fail loudly. A remote that is a path
 * on this machine needs no door.
 */
import { execFileRead } from '../spawn-helper/client.js';
import { currentNetworkLane, defaultNetworkLane, networkCall, type NetworkLane } from './network-call.js';

interface Remote {
  host: string | null;
  /** Shared by every worktree of one repository, as its `refs/remotes` are. */
  repository: string;
}

const REMOTE_MEMORY_MS = 10 * 60_000;
const remotes = new Map<string, { at: number; remote: Promise<Remote> }>();
const fetching = new Map<string, Promise<unknown>>();

/** The host of a remote URL; null for a local path. */
export function gitRemoteHost(url: string): string | null {
  const trimmed = url.trim();
  if (/^file:/i.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return URL.canParse(trimmed) ? new URL(trimmed).hostname.toLowerCase() || null : null;
  // git@host:path. A one-letter "host" is a Windows drive.
  return /^(?:[^@/\\:]+@)?([^/\\:]{2,}):/.exec(trimmed)?.[1]?.toLowerCase() ?? null;
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileRead('git', args, { cwd, encoding: 'utf-8', timeout: 10_000 });
  return stdout.trim();
}

async function readRemote(cwd: string, name: string): Promise<Remote> {
  const [url, repository] = await Promise.all([
    gitOutput(cwd, ['remote', 'get-url', name]).catch(() => ''),
    gitOutput(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => cwd),
  ]);
  return { host: gitRemoteHost(url), repository: repository || cwd };
}

function remoteOf(cwd: string, name: string): Promise<Remote> {
  const key = `${cwd}\0${name}`;
  const known = remotes.get(key);
  if (known && Date.now() - known.at < REMOTE_MEMORY_MS) return known.remote;
  if (remotes.size > 1_000) remotes.clear();
  const remote = readRemote(cwd, name);
  remotes.set(key, { at: Date.now(), remote });
  return remote;
}

/** The remote a `fetch` or `ls-remote` names: its first argument that is no option. */
function remoteName(args: readonly string[]): string {
  return args.slice(1).find((arg) => !arg.startsWith('-')) ?? 'origin';
}

export interface GitNetworkOptions {
  lane?: NetworkLane;
  signal?: AbortSignal;
}

/**
 * Run one git network command through the door. Fetches nobody waits for are
 * shared: the same refs of the same repository are fetched once at a time.
 */
export async function throughGitDoor<T>(cwd: string, args: readonly string[], run: () => Promise<T>, options: GitNetworkOptions = {}): Promise<T> {
  const name = remoteName(args);
  const direct = gitRemoteHost(name);
  const remote = direct ? { host: direct, repository: cwd } : await remoteOf(cwd, name);
  const { host, repository } = remote;
  if (host === null) return run();
  const lane = options.lane ?? currentNetworkLane() ?? defaultNetworkLane();
  const call = () => networkCall({ host, lane, ...(options.signal ? { signal: options.signal } : {}) }, run);
  if (args[0] !== 'fetch' || lane === 'foreground') return call();
  const key = [repository, ...args].join('\0');
  const shared = fetching.get(key) as Promise<T> | undefined;
  if (shared) return shared;
  const fetched = call().finally(() => fetching.delete(key));
  fetching.set(key, fetched);
  return fetched;
}

export function resetGitNetworkForTests(): void {
  remotes.clear();
  fetching.clear();
}
