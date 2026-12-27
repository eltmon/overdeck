/**
 * PAN-6698: the endpoint family and the operation name of one GitHub call.
 *
 * GitHub's burst limits apply per endpoint family, so the ledger records the
 * family next to the pool and bucket, and an `op` string that names the call
 * without its ids: the `gh` subcommand pair (`pr view`), or the REST method
 * plus a path template (`GET repos/:o/:r/actions/runs`).
 *
 * Pure functions: no I/O, no state.
 */

import type { GitHubQuotaFamily } from '@overdeck/contracts';

/** `gh api` flags that consume the following argument. */
const GH_API_VALUE_FLAGS = new Set([
  '-H', '--header', '-f', '--raw-field', '-F', '--field', '-q', '--jq', '-t', '--template',
  '-X', '--method', '--input', '--hostname', '--cache', '-p', '--preview',
]);

/** Global `gh` flags that consume the following argument. */
const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

/** The endpoint argument of a `gh api …` invocation (`args[0]` is `api`). */
export function ghApiEndpoint(args: readonly string[]): string | undefined {
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (GH_API_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

const GITHUB_HOST = 'github.com';

/** The host in `[HOST/]OWNER/REPO` or in a link. */
function hostIn(address: string | undefined): string | undefined {
  const [, link] = /^https?:\/\/([^/]+)\//i.exec(address ?? '') ?? [];
  const parts = (address ?? '').split('/');
  return link ?? (parts.length === 3 ? parts[0] : undefined);
}

/**
 * PAN-7636: whether `gh <args>` surely asks another server than github.com, whose limits have nothing to do with it. In the order
 * of `gh`: the option for the host, the repository or the link that names one, then `GH_HOST`. One that only the folder of the
 * call names is not seen.
 */
export function asksAnotherHost(args: readonly string[], ghHost: string | undefined): boolean {
  const valueOf = (...names: string[]): string | undefined => {
    const at = args.findIndex((arg) => names.includes(arg) || names.some((name) => name.startsWith('--') && arg.startsWith(`${name}=`)));
    if (at === -1) return undefined;
    return args[at]!.includes('=') ? args[at]!.slice(args[at]!.indexOf('=') + 1) : args[at + 1];
  };
  // `gh pr view <link>`: any later link can be the text of an option.
  const link = /^https?:/i.test(args[2] ?? '') ? hostIn(args[2]) : undefined;
  const host = valueOf('--hostname') ?? (args[0] === 'api' ? undefined : hostIn(valueOf('--repo', '-R')) ?? link) ?? ghHost;
  return Boolean(host) && host!.toLowerCase().replace(/^www\./, '') !== GITHUB_HOST;
}

function ghApiMethod(args: readonly string[]): string | undefined {
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-X' || arg === '--method') return args[i + 1]?.toUpperCase();
    if (arg.startsWith('--method=')) return arg.slice('--method='.length).toUpperCase();
    if (arg.startsWith('-X') && arg.length > 2) return arg.slice(2).toUpperCase();
  }
  return undefined;
}

/** A REST path without its origin, leading slash, query string and fragment. */
function barePath(path: string): string {
  return path
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+/, '');
}

/** The endpoint family of a REST path (`repos/o/r/actions/runs`, with or without a leading slash or origin). */
export function familyForRestPath(path: string): GitHubQuotaFamily {
  const bare = `/${barePath(path)}`;
  if (bare === '/graphql') return 'graphql';
  if (bare.includes('/actions/') || bare.endsWith('/actions')) return 'actions';
  if (/\/(check-runs|check-suites|status|statuses)(\/|$)/.test(bare)) return 'checks';
  if (bare.startsWith('/search/')) return 'search';
  return 'core';
}

/** The endpoint family of a `gh` invocation. */
export function familyForGhArgs(args: readonly string[]): GitHubQuotaFamily {
  const [command] = ghCommandTokens(args);
  if (command === 'run' || command === 'workflow') return 'actions';
  if (command === 'api') {
    const endpoint = ghApiEndpoint(args.slice(args.indexOf('api')));
    return endpoint === undefined ? 'other' : familyForRestPath(endpoint);
  }
  if (command === 'search') return 'search';
  if (command === 'pr' || command === 'issue' || command === 'repo' || command === 'release') return 'graphql';
  return 'other';
}

/** The first two non-flag tokens of a `gh` invocation, skipping global flags and their values. */
function ghCommandTokens(args: readonly string[]): string[] {
  const tokens: string[] = [];
  for (let i = 0; i < args.length && tokens.length < 2; i += 1) {
    const arg = args[i]!;
    if (GH_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    tokens.push(arg);
  }
  return tokens;
}

/**
 * The REST method plus the path as a template: the query string is dropped,
 * `repos/<owner>/<repo>` becomes `repos/:o/:r`, an all-digit segment or an
 * Octokit route placeholder (`{issue_number}`) becomes `:n`, a commit sha
 * becomes `:sha`, and the code of a GitHub App manifest becomes `:code`.
 */
export function opForRestPath(method: string | undefined, path: string): string {
  const segments = barePath(path).split('/').filter((segment) => segment.length > 0);
  const templated = segments.map((segment, index) => {
    if (segments[0] === 'repos' && index === 1) return ':o';
    if (segments[0] === 'repos' && index === 2) return ':r';
    // PAN-6896: the one-time code of a new GitHub App. It must not reach the ledger.
    if (segments[0] === 'app-manifests' && index === 1) return ':code';
    if (/^\d+$/.test(segment) || /^\{[^}]+\}$/.test(segment)) return ':n';
    if (/^[0-9a-f]{7,40}$/i.test(segment) && /\d/.test(segment)) return ':sha';
    return segment;
  });
  return `${(method ?? 'GET').toUpperCase()} ${templated.join('/')}`;
}

/**
 * The operation name of a `gh` invocation: the first two non-flag tokens
 * (`pr view`, `run list`), or for `gh api` the method plus the path template.
 * `gh api graphql` is always a POST.
 */
export function opForGhArgs(args: readonly string[]): string {
  const tokens = ghCommandTokens(args);
  if (tokens[0] !== 'api') return tokens.join(' ');
  const apiArgs = args.slice(args.indexOf('api'));
  const endpoint = ghApiEndpoint(apiArgs);
  if (endpoint === undefined) return 'api';
  const method = ghApiMethod(apiArgs) ?? (barePath(endpoint) === 'graphql' ? 'POST' : 'GET');
  return opForRestPath(method, endpoint);
}
