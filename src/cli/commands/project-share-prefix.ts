/**
 * `pan project share-prefix <key> <prefix>` (PAN-7807 FR-7): let a project use the Jira, Linear or
 * Rally prefix of another one. The rules live in `src/lib/projects/share-prefix.ts`; this only prints.
 */
import chalk from 'chalk';

import { exitCli } from '../exit.js';
import { IssueHomeRefusedError } from '../../lib/issue-home.js';
import { describeShare, sharePrefix, SharePrefixRefusedError } from '../../lib/projects/share-prefix.js';

export async function projectSharePrefixCommand(key: string, prefix: string, options: { switchTracker?: boolean }): Promise<void> {
  try {
    const [done, ...next] = describeShare(key, await sharePrefix(key, prefix, options));
    console.log(chalk.green(`✓ ${done}`));
    for (const line of next) console.log(chalk.dim(`  ${line}`));
  } catch (error) {
    if (!(error instanceof SharePrefixRefusedError || error instanceof IssueHomeRefusedError)) throw error;
    console.error(chalk.red(error.message));
    return exitCli(1);
  }
}
