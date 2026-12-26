import { toast } from 'sonner';

import type { StartAgentResponse } from '../types';

/**
 * PAN-7076: after an agent started, say what the operator should know. An
 * informational warning never asked for a confirmation, so its own text is shown.
 * `acknowledgedMessage` is for warnings the operator did confirm; without it those
 * stay silent.
 */
export function toastStartWarnings(
  data: Pick<StartAgentResponse, 'guardrails'>,
  options: { issueId?: string; acknowledgedMessage?: string; duration?: number } = {},
): void {
  const warnings = data.guardrails?.warnings ?? [];
  const { issueId, acknowledgedMessage, duration = 8000 } = options;
  for (const warning of warnings.filter((entry) => entry.informational)) {
    toast.warning(issueId ? `${issueId}: ${warning.message}` : warning.message, { duration });
  }
  if (acknowledgedMessage && warnings.some((entry) => !entry.informational)) {
    toast.success(acknowledgedMessage, { duration });
  }
}
