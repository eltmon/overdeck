/**
 * `pan browser identity`, `sites`, `site <verb>`, `cert <verb>` and `permission` (PAN-6044, P8
 * of the browser epic PAN-6035, PRD §5.14): the browser identity mode, per-site permissions,
 * zoom and appearance, trusted certificates and answers to a tab's permission request. Every
 * verb calls the dashboard's browser routes; a failure prints the route's message and exits 1.
 */
import type { Command } from 'commander';

import { browserRequest, tabLine, tabPath, type TabSnapshot } from './browser-request.js';

const IDENTITY_LABELS: Readonly<Record<string, string>> = { standard: 'Standard', chrome: 'Chrome-compatible' };
const PERMISSION_DECISIONS = ['allow', 'block', 'ask'];
const APPEARANCES = ['system', 'light', 'dark'];

interface SiteSettings {
  readonly profileId: string;
  readonly permissions: ReadonlyArray<{ readonly origin: string; readonly permission: string; readonly decision: string }>;
  readonly display: ReadonlyArray<{ readonly site: string; readonly zoomPercent: number | null; readonly appearance: string | null }>;
  readonly certificates: ReadonlyArray<{
    readonly id: string;
    readonly origin: string;
    readonly error: string;
    readonly issuer: string;
    readonly validTo: string | null;
  }>;
}

const usageError = (message: string) => {
  console.error(message);
  process.exitCode = 1;
};

export async function browserIdentityCommand(mode: string | undefined): Promise<void> {
  if (mode === undefined) {
    const answer = await browserRequest('/api/browser/settings', { method: 'GET' });
    if (answer) {
      const identity = (answer.body as { identity: string }).identity;
      console.log(`Browser identity: ${IDENTITY_LABELS[identity] ?? identity} (${identity})`);
    }
    return;
  }
  if (!Object.hasOwn(IDENTITY_LABELS, mode)) return usageError('Give the identity as standard or chrome.');
  const answer = await browserRequest('/api/browser/settings', { method: 'PUT', body: { identity: mode } });
  if (answer) console.log(`Browser identity: ${IDENTITY_LABELS[mode]}. Takes effect for new tabs.`);
}

export async function browserSitesCommand(options: { profile?: string; json?: boolean }): Promise<void> {
  const profileId = options.profile ?? 'default';
  const answer = await browserRequest(`/api/browser/sites?profile=${encodeURIComponent(profileId)}`, { method: 'GET' });
  if (!answer) return;
  const settings = answer.body as SiteSettings;
  if (options.json) {
    console.log(JSON.stringify(settings, null, 2));
    return;
  }
  console.log(`Site settings of profile ${settings.profileId}`);
  console.log('Permissions:');
  if (settings.permissions.length === 0) console.log('  No site has a saved permission decision.');
  for (const row of settings.permissions) console.log(`  ${row.origin}  ${row.permission}  ${row.decision}`);
  console.log('Zoom and appearance:');
  if (settings.display.length === 0) console.log('  No site has its own zoom or appearance.');
  for (const row of settings.display) {
    console.log(`  ${row.site}  zoom ${row.zoomPercent === null ? 'default' : `${row.zoomPercent}%`}  appearance ${row.appearance ?? 'default'}`);
  }
  console.log('Trusted certificates:');
  if (settings.certificates.length === 0) console.log('  No certificate is trusted.');
  for (const row of settings.certificates) {
    console.log(`  ${row.id}  ${row.origin}  ${row.error}  ${row.issuer}${row.validTo ? `  until ${row.validTo}` : ''}`);
  }
}

export async function browserSitePermissionCommand(
  origin: string,
  permission: string,
  decision: string,
  options: { profile?: string },
): Promise<void> {
  if (!PERMISSION_DECISIONS.includes(decision)) return usageError('Give the decision as allow, block or ask.');
  const answer = await browserRequest('/api/browser/sites/permissions', {
    method: 'PUT',
    body: { profileId: options.profile ?? 'default', origin, permission, decision },
  });
  if (answer) console.log(decision === 'ask' ? `${origin} will ask for ${permission} again.` : `${origin}: ${permission} ${decision}ed.`);
}

async function putDisplay(site: string, value: Record<string, unknown>, profile: string | undefined): Promise<SiteSettings | null> {
  const answer = await browserRequest('/api/browser/sites/display', {
    method: 'PUT',
    body: { profileId: profile ?? 'default', site, ...value },
  });
  return answer ? (answer.body as SiteSettings) : null;
}

export async function browserSiteZoomCommand(site: string, percent: string, options: { profile?: string }): Promise<void> {
  const zoomPercent = percent === 'reset' ? null : Number(percent.replace(/%$/, ''));
  if (zoomPercent !== null && !Number.isFinite(zoomPercent)) return usageError('Give the zoom as a percent, such as 125, or reset.');
  const settings = await putDisplay(site, { zoomPercent }, options.profile);
  if (!settings) return;
  const stored = settings.display.find((row) => row.site === site.toLowerCase())?.zoomPercent ?? null;
  console.log(stored === null ? `${site} uses the default zoom.` : `${site} zooms to ${stored}%.`);
}

export async function browserSiteAppearanceCommand(site: string, appearance: string, options: { profile?: string }): Promise<void> {
  if (appearance !== 'reset' && !APPEARANCES.includes(appearance)) return usageError('Give the appearance as system, light, dark or reset.');
  const settings = await putDisplay(site, { appearance: appearance === 'reset' ? null : appearance }, options.profile);
  if (settings) console.log(appearance === 'reset' ? `${site} uses the default appearance.` : `${site} appears ${appearance}.`);
}

export async function browserCertForgetCommand(id: string): Promise<void> {
  const answer = await browserRequest(`/api/browser/sites/certificates/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!answer) return;
  const { reloadedTabs } = answer.body as { reloadedTabs: number };
  console.log(`Forgot the certificate; ${reloadedTabs} open tab${reloadedTabs === 1 ? '' : 's'} will load again.`);
}

interface CertificateFailure {
  readonly origin: string;
  readonly error: string;
  readonly trustable: boolean;
  readonly reason: string | null;
  readonly issuer: string | null;
  readonly subject: string | null;
  readonly validTo: string | null;
  readonly fingerprint256: string | null;
  readonly spki256: string | null;
}

/** Shows the certificate the tab failed on, then trusts exactly that one (the server re-checks it). */
export async function browserCertTrustCommand(tabId: string): Promise<void> {
  const current = await browserRequest(tabPath(tabId), { method: 'GET' });
  if (!current) return;
  const failure = (current.body as { certificateError?: CertificateFailure }).certificateError;
  if (failure === undefined) return usageError(`Tab ${tabId} has no certificate failure to trust.`);
  if (!failure.trustable || failure.fingerprint256 === null) return usageError(failure.reason ?? 'This certificate cannot be trusted.');
  console.log(`Trusting ${failure.origin} (${failure.error}) for this tab's profile:`);
  console.log(`  issuer ${failure.issuer ?? '—'}, subject ${failure.subject ?? '—'}${failure.validTo ? `, valid until ${failure.validTo}` : ''}`);
  console.log(`  SHA-256 ${failure.fingerprint256}`);
  console.log(`  public key (SPKI) ${failure.spki256 ?? '—'}`);
  const answer = await browserRequest(tabPath(tabId, 'certificate/trust'), {
    method: 'POST',
    body: { origin: failure.origin, fingerprint256: failure.fingerprint256 },
  });
  if (answer) console.log(tabLine(answer.body as TabSnapshot));
}

export async function browserPermissionCommand(tabId: string, decision: string, options: { remember?: boolean }): Promise<void> {
  if (!['allow', 'block', 'dismiss'].includes(decision)) return usageError('Give the answer as allow, block or dismiss.');
  const current = await browserRequest(tabPath(tabId), { method: 'GET' });
  if (!current) return;
  const request = (current.body as { permissionRequest?: { requestId: string; origin: string; permission: string } }).permissionRequest;
  if (request === undefined) return usageError(`No permission request is waiting on tab ${tabId}.`);
  const answer = await browserRequest(tabPath(tabId, 'permission'), {
    method: 'POST',
    body: { requestId: request.requestId, decision, remember: options.remember === true },
  });
  if (answer) console.log(`${request.origin}: ${request.permission} ${decision === 'dismiss' ? 'dismissed' : `${decision}ed`}.`);
}

export function registerBrowserSiteCommands(browser: Command): void {
  browser
    .command('identity [mode]')
    .description('Show or set the browser identity: standard or chrome (Chrome-compatible); applies to new tabs')
    .action((mode: string | undefined) => browserIdentityCommand(mode));

  browser
    .command('sites')
    .description("List a profile's site permissions, zoom and appearance, and trusted certificates")
    .option('--profile <id>', 'The profile (default: default)')
    .option('--json', 'Print the settings as JSON')
    .action((options: { profile?: string; json?: boolean }) => browserSitesCommand(options));

  const site = browser.command('site').description("Change a site's permission, zoom or appearance in a profile");

  site
    .command('permission <origin> <permission> <decision>')
    .description('allow, block or ask (forget the decision) for camera, microphone, geolocation, notifications or clipboard-read')
    .option('--profile <id>', 'The profile (default: default)')
    .action((origin: string, permission: string, decision: string, options: { profile?: string }) =>
      browserSitePermissionCommand(origin, permission, decision, options),
    );

  site
    .command('zoom <site> <percent>')
    .description('Zoom a site (host with an optional port, such as localhost:6006) to a percent, or reset')
    .option('--profile <id>', 'The profile (default: default)')
    .action((siteName: string, percent: string, options: { profile?: string }) => browserSiteZoomCommand(siteName, percent, options));

  site
    .command('appearance <site> <appearance>')
    .description('Show a site as system, light or dark, or reset')
    .option('--profile <id>', 'The profile (default: default)')
    .action((siteName: string, appearance: string, options: { profile?: string }) =>
      browserSiteAppearanceCommand(siteName, appearance, options),
    );

  const cert = browser.command('cert').description('Trust or forget a certificate for a profile');

  cert
    .command('forget <id>')
    .description('Forget a trusted certificate; the profile restarts so its tabs check the certificate again')
    .action((id: string) => browserCertForgetCommand(id));

  cert
    .command('trust <tabId>')
    .description("Trust the certificate the tab failed on, for the tab's profile, and load the page")
    .action((tabId: string) => browserCertTrustCommand(tabId));

  browser
    .command('permission <tabId> <decision>')
    .description("Answer the tab's waiting permission request: allow, block or dismiss")
    .option('--remember', 'Remember the answer for this profile')
    .action((tabId: string, decision: string, options: { remember?: boolean }) => browserPermissionCommand(tabId, decision, options));
}
