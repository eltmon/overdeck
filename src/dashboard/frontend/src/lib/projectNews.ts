/**
 * PAN-7685: what changed in a project since the person was last there, for the project page, the switcher and both
 * Homes: the two reads, the texts, and the report that a person looked. See "What changed since you were there" in
 * `docs/DASHBOARD-ARCHITECTURE.md`.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { deriveProjectCi, redMainRow, redMainWord, type FeedRow, type ProjectCiSnapshot, type ProjectNews, type ProjectNewsBody } from '@overdeck/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';

import { fetchWithTimeout } from './apiFetch';
import { formatRelativeTime } from './formatRelativeTime';
import { hadRecentInput } from './openProjects';
import { projectCiTitle } from './projectCiTitle';
import { useProjectStars } from './projectPersonal';
import { useDashboardStore } from './store';
import { isTabVisible } from './tabVisible';

/** `gap`: something that is not known. */
export interface NewsPart {
  kind: 'reviews' | 'main' | 'merges' | 'gap';
  text: string;
  href: string | null;
  title?: string;
  /** PAN-8099: said without the colour of a failure, because nobody here can repair it. */
  isNeutral?: boolean;
}

export const PROJECT_NEWS_QUERY_KEY = ['project-news'] as const;
const NEWS_URL = '/api/registered-projects/news';

class ProjectNewsError extends Error {
  constructor(readonly status: number) {
    super(`Project news: the server answered ${status}`);
    this.name = 'ProjectNewsError';
  }
}

async function readNews(url: string, signal: AbortSignal): Promise<ProjectNewsBody> {
  const res = await fetchWithTimeout(url, { signal });
  if (!res.ok) throw new ProjectNewsError(res.status);
  const body = await res.json() as Partial<ProjectNewsBody> | null;
  if (typeof body?.asOf !== 'number' || !Array.isArray(body.projects)) throw new Error('Invalid project news response');
  return { asOf: body.asOf, projects: body.projects };
}

/** Read again when a list opens, when the tab is shown, and every 5 minutes while it is visible. */
const READING = {
  staleTime: 0,
  refetchOnWindowFocus: 'always',
  refetchInterval: 300_000,
  retry: false,
  // The server is this machine or a linked one; the browser's idea of "offline" says nothing about it.
  networkMode: 'always',
} as const;

const NO_NEWS: ReadonlyMap<string, ProjectNews> = new Map();
const indexed = ({ asOf, projects }: ProjectNewsBody) => ({ nowMs: asOf, byKey: new Map(projects.map((news) => [news.key, news])) });

/** All projects, for a list, in one request. `nowMs` is the server's time of the answer. `answered`: also after an error. */
export function useProjectNews(enabled: boolean): { byKey: ReadonlyMap<string, ProjectNews>; nowMs: number; answered: boolean } {
  const { data, isFetched } = useQuery({
    ...READING,
    queryKey: PROJECT_NEWS_QUERY_KEY,
    queryFn: ({ signal }) => readNews(NEWS_URL, signal),
    select: indexed,
    enabled,
  });
  return { ...(data ?? { byKey: NO_NEWS, nowMs: 0 }), answered: isFetched };
}

/** One project, for its page, with its pull requests. Without a key it asks nothing. `answered`: also after an error. */
export function useOneProjectNews(key: string | undefined): { news: ProjectNews | undefined; nowMs: number; answered: boolean } {
  const { data, isFetched } = useQuery({
    ...READING,
    queryKey: [...PROJECT_NEWS_QUERY_KEY, key],
    queryFn: ({ signal }) => readNews(`${NEWS_URL}?project=${encodeURIComponent(key ?? '')}`, signal),
    enabled: key !== undefined,
    // Each answer is a new object, also when it says the same: a look at it keeps the visit going.
    structuralSharing: false,
  });
  return { news: data?.projects[0], nowMs: data?.asOf ?? 0, answered: isFetched };
}

function failingMain(news: ProjectNews, record: ProjectCiSnapshot | undefined, redRows: readonly FeedRow[]): NewsPart | null {
  // Overdeck leaves it alone, because nobody works there.
  if (news.quietMain) return null;
  const ci = record && Object.keys(record.suites).length > 0 ? deriveProjectCi(record) : null;
  const text = record?.lastKnown ? `${record.branch} was failing before the restart` : `${record?.branch ?? 'main'} is failing`;
  // The patrol leaves a project of others alone (PAN-8099), so an entry of it is from before.
  const repositories = news.ofOthers ? [] : record ? [record.repo] : news.repositories;
  for (const repository of repositories) {
    const row = redMainRow(redRows, repository);
    if (row && redMainWord([row], repository)) return { kind: 'main', text, href: row.link ?? `https://github.com/${repository}/actions`, title: row.message };
  }
  return record && ci?.state === 'failure' ? { kind: 'main', text, href: ci.href, title: projectCiTitle(record, ci) } : null;
}

/** The part about a failing default branch, by the rule of the CI word on the project page. Reads the store once for all projects. */
export function useFailingMains(): (news: ProjectNews) => NewsPart | null {
  const records = useDashboardStore((state) => state.ciByProjectKey);
  const redRows = useDashboardStore(useShallow((state) => Object.values(state.activityFeedByKey).filter((row) => row.key.startsWith('entry:red-main:'))));
  return (news) => failingMain(news, records[news.key], redRows);
}

/**
 * PAN-8099: whether to say less about a project: the user cannot push to it, and it has no star. The stars are asked
 * for only when `anyOfOthers`; until they are here, none has one.
 */
export function useQuietNews(anyOfOthers: boolean): (news: ProjectNews | undefined) => boolean {
  const stars = useProjectStars(anyOfOthers);
  return (news) => news?.ofOthers === true && !stars.has(news.key);
}

/** Whose repositories they are, for the page of a project that the lists say little about. */
function ownerPart({ repositories }: ProjectNews): NewsPart {
  const owners = [...new Set(repositories.map((repository) => repository.split('/')[0]!))];
  const only = repositories.length === 1 ? repositories[0]! : null;
  return {
    kind: 'gap',
    text: `${only ? 'Repository' : 'Repositories'} of ${owners.join(', ')}`,
    href: only && `https://github.com/${only}`,
    title: 'You cannot push here, so the lists show only pull requests to review. Star the project to see all its news there.',
  };
}

const counted = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;
const day = (ms: number): string => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** `3h ago`, `yesterday`, `on Dec 3`. */
function when(ms: number, nowMs: number): string {
  const text = formatRelativeTime(new Date(ms), new Date(nowMs));
  return /^[A-Z]/.test(text) ? `on ${text}` : text;
}

/** What is said about the merges; null when a list says nothing about them. */
function mergesPart({ repositories, since, merges, unread }: ProjectNews, nowMs: number, onPage: boolean): NewsPart | null {
  const said = (kind: NewsPart['kind'], page: string, list: string | null): NewsPart | null => {
    const text = onPage ? page : list;
    return text === null ? null : { kind, text, href: null };
  };
  if (repositories.length === 0) return said('gap', 'Merges are only known for GitHub repositories', null);
  if (!since || !merges) return said('merges', 'Your first visit. Next time this line says what merged since.', null);
  if (unread.length === repositories.length) return said('gap', 'Merges and pull requests are not known', 'merges and pull requests not known');
  const { count, atLeast, knownFromMs, href } = merges;
  const visit = `since you were here ${when(since.lookedAtMs, nowMs)}`;
  if (count > 0) {
    return {
      kind: 'merges',
      text: `${atLeast ? 'at least ' : ''}${counted(count, 'merge')} ${onPage ? visit : 'since you were here'}`,
      href,
      ...(atLeast ? { title: 'What Overdeck knows does not reach back to your last visit, so there can be more.' } : {}),
    };
  }
  if (!atLeast) return said('merges', `Nothing merged ${visit}`, null);
  if (knownFromMs !== null) return said('gap', `No merges since ${day(knownFromMs)}, earlier ones are not known`, `merges before ${day(knownFromMs)} not known`);
  return said('gap', `Merges ${visit} are not known`, 'merges not known');
}

/**
 * The parts of a project's news, in the order in which they are shown. A list starts with the most urgent, because its
 * end is cut off, and leaves out what is quiet; the project page starts with the merges and says that too.
 * `isQuiet` (`useQuietNews`): a list says only who asks for a review, and the page says first whose the project is.
 */
export function newsParts(news: ProjectNews, main: NewsPart | null, nowMs: number, place: 'list' | 'page', isQuiet = false): NewsPart[] {
  const { repositories, since, reviews, unread } = news;
  const onPage = place === 'page';
  const merges = mergesPart(news, nowMs, onPage);
  const waiting: NewsPart | null = reviews.count === 0 ? null : {
    kind: 'reviews',
    text: `${counted(reviews.count, 'pull request')} to review`,
    href: reviews.href,
    title: 'GitHub waits for a review. Overdeck does not know from whom.',
  };
  if (isQuiet && !onPage) return waiting ? [waiting] : [];
  const gaps: NewsPart[] = [];
  // A list says nothing about the gaps of a project that the person never looked at.
  if (onPage || since) {
    const names = unread.join(', ');
    if (unread.length > 0 && unread.length < repositories.length) {
      gaps.push({ kind: 'gap', text: `${unread.length} of ${repositories.length} repositories ${unread.length === 1 ? 'is' : 'are'} not known`, href: null, title: names });
    } else if (unread.length > 0 && !since) {
      gaps.push({ kind: 'gap', text: 'Merges and pull requests are not known', href: null, title: names });
    }
  }
  const parts = !onPage ? [waiting, main, merges]
    : isQuiet ? [ownerPart(news), merges, main && { ...main, isNeutral: true }, waiting]
    : [merges, main, waiting];
  return [...parts, ...gaps].filter((part): part is NewsPart => part !== null);
}

/** For a list: what it says about each project, by registry key. */
export function useListNews(enabled: boolean): (key: string) => NewsPart[] {
  const { byKey, nowMs } = useProjectNews(enabled);
  const failingMain = useFailingMains();
  const isQuiet = useQuietNews([...byKey.values()].some((news) => news.ofOthers));
  return (key) => {
    const news = byKey.get(key);
    return news ? newsParts(news, failingMain(news), nowMs, 'list', isQuiet(news)) : [];
  };
}

async function sendLook({ key, seenToMs }: ProjectNews): Promise<void> {
  const res = await fetchWithTimeout(`${NEWS_URL}/seen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, seenToMs }),
  });
  if (!res.ok) throw new ProjectNewsError(res.status);
}

/**
 * Tells the server that a person looked at the project page. That needs all of these: the line `root` has its answer and
 * is on the screen, the document is visible, and there is input now or at most 5 s before the line appeared. Each answer
 * is sent once, with the time up to which it was complete, so nothing is marked that was not shown.
 */
export function useReportLook(root: RefObject<HTMLElement | null>, news: ProjectNews | undefined): void {
  const queryClient = useQueryClient();
  const sent = useRef<ProjectNews | null>(null);
  /** This page may not report, or the server is older: asking again changes nothing. */
  const refused = useRef(false);

  useEffect(() => {
    const element = root.current;
    if (!element || !news) return;
    let shown = typeof IntersectionObserver === 'undefined';
    const look = () => {
      if (!shown || !isTabVisible() || refused.current || sent.current === news) return;
      sent.current = news;
      sendLook(news).then(
        // The lists count from this look. The page keeps its news for the whole visit.
        () => queryClient.invalidateQueries({ queryKey: PROJECT_NEWS_QUERY_KEY, exact: true }),
        (error: unknown) => {
          refused.current = error instanceof ProjectNewsError && [401, 403, 404].includes(error.status);
          // The next input tries again.
          if (sent.current === news) sent.current = null;
        },
      );
    };
    const appeared = () => { if (hadRecentInput(Date.now())) look(); };
    // The deck keeps its hidden tabs mounted.
    const observer = shown ? null : new IntersectionObserver((entries) => {
      shown = entries.at(-1)?.isIntersecting === true;
      appeared();
    });
    observer?.observe(element);
    appeared();
    const options = { capture: true, passive: true };
    const inputs = ['pointerdown', 'keydown', 'wheel'] as const;
    for (const input of inputs) window.addEventListener(input, look, options);
    document.addEventListener('visibilitychange', appeared);
    return () => {
      observer?.disconnect();
      for (const input of inputs) window.removeEventListener(input, look, options);
      document.removeEventListener('visibilitychange', appeared);
    };
  }, [news, queryClient, root]);
}
