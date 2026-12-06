/**
 * PAN-6152 FR-16: requests and sentences for the Skills page's live-load notice.
 *
 * `fetchRunningConversations` reads GET /api/skills/running-conversations; `refreshConversationSkills`
 * posts a refresh apply (`{ refresh: true }`), which reloads a conversation's skill packs from the
 * current settings and stores nothing on the conversation. `refreshSentence` words each answer.
 */
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import type { SkillApplyOutcome } from '../CommandDeck/AddSkillsModal';

export interface RunningSkillConversation {
  name: string;
  title: string | null;
  harness: string;
  apply: 'hot' | 'restart';
}

export async function fetchRunningConversations(projectKey?: string, issueId?: string): Promise<RunningSkillConversation[]> {
  const params = new URLSearchParams();
  if (projectKey) params.set('project', projectKey);
  if (issueId) params.set('issue', issueId);
  const query = params.toString();
  const res = await fetch(`/api/skills/running-conversations${query ? `?${query}` : ''}`);
  const body = (await res.json().catch(() => null)) as { conversations?: RunningSkillConversation[]; error?: string } | null;
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return Array.isArray(body?.conversations) ? body.conversations : [];
}

export type RefreshAnswer = { ok: true; outcome: SkillApplyOutcome } | { ok: false; error: string };

export async function refreshConversationSkills(name: string): Promise<RefreshAnswer> {
  const path = `/api/conversations/${encodeURIComponent(name)}/skills`;
  try {
    const res = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(path), body: JSON.stringify({ refresh: true }) });
    const body = (await res.json().catch(() => null)) as { outcome?: SkillApplyOutcome; error?: string } | null;
    if (!res.ok || !body?.outcome) return { ok: false, error: body?.error ?? `HTTP ${res.status}` };
    return { ok: true, outcome: body.outcome };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** One result line per conversation. */
export function refreshSentence(answer: RefreshAnswer, label: string): string {
  if (!answer.ok) return `${label}: ${answer.error}`;
  switch (answer.outcome) {
    case 'hot':
      return `Loaded into ${label}.`;
    case 'unchanged':
      return `${label} already has this.`;
    case 'queued':
      return `${label} loads it when its current turn ends.`;
    case 'sent':
      return `Sent /reload-plugins to ${label}; the reload was not confirmed.`;
    case 'needs-restart':
      return `${label} needs a restart to load it.`;
    case 'next-launch':
      return `${label} stopped; it loads at its next launch.`;
    case 'restarted':
      return `Restarted ${label}.`;
  }
}

/** Runs `task` over `items` with at most `limit` in flight (NFR-4), calling `onResult` as each answers. */
export async function runLimited<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
  onResult: (item: T, result: R) => void,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      onResult(item, await task(item));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
