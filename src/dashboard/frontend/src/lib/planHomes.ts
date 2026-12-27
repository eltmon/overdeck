/** PAN-7324: ask the server to repair a plan home. A refusal is an answer too; null means that no answer came. */
import type { PlanHomeRepairResult } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from './wsTransport';

export async function repairPlanHome(project: string): Promise<PlanHomeRepairResult | null> {
  try {
    const res = await fetch(`/api/plan-homes/${encodeURIComponent(project)}/repair`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: '{}',
    });
    const body = await res.json().catch(() => null) as (Partial<PlanHomeRepairResult> & { error?: string }) | null;
    if (res.ok && typeof body?.repaired === 'boolean') return { repaired: body.repaired, why: body.why ?? null, details: body.details ?? null };
    // The route refused before it began: a missing right, or a project nobody registered.
    return res.status >= 400 && res.status < 500 ? { repaired: false, why: null, details: body?.error ?? `HTTP ${res.status}` } : null;
  } catch {
    return null;
  }
}
