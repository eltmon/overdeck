/**
 * PAN-6896: the client of `/api/github/app` — the user's GitHub App, its guided setup and its
 * check. Settings → GitHub and the Needs-you item share the query key, so one answer feeds both.
 */
import type { GitHubAppOwnerChoice, GitHubAppView } from '@overdeck/contracts';

import { fetchWithTimeout } from '../../../lib/apiFetch';
import { firstVisitSession } from '../../../lib/firstVisitSession';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

export const GITHUB_APP_QUERY_KEY = ['github-app'] as const;

async function readAnswer<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || body === null) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body;
}

/** Throws on a failed read, so React Query keeps the last answer. */
export async function loadGitHubApp(signal?: AbortSignal): Promise<GitHubAppView> {
  await firstVisitSession();
  return readAnswer(await fetchWithTimeout('/api/github/app', { signal }));
}

/** Opens the setup; the answer is the link that takes the browser to GitHub. `optional` is sent only when something is picked. */
export async function startGitHubConnect(owner: GitHubAppOwnerChoice, optional: readonly string[] = []): Promise<{ startUrl: string }> {
  return readAnswer(await fetch('/api/github/app/connect', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(optional.length > 0 ? { ...owner, optional } : owner),
  }));
}

/** Compares the App with the list now and answers the new view. */
export async function checkGitHubApp(): Promise<GitHubAppView> {
  return readAnswer(await fetch('/api/github/app/check', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: '{}',
  }));
}
