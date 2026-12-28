/**
 * `pan cost restore-double-counted` (PAN-7841): the way back from the correction of replies that were counted twice.
 */
import { formatUsd } from '@overdeck/contracts';
import chalk from 'chalk';

import { restoreDoubleCounts } from '../../lib/costs/double-count-correction.js';

export async function runRestoreDoubleCounted(options: { write: boolean }): Promise<void> {
  const { lines, rows, usd, missingRows, keptAs } = await restoreDoubleCounts(options);
  if (lines === 0 && rows === 0) {
    console.log('Nothing to put back: no cost entry was taken out.');
    return;
  }
  const what = `${lines} cost line(s) and ${rows} database row(s), ${formatUsd(usd)}`;
  if (!options.write) {
    console.log(`Would put back ${what}. These replies were counted twice, so past costs go up again.`);
    console.log(`Run it with ${chalk.bold('--write')} to do it. Overdeck does not take them out again afterwards.`);
    return;
  }
  console.log(chalk.green(`Put back ${what}.`));
  console.log(`The copy is kept as ${keptAs}`);
  if (missingRows > 0) throw new Error(`${missingRows} row(s) could not be put back, because the database has others in their place`);
}
