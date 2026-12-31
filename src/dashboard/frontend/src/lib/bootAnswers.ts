/**
 * The small statuses of the first page in two requests instead of one each (PAN-7440).
 *
 * Each of about 22 small answers has a route of its own, and each reader asked it
 * when it mounted; a moment later the two bundles brought the same answers again.
 * So the bundles leave first, and the first read of each key waits for its part. A
 * reader that mounts meanwhile joins that read. On a first visit the bundles wait
 * for the session mint (`firstVisitSession.ts`). An expired session cookie is refused
 * before it, so a refused bundle is sent once more after it. A bundle that fails, or lacks
 * a feed, fails the read of the key, and the reader then asks its own route.
 */
import { fetchWithTimeout } from './apiFetch';
import { firstVisitSession } from './firstVisitSession';
import { markPageStatusRevision } from './pageStatusRevision';
import { NEEDS_YOU_FEEDS, needsYouFeedData, PAGE_STATUS_KEYS } from './watchedFeedKeys';

export interface BootAnswerQuery {
  queryKey: readonly string[];
  queryFn: () => Promise<unknown>;
  retry: false;
}

interface Bundle {
  revision?: unknown;
  feeds: Record<string, unknown>;
}

async function readFeeds(path: string, session: Promise<void>): Promise<Bundle> {
  await firstVisitSession();
  let res = await fetchWithTimeout(path);
  if (res.status === 401) {
    await session;
    res = await fetchWithTimeout(path);
  }
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  const body = await res.json() as { revision?: unknown; feeds?: unknown } | null;
  if (typeof body?.feeds !== 'object' || body.feeds === null) throw new Error(`GET ${path}: malformed body`);
  return { revision: body.revision, feeds: body.feeds as Record<string, unknown> };
}

/** Sends both bundle reads, which wait for `session` only on a first visit, and returns the reads to put into the cache. */
export function bootAnswerQueries(session: Promise<void>): BootAnswerQuery[] {
  // An older server ignores the query and answers with everything.
  const status = readFeeds('/api/page-status?small=1', session);
  const needsYou = readFeeds('/api/needs-you/feeds', session);
  const part = (bundle: Promise<Bundle>, name: string, queryKey: readonly string[], dataOf: (body: unknown) => unknown, ordered = false): BootAnswerQuery => ({
    queryKey,
    queryFn: async () => {
      const { revision, feeds } = await bundle;
      const data = name in feeds ? dataOf(feeds[name]) : undefined;
      if (data === undefined) throw new Error(`${name} is not in the first answers`);
      // Only the page statuses: the needs-you bundle counts its revisions apart.
      if (ordered && typeof revision === 'number') markPageStatusRevision(data, revision);
      return data;
    },
    // The bundle is not sent twice; with a retry the reader would wait seconds for its own request.
    retry: false,
  });
  return [
    ...Object.entries(PAGE_STATUS_KEYS).map(([name, queryKey]) => part(status, name, queryKey, (body) => body, true)),
    ...Object.entries(NEEDS_YOU_FEEDS).map(([name, feed]) => part(needsYou, name, feed.queryKey, (body) => needsYouFeedData(feed, body))),
  ];
}
