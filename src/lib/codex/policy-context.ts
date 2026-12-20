import { isHarnessAutoUpdateEnabled } from '../fleet/harness-auto-update.js';
import { findInstallMeeting, pickUpdateTarget, updateCommandOf } from '../fleet/harness-installs.js';
import type { HarnessUpdatePlan } from '../fleet/harness-update-plan.js';
import { configuredHarnessBinaryPath, listHarnessInstalls, resolveHarnessBinary } from '../harness-binary.js';
import type { HarnessPolicyContext } from '../harness-policy.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { AuthMode } from '../subscription-types.js';
import { codexModelMinimumVersion, readCodexCliVersion } from './app-server-manager.js';

export type { HarnessPolicyContext } from '../harness-policy.js';

export interface CodexPolicyContextDeps {
  resolveBinary?: () => Promise<string | null>;
  readVersion?: (binary: string) => Promise<string | undefined>;
  listInstalls?: () => Promise<string[]>;
  planFor?: (path: string) => Promise<HarnessUpdatePlan>;
  autoUpdateEnabled?: () => Promise<boolean>;
}

function defaultResolveBinary(): Promise<string | null> {
  const executablePath = configuredHarnessBinaryPath('codex');
  return resolveHarnessBinary('codex', executablePath ? { executablePath } : undefined);
}

/** The floor a launch could hit: codex harness, a floored model, ChatGPT sign-in. */
function applicableFloor(harness: RuntimeName, model: string, authMode: AuthMode | undefined): string | undefined {
  return harness === 'codex' && authMode === 'subscription' ? codexModelMinimumVersion(model) : undefined;
}

/**
 * The Codex install a local launch would use, for a launch that could hit a
 * model floor (PAN-6891 D2). Returns {} when no floor applies, when the binary
 * or its version is unreadable, and when no install meets the floor but the
 * launch gate can update one: the gate then updates or refuses.
 */
export async function resolveCodexPolicyContext(
  harness: RuntimeName,
  model: string,
  authMode: AuthMode | undefined,
  deps: CodexPolicyContextDeps = {},
): Promise<HarnessPolicyContext> {
  const floor = applicableFloor(harness, model, authMode);
  if (floor === undefined) return {};
  const binary = await (deps.resolveBinary ?? defaultResolveBinary)();
  if (!binary) return {};
  const readVersion = deps.readVersion ?? readCodexCliVersion;
  const { install, checked } = await findInstallMeeting(
    binary,
    floor,
    deps.listInstalls ?? (() => listHarnessInstalls('codex')),
    async (path) => (await readVersion(path)) ?? null,
  );
  if (install) return install.version === null ? {} : { codexCliVersion: install.version, codexBinaryPath: install.path };

  const { target, plan } = await pickUpdateTarget('codex', checked, deps.planFor);
  if (plan.argv && (await (deps.autoUpdateEnabled ?? isHarnessAutoUpdateEnabled)())) return {};
  return { codexCliVersion: target.version!, codexBinaryPath: target.path, codexUpdateCommand: updateCommandOf(plan) };
}

/**
 * The first installed Codex only, whatever else is installed and whether or not
 * an update can run (PAN-6891 D11). A Fly VM installs the version of home's
 * first install, so this is what would run there.
 */
export async function resolveInstalledCodexPolicyContext(
  harness: RuntimeName,
  model: string,
  authMode: AuthMode | undefined,
  deps: CodexPolicyContextDeps = {},
): Promise<HarnessPolicyContext> {
  if (applicableFloor(harness, model, authMode) === undefined) return {};
  const binary = await (deps.resolveBinary ?? defaultResolveBinary)();
  if (!binary) return {};
  const codexCliVersion = await (deps.readVersion ?? readCodexCliVersion)(binary);
  if (codexCliVersion === undefined) return {};
  const { plan } = await pickUpdateTarget('codex', [{ path: binary, version: codexCliVersion }], deps.planFor);
  return { codexCliVersion, codexBinaryPath: binary, codexUpdateCommand: updateCommandOf(plan) };
}
