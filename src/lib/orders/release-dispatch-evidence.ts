/**
 * PAN-6944: the release evidence that xBRIEF dispatch (`getDispatchableItems`)
 * accepts, for the swarm's next wave and the restart path's work-item pick.
 *
 * Source. Only the consumer's pinned release receipts in its home workspace
 * pipeline journal (`release.accepted`, written by `pinReleaseReceipt` after a
 * live `readReleaseEvidence` check). This runs inside the deacon tick and an
 * HTTP route, so it never reads the forge or a remote. For each open item with
 * `releasePrereqs`, it takes the newest receipt for that item that pins every
 * prerequisite, as the work prompt does (`work-agent-prompt-release.ts`).
 *
 * Failure behavior. A plan with no `releasePrereqs` returns [] without reading
 * the journal, so ordinary dispatch is unchanged. A missing or unreadable
 * journal yields no evidence, so waiting items stay waiting (fail closed) and
 * items without waits still dispatch.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import { tryReadPipelineJournal } from '../cloister/pipeline-journal.js';
import type { XBriefItem, XBriefPlan } from '../xbrief/types.js';
import { RELEASE_RECEIPT_ENTRY, pinnedEvidenceFor, type ReleaseEvidence, type ReleaseReceipt } from './release-prereqs.js';

function itemEvidence(receipts: readonly ReleaseReceipt[], item: XBriefItem, prereqs: readonly ReleasePrereq[]): ReleaseEvidence[] {
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    if (receipts[index]!.itemId !== item.id) continue;
    const evidence = prereqs.map((prereq) => pinnedEvidenceFor(receipts[index]!, prereq));
    if (evidence.every((entry): entry is ReleaseEvidence => entry !== undefined)) return evidence;
  }
  return [];
}

/** Pinned release evidence for the plan's open release waits; pass it as `getDispatchableItems`' third argument. */
export function pinnedReleaseEvidence(issueId: string, workspacePath: string, plan: Pick<XBriefPlan, 'items'>): ReleaseEvidence[] {
  const waiting = plan.items.filter((item) => (item.releasePrereqs?.length ?? 0) > 0
    && item.status !== 'completed' && item.status !== 'cancelled');
  if (waiting.length === 0) return [];
  const receipts = (tryReadPipelineJournal(workspacePath) ?? [])
    .filter((entry) => entry.type === RELEASE_RECEIPT_ENTRY)
    .map((entry) => entry.data?.receipt as ReleaseReceipt | undefined)
    .filter((receipt): receipt is ReleaseReceipt => receipt?.version === 1 && Array.isArray(receipt.evidence)
      && receipt.issue.toUpperCase() === issueId.toUpperCase());
  return waiting.flatMap((item) => itemEvidence(receipts, item, item.releasePrereqs!));
}
