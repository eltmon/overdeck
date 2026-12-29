/**
 * Plan digest for the plan critic (PAN-4341): SHA-256 over the draft xBRIEF
 * without lifecycle fields or the finalize stamp (canonical filename,
 * promotion intent, PAN-6512 scenario pins and the PAN-6516 workflow pin's
 * `digest` and `resolved`), so the value a critique records still matches
 * after `stampPlanForFinalization` runs. The pin's `id`, `version` and
 * `owner` stay, so the critic's digest covers the workflow selection.
 *
 * PAN-7863: `metadata.expectedBehaviors` is left out too, so linking or excluding
 * a behavior does not use up a critic round. Adding a criterion changes an item,
 * and so still does. The plan-integrity check does protect the field.
 */
import { createHash } from 'node:crypto';

import { stableStringify, stripAllowedFields } from '../cloister/plan-integrity-gate.js';

export function planDigest(doc: unknown): string {
  const stripped = stripAllowedFields(doc);
  const plan = stripped.plan as Record<string, unknown> | undefined;
  const metadata = plan?.metadata as Record<string, unknown> | undefined;
  if (metadata) {
    delete metadata.canonicalFilename;
    delete metadata.promotionIntent;
    delete metadata.expectedBehaviors;
    const workflow = metadata.workflow;
    if (workflow && typeof workflow === 'object' && !Array.isArray(workflow)) {
      delete (workflow as Record<string, unknown>).digest;
      delete (workflow as Record<string, unknown>).resolved;
    }
    if (Object.keys(metadata).length === 0) delete plan!.metadata;
  }
  for (const item of Array.isArray(plan?.items) ? plan.items : []) {
    for (const sub of [...(item?.items ?? []), ...(item?.subItems ?? [])]) {
      if (sub?.metadata && typeof sub.metadata === 'object') delete sub.metadata.scenarioDigest;
    }
  }
  return createHash('sha256').update(stableStringify(stripped)).digest('hex');
}
