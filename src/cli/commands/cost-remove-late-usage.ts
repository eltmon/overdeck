/**
 * `pan cost remove-late-usage` (PAN-7898): takes out again what the correction added from later transcript lines.
 */
import { formatUsd } from '@overdeck/contracts';
import chalk from 'chalk';

import { removeLateUsage } from '../../lib/costs/late-usage.js';

export async function runRemoveLateUsage(options: { write: boolean }): Promise<void> {
  const { entries, usd } = await removeLateUsage(options);
  if (entries === 0) {
    console.log('Nothing to take out: no usage of subagents was added afterwards.');
    return;
  }
  const what = `${entries} cost entries, ${formatUsd(usd)}`;
  if (!options.write) {
    console.log(`Would take out ${what}. This usage of subagents was missing, so past costs would be too low again.`);
    console.log(`Run it with ${chalk.bold('--write')} to do it. Overdeck does not add it again afterwards.`);
    return;
  }
  console.log(chalk.green(`Took out ${what}.`));
}
