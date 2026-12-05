/**
 * PAN-6073: the agent-isolation prerequisites step that `pan install` and `pan sync` run as their
 * last step, so a slow download or a sudo prompt never holds up anything else. Linux only; on
 * other platforms it does nothing and prints nothing.
 *
 * socat is installed without sudo into ~/.overdeck/bin/isolation (./socat.ts). bubblewrap is
 * installed through sudo only by an interactive `pan install`, and only when agent isolation will
 * be used; every other run reports the one command left (./bubblewrap.ts). Neither outcome fails
 * the calling command.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import chalk from 'chalk';
import { parse as parseYaml } from 'yaml';

import { getOverdeckHome } from '../paths.js';
import { ensureBubblewrap, formatBubblewrapOutcome, type BubblewrapDeps } from './bubblewrap.js';
import { ensureSocatInstalled, formatSocatInstallOutcome, SOCAT_VERSION, verifyManagedSocat, type SocatDeps } from './socat.js';

/**
 * Whether this build contains agent isolation (PAN-5754, #5993). It does, so an interactive
 * `pan install` may ask for sudo to install bubblewrap, unless the config turns isolation off.
 */
export const AGENT_ISOLATION_IN_BUILD = true;

/** ~/.overdeck/config.yaml as plain data, or null when it is missing or unreadable. */
async function readRawGlobalConfig(): Promise<unknown> {
  try {
    return parseYaml(await readFile(join(getOverdeckHome(), 'config.yaml'), 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * True when agent isolation will be used: this build has it, and the raw global config does not
 * set `agents.isolation.enabled: false` (read raw, so this does not depend on the config schema).
 */
export async function agentIsolationWillBeUsed(
  deps: { inBuild?: boolean; readRawConfig?: () => Promise<unknown> } = {},
): Promise<boolean> {
  if (!(deps.inBuild ?? AGENT_ISOLATION_IN_BUILD)) return false;
  const raw = await (deps.readRawConfig ?? readRawGlobalConfig)();
  const agents = raw && typeof raw === 'object' ? (raw as { agents?: unknown }).agents : undefined;
  const isolation = agents && typeof agents === 'object' ? (agents as { isolation?: unknown }).isolation : undefined;
  const enabled = isolation && typeof isolation === 'object' ? (isolation as { enabled?: unknown }).enabled : undefined;
  return enabled !== false;
}

/**
 * True when the managed socat needs no work: it matches its pin, or this host needs or has no
 * build. `pan sync --if-changed` checks this before its skip, so a failed or missed download is
 * retried even when the sync inputs are unchanged.
 */
export async function isolationPrerequisitesReady(deps: SocatDeps = {}): Promise<boolean> {
  try {
    const verdict = await verifyManagedSocat(deps);
    return verdict.state === 'verified' || verdict.state === 'not-needed' || verdict.state === 'unsupported-arch';
  } catch {
    return false;
  }
}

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
  isolationInUse?: () => Promise<boolean>;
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
  const isolationInUse = await (deps.isolationInUse ?? (() => agentIsolationWillBeUsed()))();
  const outcome = await ensureBubblewrap({ mode, isolationInUse }, {
    platform,
    beforePrompt: (command) => {
      spinner.stop();
      log(chalk.cyan(`Agent isolation needs bubblewrap. Installing it now with: ${command}`));
      log(chalk.dim('sudo may ask for your password once. Ctrl-C skips this step; the rest of the install is already done.'));
    },
    ...deps.bubblewrap,
  });
  const bwrapLine = formatBubblewrapOutcome(outcome);
  if (bwrapLine) spinner[bwrapLine.level](bwrapLine.text);
  else spinner.stop();
}
