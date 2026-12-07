/**
 * Browser-extensions switch (PAN-6048 D-6).
 *
 * Extensions load in eligible profiles unless config.yaml or the machine's managed policy
 * turns them off. The decision follows `decideCookieImport` (cookie-import/policy.ts), in order:
 *
 *   1. An invalid managed policy file turns extensions off (fail closed), naming the file and the reason.
 *   2. A locked managed-policy `browser.extensions` value wins.
 *   3. `browser.extensions` when config.yaml sets it.
 *   4. An unlocked managed-policy value (a default config overrides).
 *   5. On.
 *
 * `locked` is true when the person cannot change the answer from Settings (steps 1 and 2): the
 * settings route refuses a write then with 409 `policy_denied`. `message` says why extensions are
 * off, and is null when they are on.
 */
import type { NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { isInvalidManagedPolicy, readManagedPolicy, type ManagedPolicyResult } from '../../policy/managed-policy.js';
import { readBrowserConfig } from '../config.js';

export type ExtensionsConfig = Pick<NormalizedBrowserConfig, 'extensions' | 'extensionsSet'>;

export interface ExtensionsDecision {
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly message: string | null;
}

export interface ExtensionsPolicyDeps {
  readonly config?: () => ExtensionsConfig;
  readonly readPolicy?: () => Promise<ManagedPolicyResult>;
}

const CONFIG_OFF_MESSAGE =
  'Browser extensions are off. Turn them on in Settings → Browser → Extensions, or set browser.extensions: true in ~/.overdeck/config.yaml.';

/** The effective switch for this machine, given config and the managed policy read. */
export function decideExtensions(config: ExtensionsConfig, policy: ManagedPolicyResult): ExtensionsDecision {
  if (isInvalidManagedPolicy(policy)) {
    return {
      enabled: false,
      locked: true,
      message: `Browser extensions are off because the policy file ${policy.path} can't be read: ${policy.invalid}.`,
    };
  }
  const setting = policy?.settings['browser.extensions'];
  if (policy !== null && setting?.locked) {
    return setting.value
      ? { enabled: true, locked: true, message: null }
      : { enabled: false, locked: true, message: `${policy.organization} turned off browser extensions on this machine.` };
  }
  if (config.extensionsSet) {
    return config.extensions
      ? { enabled: true, locked: false, message: null }
      : { enabled: false, locked: false, message: CONFIG_OFF_MESSAGE };
  }
  if (policy !== null && setting) {
    return setting.value
      ? { enabled: true, locked: false, message: null }
      : {
          enabled: false,
          locked: false,
          message: `${policy.organization} turned off browser extensions by default. Turn them on in Settings → Browser → Extensions.`,
        };
  }
  return { enabled: true, locked: false, message: null };
}

/** Reads config.yaml and the managed policy, then decides. */
export async function readExtensionsPolicy(deps: ExtensionsPolicyDeps = {}): Promise<ExtensionsDecision> {
  const policy = await (deps.readPolicy ?? (() => readManagedPolicy()))();
  const config = (deps.config ?? (() => readBrowserConfig()))();
  return decideExtensions(config, policy);
}
