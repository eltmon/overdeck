/** What a registered project still needs, on the command line (PAN-8059). `setup-gaps.ts` owns the sentences. */
import chalk from 'chalk';
import { stringify } from 'yaml';

import type { ProjectCreateResult } from '../../lib/projects/create.js';
import type { ProjectSetupGaps } from '../../lib/projects/setup-gaps.js';

/** Prints the missing tracker and the gates that fit; nothing when neither is missing. */
export function printSetupGaps(key: string, gaps: ProjectSetupGaps | undefined): void {
  if (gaps?.tracker) {
    console.log(chalk.yellow(`⚠ ${gaps.tracker}`));
    console.log('');
  }
  if (!gaps?.gates) return;
  const { message, fitting } = gaps.gates;
  console.log(chalk.yellow(`⚠ ${message}`));
  if (fitting.length > 0) {
    const gates = Object.fromEntries(fitting.map(({ name, command }) => [name, { command }]));
    console.log(chalk.dim(`  These checks of the project fit. In projects.yaml, under ${key}:`));
    for (const line of stringify({ quality_gates: gates }, { indent: 2 }).trimEnd().split('\n')) console.log(chalk.dim(`    ${line}`));
    console.log(`  Write them with: ${chalk.cyan(`pan project finish-setup ${key} --script-gates`)}`);
  }
  console.log('');
}

/** Says what `finish-setup --script-gates` did. */
export function printScriptGates({ key, scriptGates, setupGaps }: ProjectCreateResult): void {
  if (scriptGates === 'written') console.log(chalk.green(`✓ Wrote quality_gates of ${key} to projects.yaml.`));
  if (scriptGates === 'already-set') console.log(`${key} already sets quality_gates; nothing was changed.`);
  // With a gates gap, its message says what to do.
  if (scriptGates === 'none-fit' && !setupGaps?.gates) console.log(`No check script of ${key} fits; nothing was changed.`);
}
