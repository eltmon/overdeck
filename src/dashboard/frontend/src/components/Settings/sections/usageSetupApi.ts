/**
 * PAN-6055 (WI-23/24): the Settings → Usage client for the admin-only
 * plan-usage setup routes. Every call answers the fresh setup body; a
 * non-2xx answer throws with the server's `error` text. A key or secret is
 * sent once and never read back.
 */
import type { PlanUsageSetup } from '@overdeck/contracts';

async function call(path: string, init?: RequestInit): Promise<PlanUsageSetup> {
  const response = await fetch(path, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  });
  const body = (await response.json().catch(() => null)) as (PlanUsageSetup & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body;
}

export function loadUsageSetup(): Promise<PlanUsageSetup> {
  return call('/api/plan-usage/setup');
}

export function setUsageAccess(id: string, access: 'allowed' | 'denied'): Promise<PlanUsageSetup> {
  return call(`/api/plan-usage/access/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ access }) });
}

export function saveUsageCredential(id: string, value: string): Promise<PlanUsageSetup> {
  return call(`/api/plan-usage/credentials/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ value }) });
}

export function deleteUsageCredential(id: string): Promise<PlanUsageSetup> {
  return call(`/api/plan-usage/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function addUsageSource(source: { kind: 'hub' | 'http'; url: string; secret?: string; label?: string }): Promise<PlanUsageSetup> {
  return call('/api/plan-usage/sources', { method: 'POST', body: JSON.stringify(source) });
}

export function removeUsageSource(id: string): Promise<PlanUsageSetup> {
  return call(`/api/plan-usage/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
