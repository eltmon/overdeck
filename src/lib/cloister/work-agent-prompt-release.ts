/**
 * PAN-6944: the work-prompt section that hands a consumer task its released
 * dependency. For each open plan item whose release prerequisites all have
 * evidence pinned in this issue's release receipt, it prints the producer
 * project, tag, tag object and commit, the update instruction and the package
 * retry rule. An order-book wait, pinned at the work start without an item
 * ID, is printed the same way. With no task wait and no book receipt the
 * section is '', so an ordinary prompt stays byte-identical.
 *
 * The receipt comes from the home workspace's pipeline journal, which is
 * never authority: this section only informs the agent. Claims, `pan done`
 * and dispatch re-verify the live tag before they accept a release.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

// Type-only: loading release-prereqs.js would pull its git and workspace deps into every prompt build.
import type { ReleaseEvidence, ReleaseReceipt } from '../orders/release-prereqs.js';
import type { XBriefPlan } from '../xbrief/types.js';
import { tryReadPipelineJournal } from './pipeline-journal.js';

/** `RELEASE_RECEIPT_ENTRY` in release-prereqs.ts. */
const RELEASE_ACCEPTED = 'release.accepted';

/** The pinned evidence for one triple, as `pinnedEvidenceFor` matches it. */
function evidenceFor(receipt: ReleaseReceipt, prereq: ReleasePrereq): ReleaseEvidence | undefined {
  return receipt.evidence.find((e) => e.project === prereq.project
    && e.issue.toUpperCase() === prereq.issue.toUpperCase() && e.tag === prereq.tag);
}

/**
 * The newest pinned receipt of this issue that covers every prerequisite. Evidence is per
 * (project, issue, tag) triple, so any receipt of the issue that pins all of them will do.
 */
function evidenceForItem(receipts: readonly ReleaseReceipt[], prereqs: readonly ReleasePrereq[]): ReleaseEvidence[] | null {
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const evidence = prereqs.map((prereq) => evidenceFor(receipts[index]!, prereq));
    if (evidence.every((entry): entry is ReleaseEvidence => entry !== undefined)) return evidence;
  }
  return null;
}

/** The package version of a plain semver tag (`v2.4.0` or `2.4.0` → `2.4.0`); null for any other tag. */
function versionOf(tag: string): string | null {
  return /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(tag)?.[1] ?? null;
}

/** The released-dependency section for the plan's satisfied release waits, or '' when there are none. */
export function buildReleaseConsumeContext(issueId: string, homeWorkspacePath: string, plan: Pick<XBriefPlan, 'items'>): string {
  const waiting = plan.items.filter((item) => (item.releasePrereqs?.length ?? 0) > 0
    && item.status !== 'completed' && item.status !== 'cancelled');
  const receipts = (tryReadPipelineJournal(homeWorkspacePath) ?? [])
    .filter((entry) => entry.type === RELEASE_ACCEPTED)
    .map((entry) => entry.data?.receipt as ReleaseReceipt | undefined)
    .filter((receipt): receipt is ReleaseReceipt => receipt?.version === 1 && Array.isArray(receipt.evidence)
      && receipt.issue.toUpperCase() === issueId.toUpperCase());

  // A book-level wait (the order book item's releasePrereqs) is pinned at the work start without an item ID.
  const bookReceipt = [...receipts].reverse().find((receipt) => receipt.itemId === undefined && receipt.revision.startsWith('book:'));
  if (waiting.length === 0 && !bookReceipt) return '';

  const sections: string[] = [];
  if (bookReceipt) {
    sections.push(
      `### Order book release wait (${bookReceipt.revision.slice('book:'.length)})`,
      '',
      ...bookReceipt.evidence.map((e) => {
        const version = versionOf(e.tag);
        return `- \`${e.project}\` tag \`${e.tag}\` (from ${e.issue}): tag object \`${e.object}\`, commit \`${e.commit}\``
          + (version ? `, version \`${version}\`` : '');
      }),
      '',
    );
  }
  for (const item of waiting) {
    const evidence = evidenceForItem(receipts, item.releasePrereqs!);
    if (!evidence) continue;
    const verify = item.metadata?.verify_commands ?? [];
    sections.push(
      `### \`${item.id}\` (${item.title})`,
      '',
      ...evidence.map((e) => {
        const version = versionOf(e.tag);
        return `- \`${e.project}\` tag \`${e.tag}\` (from ${e.issue}): tag object \`${e.object}\`, commit \`${e.commit}\``
          + (version ? `, version \`${version}\`` : '');
      }),
      ...(verify.length > 0 ? ['- Verification commands (`metadata.verify_commands`):', ...verify.map((cmd) => `  - \`${cmd}\``)] : []),
      '',
    );
  }
  if (sections.length === 0) return '';
  return [
    '## Released Dependencies',
    '',
    'This work waited for a release. Overdeck verified each tag on the producer\'s origin and pinned it in this issue\'s release receipt.',
    '',
    ...sections,
    '**What to do:**',
    '- Update the dependency the PRD names to the exact released version, in the target manifest and in its lockfile when the project uses one. Change no other manifest.',
    '- Run the verification command the PRD names.',
    '- **Package retry rule:** a tag is not yet a published package. If the install fails because the package version is not yet available in the registry, rerun the install and the dependency test (the item\'s `metadata.verify_commands`) after 1, 2 and 4 minutes. If it still fails, block the item (`pan task block`) with the registry error. Any other install error blocks the item immediately.',
    '',
  ].join('\n');
}
