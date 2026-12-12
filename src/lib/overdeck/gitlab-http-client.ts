/**
 * Direct GitLab REST v4 reads over `fetch` (PAN-6442 FR-16, NFR-4).
 *
 * Each `glab` read spawns a process; this client answers the same reads with one
 * keep-alive HTTPS request. It goes direct only when it can bind a token to the
 * exact host the request targets, and otherwise returns `{ used: false }` so the
 * caller runs its existing `glab` path:
 *
 * - Token precedence: `GITLAB_TOKEN`, then `GL_TOKEN`, sent only to the env host
 *   (`GITLAB_HOST`, else the glab default `host`, else `gitlab.com`); then the glab
 *   config `hosts[host].token`.
 * - Only `https://<host>/api/v4/`. A host entry whose `api_host` differs from the
 *   host, whose `api_protocol` is not https, or that sets custom headers or TLS
 *   material is left to `glab`, as is any process with an HTTPS proxy configured,
 *   and any process with `GL_HOST`, `GITLAB_URI` or a URL-form `GITLAB_HOST` (glab
 *   honors those, so the host we would pick might not be the one glab uses).
 * - The built URL must be https on the bound host; redirects are not followed.
 * - 401 drops the cached config (glab refreshes an expired OAuth token when it
 *   runs) and falls back. A transport failure falls back and skips direct reads
 *   to that host for 60 s. Any other non-2xx throws `GitLab API <status> <text>`
 *   without the response body, so a token or body never reaches a log.
 */
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { parse } from 'yaml';

const execFileAsync = promisify(execFile);

const REQUEST_TIMEOUT_MS = 20_000;
const TRANSPORT_BACKOFF_MS = 60_000;
const REPO_TARGET_FAILURE_TTL_MS = 60_000;
const DEFAULT_HOST = 'gitlab.com';
const TLS_OR_HEADER_KEYS = ['ca_cert', 'client_cert', 'client_key', 'skip_tls_verify'] as const;

export interface GlabHostEntry {
  token: string | null;
  apiHost: string;
  apiProtocol: string;
  /** Custom headers or TLS material that plain fetch would not apply; glab must handle this host. */
  requiresGlab: boolean;
}

export interface GlabHostConfig {
  defaultHost: string | null;
  hosts: Record<string, GlabHostEntry>;
}

export type DirectResult<T> = { used: true; data: T } | { used: false };

type GitLabTarget = { host: string; projectPath: string };

let configCache: { path: string; mtimeMs: number; config: GlabHostConfig } | null = null;
const transportBackoffUntil = new Map<string, number>();
const repoTargets = new Map<string, { target: GitLabTarget | null; expiresAt: number }>();

const EMPTY_CONFIG: GlabHostConfig = { defaultHost: null, hosts: {} };

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function envValue(name: string): string | null {
  return nonEmptyString(process.env[name]);
}

function glabConfigPath(): string {
  const dir = envValue('GLAB_CONFIG_DIR');
  if (dir) return join(dir, 'config.yml');
  const xdg = envValue('XDG_CONFIG_HOME');
  return join(xdg ?? join(homedir(), '.config'), 'glab-cli', 'config.yml');
}

function hasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return nonEmptyString(value) !== null;
}

function parseHostEntry(host: string, raw: unknown): GlabHostEntry {
  const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const requiresGlab = hasEntries(entry['custom_headers'])
    || TLS_OR_HEADER_KEYS.some((key) => entry[key] !== undefined && entry[key] !== null && entry[key] !== false && entry[key] !== '');
  return {
    token: nonEmptyString(entry['token']),
    apiHost: (nonEmptyString(entry['api_host']) ?? host).toLowerCase(),
    apiProtocol: (nonEmptyString(entry['api_protocol']) ?? 'https').toLowerCase(),
    requiresGlab,
  };
}

/** The glab CLI config (hosts, tokens, default host), cached by (path, mtimeMs). A missing or unparsable file has no tokens. */
export function readGlabHostConfig(): GlabHostConfig {
  const path = glabConfigPath();
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return EMPTY_CONFIG;
  }
  if (configCache?.path === path && configCache.mtimeMs === mtimeMs) return configCache.config;

  let config = EMPTY_CONFIG;
  try {
    const parsed = parse(readFileSync(path, 'utf8'), { logLevel: 'silent' }) as Record<string, unknown> | null;
    const rawHosts = parsed?.['hosts'] && typeof parsed['hosts'] === 'object' ? parsed['hosts'] as Record<string, unknown> : {};
    const hosts: Record<string, GlabHostEntry> = {};
    for (const [host, raw] of Object.entries(rawHosts)) hosts[host.toLowerCase()] = parseHostEntry(host.toLowerCase(), raw);
    config = { defaultHost: nonEmptyString(parsed?.['host'])?.toLowerCase() ?? null, hosts };
  } catch {
    config = EMPTY_CONFIG;
  }
  configCache = { path, mtimeMs, config };
  return config;
}

/**
 * The host glab itself would use when nothing else names one, or null when the
 * environment selects a host in a way this client does not mirror (GL_HOST,
 * GITLAB_URI, or a URL-form GITLAB_HOST): glab then handles the call.
 */
function envSelectedHost(config: GlabHostConfig): string | null {
  if (envValue('GL_HOST') || envValue('GITLAB_URI')) return null;
  const gitlabHost = envValue('GITLAB_HOST');
  if (gitlabHost) return /^[a-z0-9.-]+(?::\d+)?$/i.test(gitlabHost) ? gitlabHost.toLowerCase() : null;
  return config.defaultHost ?? DEFAULT_HOST;
}

/** The https API base and token bound to `host`, or null when this client must not go direct. */
export function resolveGitLabAuth(host: string): { baseUrl: string; token: string } | null {
  const target = host.toLowerCase();
  if (envValue('HTTPS_PROXY') || envValue('https_proxy')) return null;
  const config = readGlabHostConfig();
  const envHost = envSelectedHost(config);
  if (envHost === null) return null;
  const entry = config.hosts[target];
  if (entry && (entry.apiHost !== target || entry.apiProtocol !== 'https' || entry.requiresGlab)) return null;

  const envToken = envValue('GITLAB_TOKEN') ?? envValue('GL_TOKEN');
  const token = envToken && target === envHost ? envToken : entry?.token ?? null;
  if (!token) return null;
  return { baseUrl: `https://${target}/api/v4/`, token };
}

/** Parse `git@host:path(.git)`, `ssh://git@host[:port]/path(.git)` and `https://host/path(.git)`. */
export function parseGitLabRemoteUrl(url: string): GitLabTarget | null {
  const trimmed = url.trim();
  const scp = trimmed.match(/^[^@\s/]+@([^:/\s]+):(?!\/)(.+)$/);
  let host: string;
  let rawPath: string;
  if (scp) {
    host = scp[1]!;
    rawPath = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol === 'ssh:') host = parsed.hostname; // the SSH port is not the API port
    else if (parsed.protocol === 'https:' || parsed.protocol === 'http:') host = parsed.host;
    else return null;
    rawPath = decodeURIComponent(parsed.pathname);
  }
  const projectPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  if (!host || !projectPath.includes('/')) return null;
  return { host: host.toLowerCase(), projectPath };
}

/** The GitLab host and project of `repoDir`'s origin remote; positives cached per process, failures for 60 s. */
export async function resolveGitLabRepoTarget(repoDir: string): Promise<GitLabTarget | null> {
  const cached = repoTargets.get(repoDir);
  if (cached && cached.expiresAt > Date.now()) return cached.target;
  let target: GitLabTarget | null = null;
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: repoDir, encoding: 'utf-8', timeout: 5_000,
    });
    target = parseGitLabRemoteUrl(stdout);
  } catch {
    target = null;
  }
  repoTargets.set(repoDir, { target, expiresAt: target ? Number.POSITIVE_INFINITY : Date.now() + REPO_TARGET_FAILURE_TTL_MS });
  return target;
}

async function requestDirect<T>(
  host: string,
  projectPath: string,
  path: (encodedProject: string) => string,
): Promise<DirectResult<T>> {
  const auth = resolveGitLabAuth(host);
  if (!auth) return { used: false };
  const boundHost = host.toLowerCase();
  if ((transportBackoffUntil.get(boundHost) ?? 0) > Date.now()) return { used: false };

  let url: URL;
  try {
    url = new URL(auth.baseUrl + path(encodeURIComponent(projectPath)));
  } catch {
    return { used: false };
  }
  // The token goes only to the host it is bound to, over https.
  if (url.protocol !== 'https:' || url.host.toLowerCase() !== boundHost) return { used: false };

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    transportBackoffUntil.set(boundHost, Date.now() + TRANSPORT_BACKOFF_MS);
    return { used: false };
  }
  if (res.status === 401) {
    configCache = null;
    return { used: false };
  }
  // A redirect (a moved project) is left to glab rather than followed with the token.
  if (res.status >= 300 && res.status < 400) return { used: false };
  if (!res.ok) throw new Error(`GitLab API ${res.status} ${res.statusText}`);
  return { used: true, data: await res.json() as T };
}

/** A read on `repoDir`'s origin project (MR listings). */
export async function tryGitLabRepoApi<T>(
  repoDir: string,
  path: (encodedProject: string) => string,
): Promise<DirectResult<T>> {
  const target = await resolveGitLabRepoTarget(repoDir);
  if (!target) return { used: false };
  return requestDirect<T>(target.host, target.projectPath, path);
}

/** A read on a `group/repo` slug, on the host `glab -R <slug>` would use. */
export async function tryGitLabSlugApi<T>(
  slug: string,
  path: (encodedProject: string) => string,
): Promise<DirectResult<T>> {
  const host = envSelectedHost(readGlabHostConfig());
  if (!host) return { used: false };
  return requestDirect<T>(host, slug, path);
}

export function _resetGitLabHttpClientForTests(): void {
  configCache = null;
  transportBackoffUntil.clear();
  repoTargets.clear();
}
