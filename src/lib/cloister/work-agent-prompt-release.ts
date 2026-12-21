/**
 * PAN-6944: the work-prompt section that hands a consumer task its released
 * dependency. For each open plan item whose release prerequisites all have
 * evidence pinned in this issue's release receipt, it prints the producer
 * project, tag, tag object and commit, the update instruction and the package
 * retry rule. A plan with no `releasePrereqs` returns '' without reading the
 * journal, so an ordinary prompt stays byte-identical.
 *
 * The receipt comes from the home workspace's pipeline journal, which is
 * never authority: this section only informs the agent. Claims, `pan done`
 * and dispatch re-verify the live tag before they accept a release.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import { RELEASE_RECEIPT_ENTRY, pinnedEvidenceFor, type ReleaseEvidence, type ReleaseReceipt } from '../orders/release-prereqs.js';
import type { XBriefItem, XBriefPlan } from '../xbrief/types.js';
import { tryReadPipelineJournal } from './pipeline-journal.js';

/** This item's newest pinned receipt that covers every one of its prerequisites. */
function evidenceForItem(receipts: readonly ReleaseReceipt[], item: XBriefItem, prereqs: readonly ReleasePrereq[]): ReleaseEvidence[] | null {
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const receipt = receipts[index]!;
    if (receipt.itemId !== item.id) continue;
    const evidence = prereqs.map((prereq) => pinnedEvidenceFor(receipt, prereq));
    if (evidence.every((entry): entry is ReleaseEvidence => entry !== undefined)) return evidence;
  }
  return null;
}

/** The package version a tag names: `v2.4.0` releases `2.4.0`; any other tag is the version itself. */
function versionOf(tag: string): string {
  return /^v\d/.test(tag) ? tag.slice(1) : tag;
}

/** The released-dependency section for the plan's satisfied release waits, or '' when there are none. */
export function buildReleaseConsumeContext(issueId: string, homeWorkspacePath: string, plan: Pick<XBriefPlan, 'items'>): string {
  const waiting = plan.items.filter((item) => (item.releasePrereqs?.length ?? 0) > 0
    && item.status !== 'completed' && item.status !== 'cancelled');
  if (waiting.length === 0) return '';
  const receipts = (tryReadPipelineJournal(homeWorkspacePath) ?? [])
    .filter((entry) => entry.type === RELEASE_RECEIPT_ENTRY)
    .map((entry) => entry.data?.receipt as ReleaseReceipt | undefined)
    .filter((receipt): receipt is ReleaseReceipt => receipt?.version === 1 && Array.isArray(receipt.evidence)
      && receipt.issue.toUpperCase() === issueId.toUpperCase());

  const sections: string[] = [];
  for (const item of waiting) {
    const evidence = evidenceForItem(receipts, item, item.releasePrereqs!);
    if (!evidence) continue;
    const verify = item.metadata?.verify_commands ?? [];
    sections.push(
      `### \`${item.id}\` (${item.title})`,
      '',
      ...evidence.map((e) =>
        `- \`${e.project}\` tag \`${e.tag}\` (from ${e.issue}): tag object \`${e.object}\`, commit \`${e.commit}\`, version \`${versionOf(e.tag)}\``),
      ...(verify.length > 0 ? ['- Verification commands (`metadata.verify_commands`):', ...verify.map((cmd) => `  - \`${cmd}\``)] : []),
      '',
    );
  }
  if (sections.length === 0) return '';
  return [
    '## Released Dependencies',
    '',
    'These tasks waited for a release. Overdeck verified each tag on the producer\'s origin and pinned it in this issue\'s release receipt.',
    '',
    ...sections,
    '**What to do:**',
    '- Update the dependency the PRD names to the exact released version, in the target manifest and in its lockfile when the project uses one. Change no other manifest.',
    '- Run the verification command the PRD names.',
    '- **Package retry rule:** a tag is not yet a published package. If the install fails because the package version is not yet available in the registry, rerun the install and the dependency test (the item\'s `metadata.verify_commands`) after 1, 2 and 4 minutes. If it still fails, block the item (`pan task block`) with the registry error. Any other install error blocks the item immediately.',
    '',
  ].join('\n');
}
