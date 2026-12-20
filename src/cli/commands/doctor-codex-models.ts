/**
 * `pan doctor` check for the Codex per-model client-version floor (PAN-4363).
 *
 * Under ChatGPT sign-in, OpenAI's backend rejects some GPT-6 models below a
 * Codex CLI version (CODEX_MODEL_MINIMUM_VERSIONS). Each row follows the launch
 * gate (PAN-6891): ok when any install meets the model's floor, else a warning
 * that names the install to update. Api-key auth has no floor.
 */
import { CODEX_MODEL_MINIMUM_VERSIONS, readCodexCliVersion } from '../../lib/codex/app-server-manager.js';
import { isHarnessAutoUpdateEnabled } from '../../lib/fleet/harness-auto-update.js';
import { findInstallMeeting, pickUpdateTarget, updateCommandOf } from '../../lib/fleet/harness-installs.js';
import type { HarnessUpdatePlan } from '../../lib/fleet/harness-update-plan.js';
import { configuredHarnessBinaryPath, listHarnessInstalls, resolveHarnessBinary } from '../../lib/harness-binary.js';
import type { AuthMode } from '../../lib/subscription-types.js';

interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface CodexModelsDoctorDeps {
  resolveBinary?: () => Promise<string | null>;
  readVersion?: (binary: string) => Promise<string | undefined>;
  authMode?: (model: string) => Promise<AuthMode | undefined>;
  listInstalls?: () => Promise<string[]>;
  planFor?: (path: string) => Promise<HarnessUpdatePlan>;
  autoUpdateEnabled?: () => Promise<boolean>;
}

function defaultResolveBinary(): Promise<string | null> {
  const executablePath = configuredHarnessBinaryPath('codex');
  return resolveHarnessBinary('codex', executablePath ? { executablePath } : undefined);
}

async function defaultAuthMode(model: string): Promise<AuthMode | undefined> {
  const { getProviderAuthMode } = await import('../../lib/agents.js');
  return getProviderAuthMode(model);
}

export async function checkCodexModelFloors(deps: CodexModelsDoctorDeps = {}): Promise<CheckResult[]> {
  const resolveBinary = deps.resolveBinary ?? defaultResolveBinary;
  const listInstalls = deps.listInstalls ?? (() => listHarnessInstalls('codex'));
  const authModeFor = deps.authMode ?? defaultAuthMode;
  const versions = new Map<string, Promise<string | null>>();
  const readVersion = (path: string): Promise<string | null> => {
    let version = versions.get(path);
    if (!version) {
      version = (deps.readVersion ?? readCodexCliVersion)(path).then((read) => read ?? null);
      versions.set(path, version);
    }
    return version;
  };

  const binary = await resolveBinary();
  if (!binary) return [];

  const results: CheckResult[] = [];
  for (const [model, floor] of Object.entries(CODEX_MODEL_MINIMUM_VERSIONS)) {
    const authMode = await authModeFor(model);
    if (authMode !== 'subscription') {
      results.push({ name: 'Codex model floor', status: 'ok', message: `${model}: API-key auth, no client-version floor` });
      continue;
    }

    const { install, checked } = await findInstallMeeting(binary, floor, listInstalls, readVersion);
    if (install?.version === null) {
      results.push({
        name: 'Codex model floor',
        status: 'warn',
        message: `${model}: Codex CLI version unknown; needs ${floor} or newer under ChatGPT sign-in`,
        fix: `Check \`${install.path} --version\``,
      });
      continue;
    }
    if (install) {
      results.push({ name: 'Codex model floor', status: 'ok', message: `${model}: Codex CLI ${install.version} at ${install.path} meets ${floor}` });
      continue;
    }

    const { target, plan } = await pickUpdateTarget('codex', checked, deps.planFor);
    const updates = plan.argv !== null && (await (deps.autoUpdateEnabled ?? isHarnessAutoUpdateEnabled)());
    results.push({
      name: 'Codex model floor',
      status: 'warn',
      message:
        `${model} needs Codex CLI ${floor} or newer under ChatGPT sign-in; ${target.path} is ${target.version}. ` +
        (updates ? 'Overdeck updates it at the next launch' : 'Overdeck refuses these launches'),
      fix: `Update: ${updateCommandOf(plan)}`,
    });
  }
  return results;
}
