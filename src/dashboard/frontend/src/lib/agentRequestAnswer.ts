import { dashboardMutationJsonHeaders } from './wsTransport';

/** Answers an agent request; the failure text, or null when the dashboard took it. */
export async function postAnswer(path: string, body: Record<string, unknown>): Promise<string | null> {
  const res = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
  if (res.ok) return null;
  const json = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return `HTTP ${res.status}: ${typeof json?.error === 'string' ? json.error : 'request failed'}`;
}
