/**
 * The trial of the first day on the pages (PAN-8467).
 *
 * `index.html` says on `<html data-trial>` when a page has something to show: `inside` in the trial itself, `running`
 * and `ended` in the Overdeck that started it. So a page without a trial asks nothing, and the line of the trial
 * is there from the first paint. After that `GET /api/trial` counts.
 */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { TrialState } from '@overdeck/contracts';
import { create } from 'zustand';

import { isLoopbackHost } from './loopbackHost';
import { isNativeShell } from './nativeShell';
import { dashboardMutationJsonHeaders } from './wsTransport';

export const TRIAL_QUERY_KEY = ['trial'] as const;
export const TRIAL_FAILED = 'The trial did not start. Nothing of yours was changed.';
export const TRIAL_CHANGE_FAILED = 'That did not work. Try again.';
const ASK_AGAIN_MS = 2_000;

const firstPaint = (): string | undefined => document.documentElement.dataset.trial;

/** True on every page of the trial itself. */
export const isInsideTrial = (): boolean => firstPaint() === 'inside';

/** The trial shows in a window of this computer, so only its own pages offer one. */
const isAtThisComputer = (): boolean => isLoopbackHost(window.location.hostname) && !isNativeShell();

interface TrialView {
  /** This page started a trial or asked about one, so it follows what becomes of it. */
  follows: boolean;
  /** "Delete the trial" was chosen for a trial that was kept: the question shows what was made in it. */
  asksDelete: boolean;
}
export const useTrialView = create<TrialView>(() => ({ follows: false, asksDelete: false }));

/** Whether a page has to follow the trial without a menu that asks for it. */
export function useFollowsTrial(): boolean {
  const follows = useTrialView((state) => state.follows);
  return follows || firstPaint() === 'running' || firstPaint() === 'ended';
}

/** What there is of a trial, or undefined while nobody knows. Asks only while `wanted`, and never inside a trial. */
export function useTrial(wanted: boolean): TrialState | undefined {
  const { data } = useQuery({
    queryKey: TRIAL_QUERY_KEY,
    queryFn: async (): Promise<TrialState> => {
      const res = await fetch('/api/trial');
      if (!res.ok) throw new Error(`GET /api/trial failed: ${res.status}`);
      return res.json();
    },
    enabled: wanted && isAtThisComputer() && !isInsideTrial(),
    staleTime: 0,
    retry: false,
    // Also after the end: the question can be answered on another page.
    refetchInterval: ({ state }) => (['starting', 'running', 'ended'].includes(state.data?.kind ?? '') ? ASK_AGAIN_MS : false),
  });
  return data;
}

/** One change of the trial. The answer of the server is the new state; its sentence is the error. */
export async function changeTrial(client: QueryClient, change: 'start' | 'end' | 'keep' | 'delete'): Promise<TrialState> {
  const res = await fetch(`/api/trial/${change}`, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: '{}' });
  const answer = await res.json() as TrialState | { error: string };
  if (!res.ok || 'error' in answer) throw new Error('error' in answer ? answer.error : TRIAL_CHANGE_FAILED);
  // A read that began before the change must not bring the old state back.
  await client.cancelQueries({ queryKey: TRIAL_QUERY_KEY });
  client.setQueryData(TRIAL_QUERY_KEY, answer);
  return answer;
}

/** The address of the trial. Outside the hook, because the React Compiler compiles no `throw` inside a `try`. */
async function startTrial(client: QueryClient): Promise<string> {
  const state = await changeTrial(client, 'start');
  if (state.kind !== 'running') throw new Error(TRIAL_FAILED);
  return state.url;
}

export interface TrialEntry {
  id: 'trial-start' | 'trial-delete';
  label: string;
  /** Nothing can be done now: the trial starts. */
  busy?: boolean;
}

/** The entries of the Help menu and the search window for a state. */
export function trialEntries(state: TrialState | undefined): TrialEntry[] {
  switch (state?.kind) {
    case 'none':
      return [{ id: 'trial-start', label: 'Try the first day' }];
    case 'starting':
      return [{ id: 'trial-start', label: 'Your trial starts…', busy: true }];
    case 'running':
      return [{ id: 'trial-start', label: 'Go on with your trial' }];
    case 'left':
    case 'ended':
      return [{ id: 'trial-start', label: 'Go on with your trial' }, { id: 'trial-delete', label: 'Delete the trial' }];
    default:
      return [];
  }
}

export interface TrialStartWords {
  failed(words: string): void;
  /** The browser opened no tab, so the person opens the address. */
  blocked(url: string): void;
}

/** Returns what an entry does. It runs on after the menu or the search window is gone. */
export function useTrialActions(words: TrialStartWords): (entry: TrialEntry['id']) => void {
  const client = useQueryClient();
  const start = async (): Promise<void> => {
    const openWindow = window.overdeckBridge?.openTrial;
    // Inside the click and still empty: a browser blocks a tab that opens when the trial is ready.
    const tab = openWindow ? null : window.open('about:blank', '_blank');
    if (tab) {
      tab.opener = null;
      tab.document.title = 'Your trial starts…';
      tab.document.body.textContent = 'Your trial starts…';
    }
    useTrialView.setState({ follows: true });
    try {
      const url = await startTrial(client);
      if (openWindow) openWindow(url);
      else if (tab && !tab.closed) tab.location.replace(url);
      else words.blocked(url);
    } catch (error) {
      tab?.close();
      words.failed(error instanceof Error && error.message ? error.message : TRIAL_FAILED);
      void client.invalidateQueries({ queryKey: TRIAL_QUERY_KEY });
    }
  };
  return (entry) => {
    if (entry === 'trial-delete') useTrialView.setState({ follows: true, asksDelete: true });
    else void start();
  };
}
