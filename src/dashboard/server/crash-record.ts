/**
 * What ended the dashboard, kept for the next start (PAN-7249).
 *
 * `recordCrash` runs while the process ends, so it writes synchronously. It leaves one file with the
 * time, the version, the cause and the stack. After the restart `announceLastCrash` puts it in the
 * activity feed and removes the file; dashboard.log keeps the full text. A process that is killed, or
 * that runs out of memory, leaves no record: no JavaScript runs then. One that ends because nothing
 * reads its output any more leaves none either (`FatalReport.outputClosed`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { emitActivityEntryDurable, type EmitActivityOptions } from '../../lib/activity-logger.js';
import { getBuildInfo } from '../../lib/deploy/build-info.js';
import { getOverdeckHome } from '../../lib/paths.js';
import type { FatalReport } from '../../lib/telemetry/service.js';

const MAX_MESSAGE_LENGTH = 300;

interface CrashRecord extends FatalReport {
  readonly buildCommit: string | null;
}

export function crashRecordPath(): string {
  return join(getOverdeckHome(), 'last-crash.json');
}

export function recordCrash(report: FatalReport): void {
  const record: CrashRecord = { ...report, buildCommit: getBuildInfo().buildCommit };
  mkdirSync(dirname(crashRecordPath()), { recursive: true });
  writeFileSync(crashRecordPath(), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

/** Name the last crash in the feed, once. Call it when the event store is open. True when there was one. */
export async function announceLastCrash(emit: (options: EmitActivityOptions) => Promise<void> = emitActivityEntryDurable): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(crashRecordPath(), 'utf8');
  } catch {
    return false;
  }
  let record: CrashRecord | null = null;
  try {
    record = JSON.parse(text) as CrashRecord;
  } catch {
    // A record that was cut off still says that there was a crash.
  }
  const build = record?.buildCommit ? `, build ${record.buildCommit.slice(0, 9)}` : '';
  await emit({
    ...(record ? { id: `dashboard-crash:${record.at}` } : {}),
    source: 'dashboard',
    level: 'error',
    audience: 'feed',
    message: record
      ? `The dashboard crashed at ${record.at} (version ${record.version}${build}, ${record.uptimeSeconds} s after its start) and was started again. Cause: ${record.message.slice(0, MAX_MESSAGE_LENGTH)}. The stack is in dashboard.log under [crash].`
      : 'The dashboard crashed and was started again. Its crash record could not be read; dashboard.log has the cause under [crash].',
  });
  // Removed only after the row is stored, so a second crash before that point does not lose it.
  await rm(crashRecordPath(), { force: true });
  return true;
}
