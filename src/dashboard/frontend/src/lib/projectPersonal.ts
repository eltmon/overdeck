/**
 * PAN-7679, PAN-7684: the operator's starred, last used, tagged and sleeping
 * projects, by registry key, and their saved filters
 * (`GET /api/registered-projects/personal`). Another tab's change shows when
 * this page is shown again and when a list opens; nothing polls.
 */
import type { ProjectChange, ProjectFilter, SavedProjectFilter } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { fetchWithTimeout } from './apiFetch';
import { readFreshnessNow } from './projectFreshness';
import { fetchRegisteredProjects } from './registeredProjects';

export interface ProjectPersonalBody {
  stars: string[];
  /** Registry key → server time of the last use, in ms. */
  lastUsed: Record<string, number>;
  /** Projects that a visible page names. */
  open: string[];
  /** Registry key → server time since when it is asleep, in ms. */
  asleep: Record<string, number>;
  tags: Record<string, string[]>;
  filters: SavedProjectFilter[];
}

export const PROJECT_PERSONAL_QUERY_KEY = ['project-personal'] as const;
/** One key and one scope for every save, so that they go out one after another and the last answer holds them all. */
const SAVE_MUTATION_KEY = ['project-personal-save'] as const;

const NOTHING: ProjectPersonalBody = { stars: [], lastUsed: {}, open: [], asleep: {}, tags: {}, filters: [] };

export class ProjectPersonalError extends Error {
  constructor(readonly status: number) {
    super(`Stars and last use: the server answered ${status}`);
    this.name = 'ProjectPersonalError';
  }
}

/** Not signed in, not allowed, or an older server: no star can be saved here. */
export function isPersonalRefusal(error: unknown): boolean {
  return error instanceof ProjectPersonalError && [401, 403, 404].includes(error.status);
}

export async function readProjectPersonalBody(res: Response): Promise<ProjectPersonalBody> {
  if (!res.ok) throw new ProjectPersonalError(res.status);
  const body = await res.json() as Partial<ProjectPersonalBody> | null;
  if (!Array.isArray(body?.stars) || !body.lastUsed || !Array.isArray(body.open)) throw new Error('Invalid stars and last use response');
  return {
    stars: body.stars,
    lastUsed: body.lastUsed,
    open: body.open,
    // A phone app can be newer than its server, which then answers without these.
    asleep: body.asleep ?? {},
    tags: body.tags ?? {},
    filters: body.filters ?? [],
  };
}

function savesUnderWay(queryClient: QueryClient): number {
  return queryClient.isMutating({ mutationKey: SAVE_MUTATION_KEY });
}

function store(queryClient: QueryClient, body: ProjectPersonalBody): void {
  // A read that is running can carry the older state.
  void queryClient.cancelQueries({ queryKey: PROJECT_PERSONAL_QUERY_KEY });
  queryClient.setQueryData(PROJECT_PERSONAL_QUERY_KEY, body);
}

/** Takes the answer of another request. While something is being saved, that answer can be older, so it is ignored. */
export function applyProjectPersonal(queryClient: QueryClient, body: ProjectPersonalBody): void {
  if (savesUnderWay(queryClient) === 0) store(queryClient, body);
}

export interface ProjectPersonal {
  stars: ReadonlySet<string>;
  lastUsed: Readonly<Record<string, number>>;
  asleep: Readonly<Record<string, number>>;
  tags: Readonly<Record<string, readonly string[]>>;
  filters: readonly SavedProjectFilter[];
  /** The first read answered or failed. */
  settled: boolean;
  /** False for a row that is not a registered project, and for every row when the server refuses this page. */
  canStar: (key: string) => boolean;
}

/** The one read behind both hooks below, so that they share its answer. */
const PERSONAL_READ = {
  queryKey: PROJECT_PERSONAL_QUERY_KEY,
  queryFn: async ({ client, signal }: { client: QueryClient; signal: AbortSignal }) => {
    const body = await readProjectPersonalBody(await fetchWithTimeout('/api/registered-projects/personal', { signal }));
    // As in applyProjectPersonal: what is being saved is newer than this answer.
    return savesUnderWay(client) > 0 ? client.getQueryData<ProjectPersonalBody>(PROJECT_PERSONAL_QUERY_KEY) ?? body : body;
  },
  staleTime: 0,
  refetchOnWindowFocus: 'always',
  retry: false,
  // The server is this machine or a linked one; the browser's idea of "offline" says nothing about it.
  networkMode: 'always',
} as const;

/** PAN-8099: the starred projects alone. Empty until the server answered. */
export function useProjectStars(enabled: boolean): ReadonlySet<string> {
  const { data } = useQuery({ ...PERSONAL_READ, enabled });
  return new Set(data?.stars);
}

/** `hasProjects` false: there is nothing to star or to order, so the server is not asked, also at the start of an empty dashboard. */
export function useProjectPersonal(hasProjects: boolean): ProjectPersonal {
  const { data, error, isPending } = useQuery({ ...PERSONAL_READ, enabled: hasProjects });
  const { data: registered } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const { stars, lastUsed, asleep, tags, filters } = { ...NOTHING, ...data };
  const registeredKeys = new Set((registered ?? []).map((project) => project.key));
  const available = !isPending && !isPersonalRefusal(error);
  return {
    stars: new Set(stars),
    lastUsed,
    asleep,
    tags,
    filters,
    settled: !isPending,
    canStar: (key) => available && registeredKeys.has(key),
  };
}

interface StarChange {
  key: string;
  starred: boolean;
}

function withStar(body: ProjectPersonalBody, { key, starred }: StarChange): ProjectPersonalBody {
  const others = body.stars.filter((star) => star !== key);
  return { ...body, stars: starred ? [...others, key] : others };
}

/** Stars or unstars a project: at once on the page, then on the server. A failed save puts the star back and says so. */
export function useToggleProjectStar(): (key: string, starred: boolean) => void {
  const queryClient = useQueryClient();
  const current = () => queryClient.getQueryData<ProjectPersonalBody>(PROJECT_PERSONAL_QUERY_KEY) ?? NOTHING;
  const { mutate } = useMutation({
    mutationKey: SAVE_MUTATION_KEY,
    // One after another, so the last answer holds every star.
    scope: { id: SAVE_MUTATION_KEY[0] },
    retry: false,
    networkMode: 'always',
    mutationFn: async (change: StarChange) => readProjectPersonalBody(await fetchWithTimeout('/api/registered-projects/personal/star', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    })),
    onMutate: (change) => {
      const before = current();
      store(queryClient, withStar(before, change));
      return { starred: before.stars.includes(change.key) };
    },
    onSuccess: (body) => {
      // This save still counts. Another one waits: its star is not in this answer.
      if (savesUnderWay(queryClient) === 1) store(queryClient, body);
    },
    onError: (_error, { key }, before) => {
      if (before) store(queryClient, withStar(current(), { key, starred: before.starred }));
      // The star before can itself be one that was not saved, after two quick clicks. The server knows.
      if (savesUnderWay(queryClient) === 1) void queryClient.invalidateQueries({ queryKey: PROJECT_PERSONAL_QUERY_KEY });
      toast.error('Could not save the star.');
    },
  });
  return (key, starred) => mutate({ key, starred });
}

export type FilterChange = { save: ProjectFilter & { name: string } } | { remove: string };

/** Saves a filter under a name (the same name replaces it), or removes one. */
export function useChangeProjectFilters(): (change: FilterChange) => void {
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: SAVE_MUTATION_KEY,
    scope: { id: SAVE_MUTATION_KEY[0] },
    retry: false,
    networkMode: 'always',
    mutationFn: async (change: FilterChange) => {
      const res = await fetchWithTimeout('/api/registered-projects/personal/filters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      });
      if (res.status === 400) throw new FilterRefused(((await res.json().catch(() => null)) as { error?: string } | null)?.error);
      return readProjectPersonalBody(res);
    },
    onSuccess: (body) => {
      if (savesUnderWay(queryClient) === 1) store(queryClient, body);
    },
    onError: (error) => {
      toast.error((error instanceof FilterRefused && error.message) || 'Could not change the saved filters.');
    },
  });
  return (change) => mutate(change);
}

/** The server says why, such as "Remove a saved filter first". */
class FilterRefused extends Error {}

const UNDONE_BY = { star: 'unstar', unstar: 'star', sleep: 'wake', wake: 'sleep', tag: 'untag', untag: 'tag' } as const;
/** The server takes this many keys at once. */
const KEYS_PER_REQUEST = 1000;
const UNDO_MS = 10_000;

const projectsWords = (count: number): string => `${count} ${count === 1 ? 'project' : 'projects'}`;

function changedWords(change: ProjectChange, count: number): string {
  const projects = projectsWords(count);
  switch (change.kind) {
    case 'star': return `${projects} starred.`;
    case 'unstar': return `Star removed from ${projects}.`;
    case 'sleep': return `${projects} put to sleep.`;
    case 'wake': return `${projects} woken up.`;
    case 'tag': return `${change.tag} added to ${projects}.`;
    case 'untag': return `${change.tag} removed from ${projects}.`;
  }
}

function sameWords({ kind }: ProjectChange, count: number): string {
  const [one, many] = {
    star: ['had a star already', 'had a star already'],
    unstar: ['had no star', 'had no star'],
    sleep: ['was asleep already', 'were asleep already'],
    wake: ['was awake already', 'were awake already'],
    tag: ['had the tag already', 'had the tag already'],
    untag: ['did not have the tag', 'did not have the tag'],
  }[kind];
  return `${count} ${count === 1 ? one : many}.`;
}

/** One change to several projects. `undoes`: the change of a click on Undo, which has no Undo itself. */
interface ProjectsChange {
  keys: readonly string[];
  change: ProjectChange;
  undoes?: true;
}

/**
 * Changes several projects, then says how many changed. Undo changes back those
 * only: a project that was asleep before stays asleep.
 */
export function useChangeProjects(): (keys: readonly string[], change: ProjectChange) => void {
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: SAVE_MUTATION_KEY,
    scope: { id: SAVE_MUTATION_KEY[0] },
    retry: false,
    networkMode: 'always',
    mutationFn: async ({ keys, change }: ProjectsChange) => {
      const changed: string[] = [];
      let body: ProjectPersonalBody = NOTHING;
      for (let from = 0; from < keys.length; from += KEYS_PER_REQUEST) {
        const res = await fetchWithTimeout('/api/registered-projects/personal/change', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: keys.slice(from, from + KEYS_PER_REQUEST), change }),
        });
        const answer = res.clone();
        body = await readProjectPersonalBody(res);
        changed.push(...(await answer.json() as { changed: string[] }).changed);
      }
      return { body, changed };
    },
    onSuccess: ({ body, changed }, { keys, change, undoes }) => {
      if (savesUnderWay(queryClient) === 1) store(queryClient, body);
      void tell({ keys, change, undoes }, changed);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: PROJECT_PERSONAL_QUERY_KEY });
      toast.error('Could not change the projects.');
    },
  });

  async function tell({ keys, change, undoes }: ProjectsChange, changed: readonly string[]): Promise<void> {
    const isAboutSleep = change.kind === 'sleep' || change.kind === 'wake';
    const known = isAboutSleep ? await readFreshnessNow(queryClient) : null;
    const same = keys.length - changed.length;
    if (changed.length === 0) {
      toast(sameWords(change, same));
      return;
    }
    const stillChecked = change.kind !== 'sleep' ? 0
      : known?.projects.filter(({ key, sleep }) => changed.includes(key) && (sleep?.stillRuns.length ?? 0) > 0).length ?? 0;
    const text = [
      changedWords(change, changed.length),
      ...(stillChecked > 0 ? [`${stillChecked} ${stillChecked === 1 ? 'is' : 'are'} still checked, because something runs there.`] : []),
      ...(same > 0 ? [sameWords(change, same)] : []),
    ].join(' ');
    toast.success(text, {
      duration: UNDO_MS,
      ...(change.kind === 'sleep' ? { description: 'Automatic merges, reviews and close-outs wait there until you wake them.' } : {}),
      ...(undoes ? {} : { action: { label: 'Undo', onClick: () => mutate({ keys: changed, change: { ...change, kind: UNDONE_BY[change.kind] } as ProjectChange, undoes: true }) } }),
    });
  }

  return (keys, change) => mutate({ keys, change });
}
