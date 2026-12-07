/**
 * Cookie-import switch (PAN-6045 D-10, t3code `browserCookieImport`).
 *
 * Cookie import is on unless config.yaml or the machine's managed policy turns it
 * off. The decision, in order:
 *
 *   1. An invalid managed policy file refuses (fail closed), naming the file and the reason.
 *   2. A locked managed-policy `browser.cookieImport` value wins.
 *   3. `browser.cookie_import` when config.yaml sets it.
 *   4. An unlocked managed-policy value (a default config overrides).
 *   5. On.
 *
 * The answer carries the approved refusal copy (PRD §5.13 `policyDenied`), so the
 * routes, the CLI and Settings show the same words. There is no Settings toggle.
 */
import { browserCookieImportFailureCopy, type BrowserCookieImportPolicy } from '@overdeck/contracts';
import type { NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { isInvalidManagedPolicy, readManagedPolicy, type ManagedPolicyResult } from '../../policy/managed-policy.js';
import { readBrowserConfig } from '../config.js';

export type CookieImportConfig = Pick<NormalizedBrowserConfig, 'cookieImport' | 'cookieImportSet'>;

export interface CookieImportPolicyDeps {
  readonly config?: () => CookieImportConfig;
  readonly readPolicy?: () => Promise<ManagedPolicyResult>;
}

const ALLOWED: BrowserCookieImportPolicy = { allowed: true, message: null, organization: null, supportUrl: null };

/** The effective switch for this machine, given config and the managed policy read. */
export function decideCookieImport(config: CookieImportConfig, policy: ManagedPolicyResult): BrowserCookieImportPolicy {
  if (isInvalidManagedPolicy(policy)) {
    const { body } = browserCookieImportFailureCopy('policyDenied', { path: policy.path, detail: policy.invalid });
    return { allowed: false, message: body, organization: null, supportUrl: null };
  }
  const setting = policy?.settings['browser.cookieImport'];
  const byPolicy = (value: boolean): BrowserCookieImportPolicy => {
    if (value || policy === null) return ALLOWED;
    const { body } = browserCookieImportFailureCopy('policyDenied', { organization: policy.organization });
    return { allowed: false, message: body, organization: policy.organization, supportUrl: policy.supportUrl };
  };
  if (setting?.locked) return byPolicy(setting.value);
  if (config.cookieImportSet) {
    if (config.cookieImport) return ALLOWED;
    return { allowed: false, message: browserCookieImportFailureCopy('policyDenied', {}).body, organization: null, supportUrl: null };
  }
  if (setting) return byPolicy(setting.value);
  return ALLOWED;
}

/** Reads config.yaml and the managed policy, then decides. */
export async function readCookieImportPolicy(deps: CookieImportPolicyDeps = {}): Promise<BrowserCookieImportPolicy> {
  const policy = await (deps.readPolicy ?? (() => readManagedPolicy()))();
  const config = (deps.config ?? (() => readBrowserConfig()))();
  return decideCookieImport(config, policy);
}
