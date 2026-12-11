/**
 * `pan browser captures` (PAN-6052, P16 of the browser epic PAN-6035, PRD WI-A10): lists the
 * person's screenshots and recordings in `~/.overdeck/browser/captures/`, newest first, or runs
 * retention with `--prune`. Calls the dashboard's capture routes; a failure prints the route's
 * message and exits 1.
 */
import type { BrowserCaptureList } from '@overdeck/contracts';
import type { Command } from 'commander';

import { browserRequest } from './browser-request.js';

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

export async function browserCapturesCommand(options: { json?: boolean; prune?: boolean }): Promise<void> {
  if (options.prune) {
    const answer = await browserRequest('/api/browser/captures/prune', { method: 'POST', body: {} });
    if (!answer) return;
    const removed = (answer.body as { removed: number }).removed;
    console.log(`Removed ${removed} ${removed === 1 ? 'capture' : 'captures'}.`);
    return;
  }
  const answer = await browserRequest('/api/browser/captures', { method: 'GET' });
  if (!answer) return;
  const list = answer.body as BrowserCaptureList;
  if (options.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (list.captures.length === 0) {
    console.log(`No captures in ${list.directory}.`);
    return;
  }
  for (const capture of list.captures) {
    console.log(`${capture.name}  ${capture.kind}  ${formatSize(capture.sizeBytes)}  ${new Date(capture.createdAt).toLocaleString()}`);
  }
  console.log(`${list.count} ${list.count === 1 ? 'capture' : 'captures'}, ${formatSize(list.totalBytes)}, in ${list.directory}`);
}

export function registerBrowserCaptureCommands(browser: Command): void {
  browser
    .command('captures')
    .description('List your browser screenshots and recordings, newest first, or delete old ones with --prune')
    .option('--json', 'Print the list as JSON')
    .option('--prune', 'Delete captures older than browser.capture_retention_days (user and agent captures)')
    .action((options: { json?: boolean; prune?: boolean }) => browserCapturesCommand(options));
}
