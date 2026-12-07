/**
 * `pan browser import-cookies` (PAN-6045, P9 of the browser epic PAN-6035, PRD §5.16, D-15):
 * copy sign-ins from a browser installed on the dashboard's machine, or from a JSON cookie file,
 * into an Overdeck browser profile.
 *
 *   pan browser import-cookies --list [--json]
 *   pan browser import-cookies <source> [--source-profile <dir>] (--into <profileId> | --new <name>)
 *   pan browser import-cookies --file <path> (--into <profileId> | --new <name>)
 *
 * Every verb calls the dashboard's cookie-import routes: check, then run, then the status every
 * 250 ms until the write finishes. A refusal prints the route's message and exits 1. Nothing here
 * prints a cookie value: the routes answer counts and domain names only.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  BROWSER_COOKIE_IMPORT_APP_BOUND_ROW_COPY,
  browserCookieImportFailureCopy,
  type BrowserCookieImportCheck,
  type BrowserCookieImportCheckInput,
  type BrowserCookieImportRunStatus,
  type BrowserCookieImportSource,
  type BrowserCookieImportSourceList,
  type BrowserCookieImportTarget,
} from '@overdeck/contracts';
import type { Command } from 'commander';

import { browserRequest } from './browser-request.js';

export const IMPORT_STATUS_POLL_MS = 250;

export interface ImportCookiesOptions {
  readonly list?: boolean;
  readonly json?: boolean;
  readonly sourceProfile?: string;
  readonly into?: string;
  readonly new?: string;
  readonly file?: string;
}

const usageError = (message: string) => {
  console.error(message);
  process.exitCode = 1;
};

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function blockedCopy(source: BrowserCookieImportSource): string | null {
  if (source.blocked === null) return null;
  if (source.blocked === 'appBoundEncryption') return BROWSER_COOKIE_IMPORT_APP_BOUND_ROW_COPY;
  return browserCookieImportFailureCopy(source.blocked, { browser: source.name }).body;
}

function printSources(list: BrowserCookieImportSourceList): void {
  if (!list.policy.allowed) console.log(list.policy.message ?? 'Cookie import is off.');
  if (list.sources.length === 0) {
    console.log(`No browsers with cookies were found on this machine (${list.machine}).`);
    return;
  }
  console.log(`Browsers on this machine (${list.machine}):`);
  for (const source of list.sources) {
    const blocked = blockedCopy(source);
    const suffix = blocked === null ? '' : `  (blocked: ${blocked})`;
    if (source.profiles.length === 0) console.log(`${source.id}  ${source.name}  —  —${suffix}`);
    for (const profile of source.profiles) {
      const cookies = profile.cookieCount === null ? '—' : String(profile.cookieCount);
      console.log(`${source.id}  ${source.name}  ${profile.directory} (${profile.name})  ${cookies}${suffix}`);
    }
  }
  if (list.lastImport) {
    const date = list.lastImport.importedAt.slice(0, 10);
    console.log(
      `Last import: ${list.lastImport.imported} cookies from ${list.lastImport.sourceLabel} into ${list.lastImport.profileName} on ${date}.`,
    );
  }
}

export function doneCopy(status: BrowserCookieImportRunStatus): string {
  const result = status.result;
  if (result === null) return 'The import finished.';
  if (result.skipped === 0) return `Imported ${result.imported} cookies into ${result.profileName}.`;
  return `Imported ${result.imported} cookies into ${result.profileName}. Skipped ${result.skipped}: ${result.skippedGoogle} Google, ${result.skippedInvalid} invalid.`;
}

/** The check input, or null after printing why it cannot be built. */
async function checkInput(source: string | undefined, options: ImportCookiesOptions): Promise<BrowserCookieImportCheckInput | null> {
  if (options.file !== undefined) {
    let text: string;
    try {
      text = await readFile(options.file, 'utf8');
    } catch (error) {
      usageError(`Could not read ${options.file}: ${(error as NodeJS.ErrnoException).code ?? 'error'}.`);
      return null;
    }
    return { kind: 'file', fileName: basename(options.file), text };
  }
  if (source === undefined) return null;
  let profileDirectory = options.sourceProfile;
  if (profileDirectory === undefined) {
    const answer = await browserRequest('/api/browser/cookie-import/sources', { method: 'GET' });
    if (!answer) return null;
    const listed = (answer.body as BrowserCookieImportSourceList).sources.find((candidate) => candidate.id === source);
    const first = listed?.profiles[0];
    if (listed === undefined || first === undefined) {
      usageError(browserCookieImportFailureCopy('notInstalled', { browser: source }).body);
      return null;
    }
    profileDirectory = first.directory;
  }
  return { kind: 'browser', sourceId: source as Extract<BrowserCookieImportCheckInput, { kind: 'browser' }>['sourceId'], profileDirectory };
}

export async function browserImportCookiesCommand(source: string | undefined, options: ImportCookiesOptions): Promise<void> {
  if (options.list) {
    const answer = await browserRequest('/api/browser/cookie-import/sources', { method: 'GET' });
    if (!answer) return;
    const list = answer.body as BrowserCookieImportSourceList;
    if (options.json) console.log(JSON.stringify(list, null, 2));
    else printSources(list);
    return;
  }
  if ((source === undefined) === (options.file === undefined)) {
    usageError('Give a browser (for example chrome) or --file <path>, not both. Run `pan browser import-cookies --list` to see the browsers.');
    return;
  }
  if ((options.into === undefined) === (options.new === undefined)) {
    usageError('Choose the target profile with --into <profileId> or --new <name> (one of them).');
    return;
  }
  const target: BrowserCookieImportTarget =
    options.into !== undefined ? { kind: 'existing', profileId: options.into } : { kind: 'new', name: options.new ?? '' };

  const input = await checkInput(source, options);
  if (input === null) return;
  const checked = await browserRequest('/api/browser/cookie-import/check', { method: 'POST', body: input });
  if (!checked) return;
  const check = checked.body as BrowserCookieImportCheck;
  console.log(
    `Checked ${check.sourceLabel}: ${check.importable} cookies to import, ${check.skippedGoogle} Google and ${check.skippedInvalid} invalid skipped.`,
  );

  const started = await browserRequest(`/api/browser/cookie-import/${encodeURIComponent(check.checkId)}/run`, {
    method: 'POST',
    body: { target },
  });
  if (!started) return;
  let status = started.body as BrowserCookieImportRunStatus;
  while (status.state === 'running') {
    await delay(IMPORT_STATUS_POLL_MS);
    const answer = await browserRequest(`/api/browser/cookie-import/${encodeURIComponent(check.checkId)}`, { method: 'GET' });
    if (!answer) return;
    status = answer.body as BrowserCookieImportRunStatus;
  }
  if (status.state === 'failed') {
    usageError(status.failure?.message ?? 'The import failed.');
    return;
  }
  console.log(doneCopy(status));
}

export function registerBrowserImportCookiesCommand(browser: Command): void {
  browser
    .command('import-cookies [source]')
    .description('Copy sign-ins from a browser on this machine, or a JSON cookie file, into a browser profile')
    .option('--list', 'List the browsers and profiles cookies can be imported from')
    .option('--json', 'With --list, print the list as JSON')
    .option('--source-profile <dir>', 'The browser profile to read (default: its first profile)')
    .option('--file <path>', 'Import a JSON cookie file (Cookie-Editor or Playwright storage state)')
    .option('--into <profileId>', 'Import into this existing Overdeck profile')
    .option('--new <name>', 'Import into a new Overdeck profile with this name')
    .action((source: string | undefined, options: ImportCookiesOptions) => browserImportCookiesCommand(source, options));
}
