/**
 * `gh api` reads without a `gh` process, for the dashboard server (PAN-5972).
 *
 * Starting a child blocks the server's main thread, and it asks GitHub about twenty plain questions a minute.
 * This sends the same request with the same token (`gh auth token`), so the ledger, the pause gate and the
 * limit it spends stay as they are: `runGh` does all of that around the exec it is given. An answer is the
 * text `gh` prints; a refusal is an error shaped like the exec's (`code`, `stderr`, `stdout`), which
 * `classifyGitHubRefusal` and the callers read.
 *
 * Only these forms are taken: a GET of `repos/…` or `rate_limit` with no option but `-H Accept: …`,
 * `--hostname github.com` and `--paginate --slurp`, and `graphql` with `-f name=value` fields. For any other
 * form, without a time limit or a token, behind a proxy, or for a certificate only `gh` trusts, `gh` runs as before.
 * When the connection fails, `gh` would fail the same way: the failure is thrown, shaped like the exec's (PAN-7396 FR-2).
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { isCertificateFailure } from '../network/failure.js';
import { withRequestLimit } from '../time-limit.js';
import { GITHUB_API_HOST, gitHubFetch, gitHubNetworkCall } from './github-door.js';
import { forgetGhUserToken, getGhUserToken } from './user-token.js';

const ORIGIN = 'https://api.github.com';
const PAGES_MAX = 100;
/** `gh` takes its host, token or connection from these; this module does not. */
const GH_ENVIRONMENT = ['GH_HOST', 'GH_REPO', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

export interface GhApiRequest {
  path: string;
  accept: string;
  allPages: boolean;
  /** The body of a GraphQL query; a GET has none. */
  body?: string;
}

/** The request `gh <args>` would send, or null when `gh` itself must run. */
export function parseGhApiRead(args: readonly string[]): GhApiRequest | null {
  if (args[0] !== 'api') return null;
  let endpoint: string | null = null;
  const fields: Array<[name: string, value: string]> = [];
  let accept = '*/*';
  let paginate = false;
  let slurp = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--paginate') { paginate = true; continue; }
    if (arg === '--slurp') { slurp = true; continue; }
    if (!arg.startsWith('-')) {
      if (endpoint !== null) return null;
      endpoint = arg;
      continue;
    }
    const value = args[++i] ?? '';
    const field = /^([A-Za-z]\w*)=([\s\S]*)$/.exec(value);
    const acceptHeader = /^Accept:\s*(\S.*)$/i.exec(value);
    if (arg === '-f' && field) fields.push([field[1]!, field[2]!]);
    else if (arg === '-H' && acceptHeader) accept = acceptHeader[1]!;
    else if (arg !== '--hostname' || value !== 'github.com') return null;
  }
  if (endpoint === null) return null;
  const graphql = endpoint === 'graphql';
  if (!graphql && (fields.length > 0 || !/^(?:repos\/[^{}]+|rate_limit)$/.test(endpoint))) return null;
  if (paginate !== slurp || (graphql && paginate)) return null;
  if (!graphql) return { path: endpoint, accept, allPages: paginate };
  const { query = '', ...variables } = Object.fromEntries(fields);
  // A mutation is not a read: it must never be sent twice.
  if (!/^\s*(?:query\b|\{)/.test(query)) return null;
  return { path: 'graphql', accept, allPages: false, body: JSON.stringify({ query, variables }) };
}

/** What `execFile` rejects with when `gh` exits 1. */
function ghFailure(stderr: string, stdout: string): Error {
  return Object.assign(new Error(`Command failed: gh api\n${stderr}`), { code: 1, killed: false, stderr, stdout });
}

function nextPage(response: Response): string | null {
  const target = /<([^>]+)>\s*;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
  return target?.startsWith(`${ORIGIN}/`) ? target : null;
}

/** The text `gh` prints for a failed answer: `gh: <message> (HTTP <status>)`. */
function messageOf(text: string): string {
  try {
    const { message } = JSON.parse(text) as { message?: unknown };
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

export interface GhApiFetchDeps {
  fetchImpl?: typeof fetch;
  userToken?: () => Promise<string | null>;
}

/** What `execFile` rejects with when it kills `gh` at its `timeout`. */
const timedOut = () => Object.assign(new Error('Command failed: gh api (timed out)'), { code: null, killed: true, signal: 'SIGTERM', stderr: '', stdout: '' });

/** What `execFile` rejects with when `gh` prints more than its `maxBuffer`. */
class TooLongError extends RangeError {
  readonly code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  readonly stderr = '';
  readonly stdout = '';
  constructor() {
    super('stdout maxBuffer length exceeded');
  }
}

/** The body as text. Stops reading, and throws `TooLongError`, past `maxBytes`. */
async function readText(response: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    bytes += part.value.byteLength;
    if (bytes > maxBytes) {
      void reader!.cancel().catch(() => undefined);
      throw new TooLongError();
    }
    chunks.push(part.value);
  }
  return { text: Buffer.concat(chunks).toString('utf-8'), bytes };
}

/** What `execFile` rejects with when `gh` cannot connect. */
function noConnection(cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const stderr = `error connecting to ${GITHUB_API_HOST}: ${reason}\n`;
  return Object.assign(new Error(`Command failed: gh api\n${stderr}`, { cause }), { code: 1, killed: false, stderr, stdout: '' });
}

interface Page { response: Response; text: string; bytes: number }

/** One page in one slot, or null when only `gh` can ask. */
function sendPage(request: GhApiRequest, url: string, token: string, limits: { timeout: number; maxBuffer: number; caller: GitHubQuotaCaller }, fetchImpl: typeof fetch): Promise<Page | null> {
  const { body } = request;
  return gitHubNetworkCall({ caller: limits.caller, write: false, waitLimitMs: limits.timeout }, () => withRequestLimit('gh api', limits.timeout, async (signal) => {
    try {
      const response = await gitHubFetch(fetchImpl, url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`, Accept: request.accept, 'User-Agent': 'overdeck',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
        },
        ...(body === undefined ? {} : { body }),
        signal,
      });
      return { response, ...await readText(response, limits.maxBuffer) };
    } catch (error) {
      if (error instanceof TooLongError) throw error;
      // `gh` reads the system's own certificates; Node does not.
      if (isCertificateFailure(error)) return null;
      throw noConnection(error);
    }
  }, timedOut));
}

/** The answer's text, or null when `gh` must ask. Both limits cover every page; the wait for a slot is not counted. */
async function send(request: GhApiRequest, token: string, limits: { timeout: number; maxBuffer: number; caller: GitHubQuotaCaller; onHeaders?: (headers: Headers) => void }, fetchImpl: typeof fetch): Promise<string | null> {
  const pages: string[] = [];
  let bytesLeft = limits.maxBuffer;
  let timeLeft = limits.timeout;
  let startedAt = 0;
  const timedFetch = ((...args: Parameters<typeof fetch>) => {
    startedAt = Date.now();
    return fetchImpl(...args);
  }) as typeof fetch;
  let url: string | null = `${ORIGIN}/${request.path}`;
  while (url !== null) {
    if (timeLeft <= 0) throw timedOut();
    const page: Page | null = await sendPage(request, url, token, { ...limits, timeout: timeLeft, maxBuffer: bytesLeft }, timedFetch);
    if (page === null) return null;
    const { response, text } = page;
    limits.onHeaders?.(response.headers);
    bytesLeft -= page.bytes;
    timeLeft -= Date.now() - startedAt;
    if (!response.ok) {
      if (response.status === 401) forgetGhUserToken();
      throw ghFailure(`gh: ${messageOf(text)} (HTTP ${response.status})\n`, text);
    }
    pages.push(text);
    url = request.allPages ? nextPage(response) : null;
    if (url !== null && pages.length >= PAGES_MAX) return null;
  }
  if (request.allPages) return `[${pages.join(',')}]`;
  const text = pages[0]!;
  if (request.body !== undefined) {
    // GraphQL answers 200 with its errors in the body; `gh` prints the body, then exits 1.
    const { errors } = JSON.parse(text) as { errors?: Array<{ message?: string }> };
    if (errors?.length) throw ghFailure(errors.map((error) => `gh: ${error.message ?? ''}\n`).join(''), text);
  }
  return text;
}

/**
 * The stdout of `gh <args>` without starting it, or null when `gh` must run. `timeout` and `maxBuffer` as for `execFile`.
 * Each page takes its turn in `networkCall`, in the lane of `caller`. `onHeaders` gets what `gh` would not show: each answer's headers.
 */
export async function fetchGhApi(
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; caller: GitHubQuotaCaller; onHeaders?: (headers: Headers) => void },
  deps: GhApiFetchDeps = {},
): Promise<string | null> {
  const request = parseGhApiRead(args);
  if (!request || options.timeout <= 0 || GH_ENVIRONMENT.some((name) => process.env[name])) return null;
  const token = await (deps.userToken ?? getGhUserToken)();
  if (token === null) return null;
  return send(request, token, options, deps.fetchImpl ?? fetch);
}
