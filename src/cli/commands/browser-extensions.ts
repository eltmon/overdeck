/**
 * `pan browser extensions …` and `pan browser extension …` (PAN-6048, P12 of the browser epic
 * PAN-6035, PRD §5.15, §5.16).
 *
 * Operator verbs (plural, the admin routes): `list`, `install`, `load`, `remove`, `reload`,
 * `enable`, `disable`, `pin`, `unpin`, `update`, `on`, `off`. `install` and `load` print the preview
 * and ask `Add "<name>"? [y/N]` unless `--yes`. People approve, agents never do (D-11): `install`,
 * `load`, `enable`, `on`, `update` and `reload --from-folder` refuse when `OVERDECK_AGENT_ID` is set.
 *
 * Agent verbs (singular, Orca's names, the agent routes): `extension list` and `extension reload`,
 * on the profile of your current tab (or `--tab`).
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import type { BrowserExtensionInstallPreview, BrowserExtensionList, BrowserExtensionView } from '@overdeck/contracts';
import type { Command } from 'commander';

import { browserRequest } from './browser-request.js';

export const PEOPLE_ONLY_MESSAGE = 'Extension installs and approvals are for people. Run this from your own terminal.';

/** Test seam: the y/N question. */
export const extensionCliDeps = {
  ask: async (question: string): Promise<boolean> => {
    if (!process.stdin.isTTY) return false;
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await prompt.question(question)).trim());
    } finally {
      prompt.close();
    }
  },
};

/** D-11: true (after printing why) when an agent runs a people-only verb. */
function refusedForAgent(): boolean {
  if (!process.env.OVERDECK_AGENT_ID) return false;
  console.error(PEOPLE_ONLY_MESSAGE);
  process.exitCode = 1;
  return true;
}

const extensionPath = (extensionId: string, verb?: string) => `/api/browser/extensions/${encodeURIComponent(extensionId)}${verb ? `/${verb}` : ''}`;

function sourceLabel(view: Pick<BrowserExtensionView, 'source' | 'sourcePath'>): string {
  return view.source === 'webstore' ? 'Chrome Web Store' : `Unpacked: ${view.sourcePath ?? ''}`;
}

async function listCommand(options: { profile?: string; json?: boolean }): Promise<void> {
  const answer = await browserRequest('/api/browser/extensions', { method: 'GET' });
  if (!answer) return;
  const list = answer.body as BrowserExtensionList;
  if (options.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (!list.status.enabled) console.log(list.status.policy.message ?? 'Browser extensions are off. Turn them on with pan browser extensions on.');
  if (list.extensions.length === 0) {
    console.log('No extensions installed.');
    return;
  }
  for (const view of list.extensions) {
    const on = view.profiles.filter((row) => row.enabled).map((row) => row.profileId);
    const where = options.profile ? (on.includes(options.profile) ? 'on' : 'off') : on.length > 0 ? `on in ${on.join(', ')}` : 'off everywhere';
    const held = view.heldUpdate ? `  update ${view.heldUpdate.version} waits for review` : '';
    console.log(`${view.id}  ${view.name} ${view.version}  ${sourceLabel(view)}  ${where}${held}`);
  }
}

/** Prints the install preview; resolves whether to add it. */
async function confirmPreview(preview: BrowserExtensionInstallPreview, yes: boolean | undefined): Promise<boolean> {
  console.log(`${preview.name} ${preview.version} (${preview.id})`);
  if (preview.warnings.length > 0) {
    console.log('It can:');
    for (const warning of preview.warnings) console.log(`  ${warning}`);
  }
  if (preview.hostAccess.length > 0) console.log(`Site access: ${preview.hostAccess.join(', ')}`);
  if (preview.unsupported.includes('identity')) {
    console.log(`${preview.name} uses Google sign-in (chrome.identity), which Overdeck's browser does not support. Parts of it may not work.`);
  }
  return yes === true || (await extensionCliDeps.ask(`Add "${preview.name}"? [y/N] `));
}

async function installCommand(body: { webstore: string } | { folder: string }, options: { profile?: string; yes?: boolean }): Promise<void> {
  if (refusedForAgent()) return;
  const previewed = await browserRequest('/api/browser/extensions/preview', { method: 'POST', body });
  if (!previewed) return;
  const preview = previewed.body as BrowserExtensionInstallPreview;
  if (!(await confirmPreview(preview, options.yes))) {
    console.log('Not added.');
    return;
  }
  const profileId = options.profile ?? 'default';
  const installed = await browserRequest('/api/browser/extensions', { method: 'POST', body: { previewId: preview.previewId, profileId } });
  if (!installed) return;
  console.log(`Added ${preview.name} and turned it on in profile ${profileId}.`);
}

async function removeCommand(extensionId: string, options: { yes?: boolean }): Promise<void> {
  const listed = await browserRequest('/api/browser/extensions', { method: 'GET' });
  if (!listed) return;
  const view = (listed.body as BrowserExtensionList).extensions.find((entry) => entry.id === extensionId);
  const name = view?.name ?? extensionId;
  if (!options.yes && !(await extensionCliDeps.ask(`Remove "${name}"? Its data in every profile is deleted. [y/N] `))) {
    console.log('Not removed.');
    return;
  }
  if (await browserRequest(extensionPath(extensionId), { method: 'DELETE' })) console.log(`Removed ${name}.`);
}

async function reloadCommand(extensionId: string, options: { fromFolder?: boolean }): Promise<void> {
  if (options.fromFolder && refusedForAgent()) return;
  const answer = await browserRequest(extensionPath(extensionId, 'reload'), { method: 'POST', body: { fromFolder: options.fromFolder === true } });
  if (answer) console.log(`Reloaded ${(answer.body as BrowserExtensionView).name}.`);
}

async function profileStateCommand(extensionId: string, profileId: string, patch: { enabled?: boolean; pinned?: boolean }): Promise<void> {
  if (patch.enabled === true && refusedForAgent()) return;
  const answer = await browserRequest(`${extensionPath(extensionId, 'profiles')}/${encodeURIComponent(profileId)}`, { method: 'PUT', body: patch });
  if (!answer) return;
  const name = (answer.body as BrowserExtensionView).name;
  if (patch.enabled !== undefined) console.log(`${name} is ${patch.enabled ? 'on' : 'off'} in profile ${profileId}.`);
  else console.log(`${name} is ${patch.pinned ? 'pinned' : 'unpinned'} in profile ${profileId}.`);
}

async function updateCommand(options: { check?: boolean; yes?: boolean }): Promise<void> {
  if (refusedForAgent()) return;
  if (options.check) {
    const answer = await browserRequest('/api/browser/extensions/check-updates', { method: 'POST', body: {} });
    if (!answer) return;
    const counts = answer.body as { checked: number; held: number; updated: number };
    console.log(`Checked ${counts.checked}; updated ${counts.updated}; ${counts.held} waiting for review.`);
    return;
  }
  const listed = await browserRequest('/api/browser/extensions', { method: 'GET' });
  if (!listed) return;
  const held = (listed.body as BrowserExtensionList).extensions.filter((view) => view.heldUpdate !== null);
  if (held.length === 0) {
    console.log('No update is waiting for review.');
    return;
  }
  for (const view of held) {
    const update = view.heldUpdate!;
    console.log(`${view.name} ${update.version} needs new access:`);
    for (const warning of update.newWarnings) console.log(`  ${warning}`);
    if (!options.yes && !(await extensionCliDeps.ask(`Update "${view.name}" to ${update.version}? [y/N] `))) continue;
    if (await browserRequest(extensionPath(view.id, 'update'), { method: 'POST', body: {} })) console.log(`Updated ${view.name} to ${update.version}.`);
  }
}

async function switchCommand(enabled: boolean): Promise<void> {
  if (enabled && refusedForAgent()) return;
  const answer = await browserRequest('/api/browser/extensions/settings', { method: 'PUT', body: { enabled } });
  if (answer) console.log(`Browser extensions are ${enabled ? 'on' : 'off'}.`);
}

// ── Agent verbs (Orca's extension list|reload) ─────────────────────────────

async function agentListCommand(options: { tab?: string; json?: boolean }): Promise<void> {
  const answer = await browserRequest(`/api/browser/agent/extensions${options.tab ? `?tabId=${encodeURIComponent(options.tab)}` : ''}`, { method: 'GET' });
  if (!answer) return;
  const body = answer.body as { profileId: string; extensions: Array<{ id: string; name: string; version: string; source: string }> };
  if (options.json) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  if (body.extensions.length === 0) console.log(`No extensions are on in profile ${body.profileId}.`);
  for (const extension of body.extensions) console.log(`${extension.id}  ${extension.name} ${extension.version}  ${extension.source}`);
}

async function agentReloadCommand(extensionId: string, options: { tab?: string }): Promise<void> {
  const answer = await browserRequest(`/api/browser/agent/extensions/${encodeURIComponent(extensionId)}/reload`, {
    method: 'POST',
    body: options.tab ? { tabId: options.tab } : {},
  });
  if (answer) console.log(`Restarted ${extensionId}.`);
}

export function registerBrowserExtensionCommands(browser: Command): void {
  const extensions = browser.command('extensions').description('Manage Manifest V3 extensions in browser profiles (people only for installs and approvals)');
  extensions
    .command('list')
    .description('List installed extensions and the profiles they are on in')
    .option('--profile <id>', 'Show on or off for this profile')
    .option('--json', 'Print the list as JSON')
    .action((options: { profile?: string; json?: boolean }) => listCommand(options));
  extensions
    .command('install <webStoreUrlOrId>')
    .description('Add an extension from the Chrome Web Store (link or 32-letter id)')
    .option('--profile <id>', 'Profile to turn it on in (default: default)')
    .option('--yes', 'Add without asking')
    .action((input: string, options: { profile?: string; yes?: boolean }) => installCommand({ webstore: input }, options));
  extensions
    .command('load <folder>')
    .description('Add an unpacked extension folder on this machine (Overdeck loads a copy)')
    .option('--profile <id>', 'Profile to turn it on in (default: default)')
    .option('--yes', 'Add without asking')
    .action((folder: string, options: { profile?: string; yes?: boolean }) => installCommand({ folder: resolve(folder) }, options));
  extensions
    .command('remove <id>')
    .description('Remove an extension and its data in every profile')
    .option('--yes', 'Remove without asking')
    .action((extensionId: string, options: { yes?: boolean }) => removeCommand(extensionId, options));
  extensions
    .command('reload <id>')
    .description('Restart an extension in open profiles')
    .option('--from-folder', 'Copy an unpacked extension from its folder again first')
    .action((extensionId: string, options: { fromFolder?: boolean }) => reloadCommand(extensionId, options));
  for (const [verb, description, patch] of [
    ['enable', 'Turn an extension on in a profile', { enabled: true }],
    ['disable', 'Turn an extension off in a profile (its data is kept)', { enabled: false }],
    ['pin', 'Pin an extension to the toolbar in a profile', { pinned: true }],
    ['unpin', 'Unpin an extension from the toolbar in a profile', { pinned: false }],
  ] as const) {
    extensions
      .command(`${verb} <id>`)
      .description(description)
      .requiredOption('--profile <id>', 'The profile')
      .action((extensionId: string, options: { profile: string }) => profileStateCommand(extensionId, options.profile, patch));
  }
  extensions
    .command('update')
    .description('Install updates that wait for review, or check the Chrome Web Store now with --check')
    .option('--check', 'Check for updates now')
    .option('--yes', 'Update without asking')
    .action((options: { check?: boolean; yes?: boolean }) => updateCommand(options));
  extensions.command('on').description('Turn browser extensions on (browser.extensions)').action(() => switchCommand(true));
  extensions.command('off').description('Turn browser extensions off; their data is kept').action(() => switchCommand(false));

  const extension = browser.command('extension').description("Agent verbs: list or restart the extensions on in your tab's profile");
  extension
    .command('list')
    .description("List the extensions on in your tab's profile")
    .option('--tab <tabId>', 'The tab (default: your current tab)')
    .option('--json', 'Print the list as JSON')
    .action((options: { tab?: string; json?: boolean }) => agentListCommand(options));
  extension
    .command('reload <id>')
    .description('Restart an extension from its installed folder')
    .option('--tab <tabId>', 'The tab (default: your current tab)')
    .action((extensionId: string, options: { tab?: string }) => agentReloadCommand(extensionId, options));
}
