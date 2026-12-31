/**
 * Whether the server pushes the feeds behind "Needs you" (PAN-7177).
 *
 * While `pushed` is true, `NeedsYouSync` writes every change into the feeds'
 * own query keys, so no reader of a feed polls. It is false while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/needs-you/feeds`; each reader then polls its own route as before.
 */
import type { NeedsYouListItem } from '@overdeck/contracts';
import { create } from 'zustand';

type Projects = ReadonlyArray<{ key: string; name: string }>;

/**
 * PAN-7795: not every source of the number has answered once. Null: they have, and that is final for the page.
 * `reading`: no number yet. `partial`: a source failed or is silent, so what is known is shown as "3+".
 * `NeedsYouSync` decides it; the two lists name the sources (`needsYouSources.ts`).
 */
export interface FirstAnswers { state: 'reading' | 'partial'; reading: readonly string[]; failed: readonly string[] }

/**
 * PAN-7255: projects whose issue states the server does not know since its start (`waiting`, `failed`).
 * PAN-7680: those of the others that it did not check lately (`old`), or could not check (`unreadable`).
 */
export interface IssueStateGaps {
  waiting: Projects;
  failed: Projects;
  old: Projects;
  unreadable: Projects;
  firstAnswers?: FirstAnswers;
}
export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [], old: [], unreadable: [] };

/** PAN-7283: the list as the server built it, and when this page got it. */
export interface PushedNeedsYouList { items: readonly NeedsYouListItem[]; at: number }

interface NeedsYouPush { pushed: boolean; gaps: IssueStateGaps; list: PushedNeedsYouList | null; firstAnswers: FirstAnswers | null }
export const useNeedsYouPush = create<NeedsYouPush>(() => ({ pushed: false, gaps: NO_ISSUE_STATE_GAPS, list: null, firstAnswers: null }));

/** Call it before the first render of a page that mounts `NeedsYouSync`; in an effect it is too late for the first paint. */
export function beginFirstAnswers(): void {
  useNeedsYouPush.setState({ firstAnswers: { state: 'reading', reading: [], failed: [] } });
}

/** The server's list while it is current; null while the page has to build it from its own feeds. */
export const usePushedNeedsYouList = (): PushedNeedsYouList | null => useNeedsYouPush((state) => (state.pushed ? state.list : null));

export function useNeedsYouGaps(): IssueStateGaps {
  // Two selectors: one that builds an object would render forever.
  const gaps = useNeedsYouPush((state) => state.gaps);
  const firstAnswers = useNeedsYouPush((state) => state.firstAnswers);
  return firstAnswers ? { ...gaps, firstAnswers } : gaps;
}

/** No number may be shown yet. */
export const stillReading = ({ firstAnswers }: IssueStateGaps): boolean => firstAnswers?.state === 'reading';

/** PAN-8285: the items may still change without news: the server's list replaces what the page's own feeds say first. */
export function useNeedsYouReading(): boolean {
  const gaps = useNeedsYouGaps();
  const list = usePushedNeedsYouList();
  return stillReading(gaps) || (list === null && gaps.firstAnswers === undefined);
}

/** The gaps that matter for a list of one project; every gap for a list of all (`project` null). A missing source can hide an item of any project. */
export function gapsOf({ waiting, failed, old, unreadable, firstAnswers }: IssueStateGaps, project: string | null): IssueStateGaps {
  const own = (list: Projects) => (project === null ? list : list.filter(({ key }) => key === project));
  return { waiting: own(waiting), failed: own(failed), old: own(old), unreadable: own(unreadable), ...(firstAnswers ? { firstAnswers } : {}) };
}

export type ProjectNeedsYouGap = 'waiting' | 'failed' | FirstAnswers['state'];

/** Why one project's "Needs you" may miss issues, or undefined when it is complete. */
export function useProjectNeedsYouGap(projectKey: string | undefined): ProjectNeedsYouGap | undefined {
  const has = (list: Projects): boolean => list.some(({ key }) => key === projectKey);
  return useNeedsYouPush(({ gaps, firstAnswers }) => {
    // First: while the sources are read, no surface shows a number, whatever is known of this project.
    if (firstAnswers?.state === 'reading') return 'reading';
    return has(gaps.waiting) ? 'waiting' : has(gaps.failed) ? 'failed' : firstAnswers?.state;
  });
}

/**
 * "–" until every source has answered once. Then what is known: "3+" while a project or a source is missing,
 * since there can only be more, and "–" when nothing is known, so a zero is always a complete one. Old data can
 * also show too much, so it adds no "+".
 */
export function needsYouCount(known: number, gaps: IssueStateGaps): number | string {
  if (stillReading(gaps)) return '–';
  if (gaps.waiting.length + gaps.failed.length === 0 && !gaps.firstAnswers) return known;
  return known > 0 ? `${known}+` : '–';
}

const LAST_COUNT_KEY = 'overdeck.needs-you-count';

/** This browser's last complete number, or null when there is none or it was 0. */
export function lastNeedsYouCount(): number | null {
  try {
    const count = Number(window.localStorage.getItem(LAST_COUNT_KEY));
    return Number.isSafeInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

export function keepNeedsYouCount(count: number): void {
  try {
    window.localStorage.setItem(LAST_COUNT_KEY, String(count));
  } catch {
    // Without storage the next page start shows no last number.
  }
}

const NAMES_SHOWN = 3;
function names(sources: readonly string[], projects: Projects): string {
  const all = [...sources, ...projects.map(({ name }) => name)];
  const shown = all.slice(0, NAMES_SHOWN).join(', ');
  return all.length > NAMES_SHOWN ? `${shown} and ${all.length - NAMES_SHOWN} more` : shown;
}

/** "93 projects": they are too many to name. */
export const projectCount = (count: number): string => `${count} project${count === 1 ? '' : 's'}`;

/** A piece of the line below; with `projectKey` it is the name of one project that could not be checked. */
export interface GapPiece { text: string; projectKey?: string }

function unreadablePieces(projects: Projects): GapPiece[] {
  const named = projects.slice(0, NAMES_SHOWN).flatMap(({ key, name }, index): GapPiece[] => [
    ...(index > 0 ? [{ text: ', ' }] : []),
    { text: name, projectKey: key },
  ]);
  const more = projects.length - NAMES_SHOWN;
  return [...named, { text: `${more > 0 ? ` and ${more} more` : ''} could not be checked` }];
}

/** Says that the number is not complete or can be out of date, and why; empty when it is neither. */
export function needsYouGapPieces(gaps: IssueStateGaps): GapPiece[] {
  if (stillReading(gaps)) return [{ text: 'Still reading what needs you.' }];
  const { waiting, failed, old, unreadable, firstAnswers } = gaps;
  const reading = names(firstAnswers?.reading ?? [], waiting);
  const unread = names(firstAnswers?.failed ?? [], failed);
  const parts: GapPiece[][] = [
    ...(reading ? [[{ text: `still reading ${reading}` }]] : []),
    ...(unread ? [[{ text: `could not read ${unread}` }]] : []),
    ...(old.length > 0 ? [[{ text: `${projectCount(old.length)} not checked lately` }]] : []),
    ...(unreadable.length > 0 ? [unreadablePieces(unreadable)] : []),
  ];
  if (parts.length === 0) return [];
  return [
    ...(reading || unread ? [{ text: 'Not complete: ' }] : []),
    ...parts.flatMap((part, index) => (index > 0 ? [{ text: '; ' }, ...part] : part)),
    { text: '.' },
  ];
}

/** The same line as plain text; null when there is nothing to say. */
export function needsYouGapLine(gaps: IssueStateGaps): string | null {
  return needsYouGapPieces(gaps).map(({ text }) => text).join('') || null;
}

/** The polling options of one feed's query; `intervalMs` applies while the feeds are not pushed. */
export function useNeedsYouPolling(intervalMs = 5_000): { refetchInterval: number | false; refetchOnWindowFocus: boolean } {
  const pushed = useNeedsYouPush((state) => state.pushed);
  return { refetchInterval: pushed ? false : intervalMs, refetchOnWindowFocus: !pushed };
}
