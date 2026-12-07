/**
 * Preview-tunnel switch (PAN-6050 D-13, D-20; t3code `browserPreviewTunnel`).
 *
 * The door `/ws/browser-desktop-tunnel` lets a desktop app in remote mode open this
 * machine's `localhost` natively. It is on unless config.yaml or the machine's managed
 * policy turns it off. The decision copies `decideCookieImport` (`../cookie-import/policy.ts`)
 * in order:
 *
 *   1. An invalid managed policy file refuses (fail closed), naming the file and the reason.
 *   2. A locked managed-policy `browser.previewTunnel` value wins.
 *   3. `browser.desktop.preview_tunnel` when config.yaml sets it.
 *   4. An unlocked managed-policy value (a config value overrides).
 *   5. On.
 *
 * `locked` is true when config cannot change the answer (cases 1 and 2), so Settings can
 * disable its toggle. `reason` is the sentence the door, the desktop window and Settings
 * show when the tunnel is off; it is `null` when the tunnel is on.
 */
import type { NormalizedBrowserDesktop } from '../../config-yaml/browser.js';
import { isInvalidManagedPolicy, readManagedPolicy, type ManagedPolicyResult } from '../../policy/managed-policy.js';
import { readBrowserConfig } from '../config.js';

export type PreviewTunnelConfig = Pick<NormalizedBrowserDesktop, 'previewTunnel' | 'previewTunnelSet'>;

export interface PreviewTunnelDecision {
  readonly allowed: boolean;
  readonly locked: boolean;
  readonly reason: string | null;
}

export interface PreviewTunnelPolicyDeps {
  readonly config?: () => PreviewTunnelConfig;
  readonly readPolicy?: () => Promise<ManagedPolicyResult>;
}

const CONFIG_OFF_REASON =
  'The preview tunnel is off. Set browser.desktop.preview_tunnel: true in ~/.overdeck/config.yaml to turn it on.';

/** The effective switch for this machine, given config and the managed policy read. */
export function decidePreviewTunnel(config: PreviewTunnelConfig, policy: ManagedPolicyResult): PreviewTunnelDecision {
  if (isInvalidManagedPolicy(policy)) {
    return {
      allowed: false,
      locked: true,
      reason: `The preview tunnel is off because the policy file ${policy.path} can't be read: ${policy.invalid}.`,
    };
  }
  const setting = policy?.settings['browser.previewTunnel'];
  const byPolicy = (value: boolean, locked: boolean): PreviewTunnelDecision => {
    if (value || policy === null) return { allowed: true, locked, reason: null };
    return { allowed: false, locked, reason: `${policy.organization} turned off the preview tunnel on this machine.` };
  };
  if (setting?.locked) return byPolicy(setting.value, true);
  if (config.previewTunnelSet) {
    return config.previewTunnel
      ? { allowed: true, locked: false, reason: null }
      : { allowed: false, locked: false, reason: CONFIG_OFF_REASON };
  }
  if (setting) return byPolicy(setting.value, false);
  return { allowed: true, locked: false, reason: null };
}

/** Reads config.yaml and the managed policy, then decides. */
export async function readPreviewTunnelPolicy(deps: PreviewTunnelPolicyDeps = {}): Promise<PreviewTunnelDecision> {
  const policy = await (deps.readPolicy ?? (() => readManagedPolicy()))();
  const config = (deps.config ?? (() => readBrowserConfig().desktop))();
  return decidePreviewTunnel(config, policy);
}
