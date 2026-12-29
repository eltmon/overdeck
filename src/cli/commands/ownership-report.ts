import chalk from 'chalk';
import { checkOwnership } from '../../../packages/xbrief/ownership.mjs';
import type { XBriefDocument } from '../../lib/xbrief/types.js';

/**
 * PAN-7864: prints the open ownership and interface conflicts of a plan before a command starts work on it.
 * It writes to stderr only, so `--json` output stays valid, and it stops nothing: finalize is what refuses.
 * With `itemId`, it prints only the conflicts that name this item.
 */
export function printOwnershipIssues(
  doc: XBriefDocument,
  issueId: string,
  output: Pick<typeof console, 'error'>,
  itemId?: string,
): void {
  const errors = checkOwnership(doc).issues
    .filter(({ severity, itemIds }) => severity === 'error' && (itemId === undefined || itemIds.includes(itemId)));
  if (errors.length === 0) return;
  output.error(chalk.yellow(`Ownership and interface conflicts in the plan of ${issueId}:`));
  for (const { message } of errors) output.error(chalk.yellow(`  [error] ${message}`));
  output.error(chalk.yellow(`Return ${issueId} to planning to fix them.`));
}
