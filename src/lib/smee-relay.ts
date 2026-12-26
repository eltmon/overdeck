/**
 * The webhook relay child of `smee.ts` (PAN-7396).
 *
 * smee-client's own command ends when smee.io cannot be reached at its start or
 * answers with an error page, and asks every 3 s while the network is away. This
 * runs the same client with a fetch that waits longer after each failure and
 * never lets the client give up.
 *
 *   node dist/smee-relay.js <path to smee-client/bin/smee.js> --url <channel> --target <webhook url>
 *
 * The path stays in the arguments because every search for a running relay looks for it.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const RELAY_RETRY_BASE_MS = 3_000;
/** The network is back for at most this long before webhooks flow again. */
export const RELAY_RETRY_MAX_MS = 120_000;
/** A connection that ended sooner than this counts as another failure, so a flapping host is not asked in a loop. */
export const RELAY_STABLE_MS = 60_000;

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface RelayFetchDeps {
  readonly fetch: Fetch;
  readonly now?: () => number;
  readonly random?: () => number;
}

export function relayRetryDelayMs(failures: number, random: () => number = Math.random): number {
  if (failures <= 0) return 0;
  return Math.round(Math.min(RELAY_RETRY_MAX_MS, RELAY_RETRY_BASE_MS * 2 ** Math.min(failures, 10)) * (0.75 + random() * 0.25));
}

function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The fetch the smee client gets. Webhooks it forwards (POST) pass unchanged. */
export function createRelayFetch(deps: RelayFetchDeps): Fetch {
  const now = deps.now ?? Date.now;
  let failures = 0;
  let connectedAt: number | null = null;
  return async (url, init) => {
    if (init?.method === 'POST') return deps.fetch(url, init);
    if (connectedAt !== null) {
      failures = now() - connectedAt >= RELAY_STABLE_MS ? 0 : failures + 1;
      connectedAt = null;
    }
    if (failures > 0) await pause(relayRetryDelayMs(failures, deps.random), init?.signal);
    try {
      const response = await deps.fetch(url, init);
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        void response.body?.cancel().catch(() => undefined);
        // Thrown, because the client closes for good on such an answer; a hotspot's sign-in page is one.
        throw new Error(`${new URL(String(url)).host} answered HTTP ${response.status} without an event stream`);
      }
      connectedAt = now();
      return response;
    } catch (error) {
      failures += 1;
      throw error;
    }
  };
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { url: { type: 'string' }, target: { type: 'string' } }, allowPositionals: true });
  const smeeBin = positionals[0];
  if (!smeeBin || !values.url || !values.target) throw new Error('usage: smee-relay <smee.js> --url <channel> --target <url>');
  // The client hands its own undici's proxy agent along, so the request must go out through the same undici.
  const requireFromSmee = createRequire(smeeBin);
  const { fetch } = requireFromSmee('undici') as { fetch: Fetch };
  const { SmeeClient } = await import(pathToFileURL(requireFromSmee.resolve('../index.js')).href) as typeof import('smee-client');
  const client = new SmeeClient({
    source: values.url,
    target: values.target,
    fetch: createRelayFetch({ fetch }),
    logger: {
      info: (message: unknown) => console.log(message),
      error: (...parts: unknown[]) => console.error(...parts.map((part) => (part as { message?: string })?.message ?? part)),
    },
  });
  // Rejects when the first try fails; the client keeps trying all the same.
  await client.start().catch(() => undefined);
}

if (process.argv[1]?.endsWith('smee-relay.js')) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error('[smee-relay]', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
