/** PAN-7324: ask the server to repair a plan home. A refusal is an answer too; only a call that failed has no `result`. */
import type { PlanHomeRepairResult } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from './wsTransport';

export async function repairPlanHome(project: string): Promise<PlanHomeRepairResult> {
  try {
    const res = await fetch(`/api/plan-homes/${encodeURIComponent(project)}/repair`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: '{}',
    });
    const body = await res.json().catch(() => ({})) as Partial<PlanHomeRepairResult> & { error?: string };
    return { repaired: res.ok && body.repaired === true, message: body.message ?? body.error ?? `HTTP ${res.status}` };
  } catch {
    return { repaired: false, message: 'Could not reach the dashboard' };
  }
}
