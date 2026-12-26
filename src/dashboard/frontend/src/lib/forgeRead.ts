/**
 * PAN-7396: page reads that the server answers by asking the forge.
 *
 * They are made when a page opens or is looked at again, and after the server
 * pushed a change of the pull request; never on a timer. A read the forge did
 * not answer is an error, so the page keeps the last answer and never takes
 * the empty one for "there is no pull request".
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { type DashboardState, useDashboardStore } from './store';

/** The least time between two reads that a pushed change causes: a CI run sends dozens of changes. */
export const FORGE_READ_SPACING_MS = 60_000;

export const PULL_REQUEST_UNKNOWN = 'The pull request could not be read, so its state is not known.';

export class ForgeUnknownError extends Error {}

/** `error` in the body of a 200 answer says that the forge was not asked or did not answer. Then only a `usable` body counts as an answer. */
export async function readForgeAnswer<T extends { error?: string }>(response: Response, usable: (body: T) => boolean = () => false): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText} — ${response.url}`);
  const body = (await response.json()) as T;
  if (body.error && !usable(body)) throw new ForgeUnknownError(body.error);
  return body;
}

/** Moves when the server pushes something new about the issue's pull request. */
const pullRequestSignature = (issueId: string) => (state: DashboardState): string => {
  const pr = state.derivedIssueStateByIssueId[issueId]?.pr;
  if (!pr) return '';
  const [, repository] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(pr.url) ?? [];
  const key = `github.com/${repository}#${pr.number}`.toLowerCase();
  const held = repository && Object.entries(state.githubPrs ?? {}).find(([id]) => id.toLowerCase() === key)?.[1];
  return JSON.stringify([pr.number, pr.reviewState, pr.checks, pr.mergeable, pr.merged, held ? [held.version, held.observedAt] : null]);
};

/** Read `queryKey` again after a pushed change of the issue's pull request. Several readers of one key make one request. */
export function useForgeRefresh(issueId: string, queryKey: readonly unknown[], enabled = true): void {
  const client = useQueryClient();
  const signature = useDashboardStore(pullRequestSignature(issueId));
  const seen = useRef(signature);
  const keyText = JSON.stringify(queryKey);
  useEffect(() => {
    if (!enabled || seen.current === signature) return;
    const key = JSON.parse(keyText) as unknown[];
    const held = client.getQueryState(key);
    const readAt = Math.max(held?.dataUpdatedAt ?? 0, held?.errorUpdatedAt ?? 0);
    const timer = setTimeout(() => {
      seen.current = signature;
      // A hidden tab reads when it is shown.
      void client.invalidateQueries({ queryKey: key, exact: true, refetchType: document.hidden ? 'none' : 'active' }, { cancelRefetch: false });
    }, Math.max(0, readAt + FORGE_READ_SPACING_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [client, enabled, keyText, signature]);
}
