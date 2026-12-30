/** PAN-7978, PAN-8025: the one request that plans an issue. `lib/issueStart.ts` sends it and says what it answered. */
import type { EffortLevel, Harness } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from '../wsTransport';
import { StartFailure } from './startProblem';

/** What the plan window's "More options" set. */
export interface PlanOptions {
  startDocker: boolean;
  workspaceLocation: 'local' | 'remote';
  shadowMode: boolean;
  model?: string;
  harness?: Harness;
  effort: EffortLevel;
}

/** What the server says while it prepares a planning session. */
export type PlanningStreamEvent =
  | { type: 'started'; sessionName?: string }
  | { type: 'progress'; step: number; total: number; label: string; detail: string; status: 'active' | 'complete' | 'error' }
  | { type: 'complete'; sessionName?: string };

/**
 * POST start-planning, then read the server-sent-event stream until it completes. Throws a `StartFailure` on a refusal,
 * on an `error` event, and when nothing answered or the stream ended before the planner was there.
 */
export async function startPlanning(
  issueId: string,
  body: { auto: boolean; autoStart: boolean } & Partial<PlanOptions>,
  onEvent?: (event: PlanningStreamEvent) => void,
): Promise<void> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/start-planning`, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: string; hint?: string };
    throw new StartFailure(json.error ?? `Request failed (${res.status})`, json.hint);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new StartFailure(null);

  const decoder = new TextDecoder();
  let buffer = '';
  /** True when the planner is there. */
  const handle = (line: string): boolean => {
    if (!line.startsWith('data: ')) return false;
    let event: PlanningStreamEvent | { type: 'error'; error?: string; hint?: string };
    try {
      event = JSON.parse(line.slice(6));
    } catch {
      return false;
    }
    if (event.type === 'error') throw new StartFailure(event.error ?? '', event.hint);
    onEvent?.(event);
    return event.type === 'complete';
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (handle(line)) {
        await reader.cancel().catch(() => {});
        return;
      }
    }
  }
  if (!handle(buffer)) throw new StartFailure(null);
}
