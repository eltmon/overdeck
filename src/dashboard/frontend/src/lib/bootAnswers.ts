/**
 * The small statuses of the first page in two requests instead of one each (PAN-7440).
 *
 * Each of about 22 small answers has a route of its own, and each reader asked it
 * when it mounted; a moment later the two bundles brought the same answers again.
 * So the bundles leave first, and the first read of each key waits for its part. A
 * reader that mounts meanwhile joins that read. A browser without the session
 * cookie (a first visit, an expired one) is refused before the mint has answered,
 * so a refused bundle is sent once more after it. A bundle that fails, or lacks
 * a feed, fails the read of the key, and the reader then asks its own route.
 */
import { fetchWithTimeout } from './apiFetch';
import { NEEDS_YOU_FEEDS, needsYouFeedData, PAGE_STATUS_KEYS } from './watchedFeedKeys';

export interface BootAnswerQuery {
  queryKey: readonly string[];
  queryFn: () => Promise<unknown>;
  retry: false;
}

async function readFeeds(path: string, session: Promise<void>): Promise<Record<string, unknown>> {
  let res = await fetchWithTimeout(path);
  if (res.status === 401) {
    await session;
    res = await fetchWithTimeout(path);
  }
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  const body = await res.json() as { feeds?: unknown } | null;
  if (typeof body?.feeds !== 'object' || body.feeds === null) throw new Error(`GET ${path}: malformed body`);
  return body.feeds as Record<string, unknown>;
}

/** Sends both bundle reads, without waiting for `session`, and returns the reads to put into the cache. */
export function bootAnswerQueries(session: Promise<void>): BootAnswerQuery[] {
  // An older server ignores the query and answers with everything.
  const status = readFeeds('/api/page-status?small=1', session);
  const needsYou = readFeeds('/api/needs-you/feeds', session);
  const part = (bundle: Promise<Record<string, unknown>>, name: string, queryKey: readonly string[], dataOf: (body: unknown) => unknown): BootAnswerQuery => ({
    queryKey,
    queryFn: async () => {
      const feeds = await bundle;
      const data = name in feeds ? dataOf(feeds[name]) : undefined;
      if (data === undefined) throw new Error(`${name} is not in the first answers`);
      return data;
    },
    // The bundle is not sent twice; with a retry the reader would wait seconds for its own request.
    retry: false,
  });
  return [
    ...Object.entries(PAGE_STATUS_KEYS).map(([name, queryKey]) => part(status, name, queryKey, (body) => body)),
    ...Object.entries(NEEDS_YOU_FEEDS).map(([name, feed]) => part(needsYou, name, feed.queryKey, (body) => needsYouFeedData(feed, body))),
  ];
}
