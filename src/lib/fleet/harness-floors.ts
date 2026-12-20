/**
 * Which configured model an installed harness CLI is too old for (PAN-6906 D-4).
 *
 * Reads the launch gate's own preflight capability (`launchPreflight`) and its
 * floor function, never the harness name (`npm run lint:harness-branches`),
 * so a harness with no preflight check is skipped without reading its version.
 */
import { minClaudeCodeVersionFor } from '../claude-code/requirements.js';
import { codexModelMinimumVersion } from '../codex/model-floors.js';
import { listConfiguredModels } from '../claude-code/requirements.js';
import { isCodexChatGptSignIn } from '../codex/launch-floor.js';
import { loadConfigSync } from '../config-yaml.js';
import { compareSemver } from '../herdr-setup/binary.js';
import { listHarnessInstalls } from '../harness-binary.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { HarnessUpdateBlockedModel } from '@overdeck/contracts';
import { findInstallMeeting } from './harness-installs.js';
import type { InstalledHarnessCli } from './harness-versions.js';
import { readCliVersion } from './harness-update-plan.js';

export interface BlockedModelDeps {
  configuredModels?: () => readonly { model: string }[];
  isChatGptSignIn?: () => Promise<boolean>;
  listInstalls?: (harness: RuntimeName) => Promise<string[]>;
  readVersion?: (path: string) => Promise<string | null>;
}

/** The configured model with the highest floor, when no install of this CLI meets that floor; else null (D-4). */
export async function findBlockedModel(
  cli: Pick<InstalledHarnessCli, 'harnesses' | 'binaryPath'>,
  deps: BlockedModelDeps = {},
): Promise<HarnessUpdateBlockedModel | null> {
  const harness = (cli.harnesses as RuntimeName[]).find((h) => {
    const preflight = getHarnessBehavior(h).capabilities.launchPreflight;
    return preflight === 'claude-code-model-minimum' || preflight === 'codex-model-minimum';
  });
  if (!harness) return null;

  const preflight = getHarnessBehavior(harness).capabilities.launchPreflight;
  if (preflight === 'codex-model-minimum' && !(await (deps.isChatGptSignIn ?? isCodexChatGptSignIn)())) return null;
  const floorFor = preflight === 'claude-code-model-minimum' ? minClaudeCodeVersionFor : codexModelMinimumVersion;

  const configuredModels = deps.configuredModels ?? (() => listConfiguredModels(loadConfigSync().config));
  let highest: { model: string; minimum: string } | null = null;
  for (const { model } of configuredModels()) {
    const minimum = floorFor(model);
    if (!minimum) continue;
    if (!highest || compareSemver(minimum, highest.minimum) > 0) highest = { model, minimum };
  }
  if (!highest) return null;

  const listInstalls = deps.listInstalls ?? listHarnessInstalls;
  const readVersion = deps.readVersion ?? ((path: string) => readCliVersion(path, { refresh: true }));
  const { install, checked } = await findInstallMeeting(cli.binaryPath, highest.minimum, () => listInstalls(harness), readVersion);
  if (install) return null;
  // No install meets the floor, so the first checked install's version was read and is not null
  // (an unreadable first version makes findInstallMeeting return it as a meeting install).
  return { model: highest.model, minimum: highest.minimum, installed: checked[0]!.version! };
}
