/**
 * Whether the server pushes the feeds behind "Needs you" (PAN-7177).
 *
 * While `pushed` is true, `NeedsYouSync` writes every change into the feeds'
 * own query keys, so no reader of a feed polls. It is false while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/needs-you/feeds`; each reader then polls its own route as before.
 */
import type { NeedsYouListItem } from '@overdeck/contracts';
import type { ProjectScanGap } from '../components/CommandDeck/projectScan';
import { create } from 'zustand';

type Projects = ReadonlyArray<{ key: string; name: string }>;

/**
 * PAN-7255: projects whose issue states the server does not know since its start (`waiting`, `failed`).
 * PAN-7680: those of the others that it did not check lately (`old`), or could not check (`unreadable`).
 */
export interface IssueStateGaps { waiting: Projects; failed: Projects; old: Projects; unreadable: Projects }
export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [], old: [], unreadable: [] };

/** PAN-7283: the list as the server built it, and when this page got it. */
export interface PushedNeedsYouList { items: readonly NeedsYouListItem[]; at: number }

export const useNeedsYouPush = create<{ pushed: boolean; gaps: IssueStateGaps; list: PushedNeedsYouList | null }>(() => ({ pushed: false, gaps: NO_ISSUE_STATE_GAPS, list: null }));

/** The server's list while it is current; null while the page has to build it from its own feeds. */
export const usePushedNeedsYouList = (): PushedNeedsYouList | null => useNeedsYouPush((state) => (state.pushed ? state.list : null));

export const useNeedsYouGaps = (): IssueStateGaps => useNeedsYouPush((state) => state.gaps);

/** The gaps that matter for a list of one project; every gap for a list of all (`project` null). */
export function gapsOf({ waiting, failed, old, unreadable }: IssueStateGaps, project: string | null): IssueStateGaps {
  const own = (list: Projects) => (project === null ? list : list.filter(({ key }) => key === project));
  return { waiting: own(waiting), failed: own(failed), old: own(old), unreadable: own(unreadable) };
}

/** Why one project's "Needs you" may miss issues, or undefined when it is complete. */
export function useProjectNeedsYouGap(projectKey: string | undefined): Exclude<ProjectScanGap, 'deferred'> | undefined {
  const has = (list: Projects): boolean => list.some(({ key }) => key === projectKey);
  return useNeedsYouPush(({ gaps }) => (has(gaps.waiting) ? 'waiting' : has(gaps.failed) ? 'failed' : undefined));
}

/** What is known, always shown at once: "3+" while a project is missing, since there can only be more. Old data can also show too much, so it adds no "+". */
export function needsYouCount(known: number, gaps: IssueStateGaps): number | string {
  return gaps.waiting.length + gaps.failed.length > 0 ? `${known}+` : known;
}

const NAMES_SHOWN = 3;
function names(projects: Projects): string {
  const shown = projects.slice(0, NAMES_SHOWN).map(({ name }) => name);
  return projects.length > NAMES_SHOWN ? `${shown.join(', ')} and ${projects.length - NAMES_SHOWN} more` : shown.join(', ');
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
export function needsYouGapPieces({ waiting, failed, old, unreadable }: IssueStateGaps): GapPiece[] {
  const parts: GapPiece[][] = [
    ...(waiting.length > 0 ? [[{ text: `still reading ${names(waiting)}` }]] : []),
    ...(failed.length > 0 ? [[{ text: `could not read ${names(failed)}` }]] : []),
    ...(old.length > 0 ? [[{ text: `${projectCount(old.length)} not checked lately` }]] : []),
    ...(unreadable.length > 0 ? [unreadablePieces(unreadable)] : []),
  ];
  if (parts.length === 0) return [];
  return [
    ...(waiting.length + failed.length > 0 ? [{ text: 'Not complete: ' }] : []),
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
