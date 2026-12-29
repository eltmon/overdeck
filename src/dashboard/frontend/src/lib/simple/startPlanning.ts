/** PAN-7978: the one request that plans an issue, for the Loop page, the simple page and Home. */
import { dashboardMutationJsonHeaders } from '../wsTransport';

interface PlanningEvent {
  type?: string;
  error?: string;
}

/**
 * POST start-planning, then read the server-sent-event stream until it completes.
 * Throws on a non-OK response or a stream `error` event.
 */
export async function startPlanning(
  issueId: string,
  body: { auto?: boolean; autoStart?: boolean },
  onStarted?: () => void,
): Promise<void> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/start-planning`, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? 'Failed to start planning');
  }
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (line: string): boolean => {
    if (!line.startsWith('data: ')) return false;
    let event: PlanningEvent;
    try {
      event = JSON.parse(line.slice(6)) as PlanningEvent;
    } catch {
      return false;
    }
    if (event.type === 'started') {
      onStarted?.();
    } else if (event.type === 'error') {
      throw new Error(event.error ?? 'Failed to start planning');
    } else if (event.type === 'complete') {
      return true;
    }
    return false;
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
  handle(buffer);
}
