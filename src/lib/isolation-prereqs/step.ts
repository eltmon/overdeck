/**
 * PAN-6073: the agent-isolation prerequisites step that `pan install` and `pan sync` run.
 * Linux only; on other platforms it does nothing and prints nothing.
 *
 * socat is installed without sudo into ~/.overdeck/bin (./socat.ts). bubblewrap is installed
 * through sudo only by an interactive `pan install`; every other run reports the one command
 * left (./bubblewrap.ts). Neither outcome fails the calling command.
 */
import chalk from 'chalk';

import { ensureBubblewrap, formatBubblewrapOutcome, type BubblewrapDeps } from './bubblewrap.js';
import { ensureSocatInstalled, formatSocatInstallOutcome, SOCAT_VERSION, type SocatDeps } from './socat.js';

/** The ora methods this step uses. */
export interface StepSpinner {
  start(text?: string): unknown;
  stop(): unknown;
  succeed(text?: string): unknown;
  info(text?: string): unknown;
  warn(text?: string): unknown;
}

export interface IsolationPrerequisitesDeps {
  platform?: NodeJS.Platform;
  socat?: SocatDeps;
  bubblewrap?: BubblewrapDeps;
  log?: (line: string) => void;
}

export async function installIsolationPrerequisites(
  mode: 'install' | 'sync',
  spinner: StepSpinner,
  deps: IsolationPrerequisitesDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return;
  const log = deps.log ?? ((line: string) => console.log(line));

  spinner.start(`Verifying socat ${SOCAT_VERSION} for agent isolation...`);
  const socatLine = formatSocatInstallOutcome(await ensureSocatInstalled({ platform, ...deps.socat }));
  if (socatLine) spinner[socatLine.level](socatLine.text);
  else spinner.stop();

  spinner.start('Checking bubblewrap for agent isolation...');
  const outcome = await ensureBubblewrap({ mode }, {
    platform,
    beforePrompt: (command) => {
      spinner.stop();
      log(chalk.cyan(`Agent isolation needs bubblewrap. Installing it now with: ${command}`));
      log(chalk.dim('sudo may ask for your password once.'));
    },
    ...deps.bubblewrap,
  });
  const bwrapLine = formatBubblewrapOutcome(outcome);
  if (bwrapLine) spinner[bwrapLine.level](bwrapLine.text);
  else spinner.stop();
}
