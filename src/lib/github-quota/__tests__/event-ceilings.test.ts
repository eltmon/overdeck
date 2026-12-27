/** PAN-7501: the list of ceilings in `scripts/`, and the file that the ended events leave. */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cutEventRecords, EVENT_RECORDS_KEPT, eventRecordsPath, readGitHubEvents, recordGitHubEvent } from '../event-record.js';
import { GITHUB_EVENT_CEILINGS } from '../event.js';

const LIST = new URL('../../../../scripts/github-event-ceilings.txt', import.meta.url);

describe('the ceilings of the events (PAN-7501)', () => {
  it('are the same in the code and in the list that only goes down', () => {
    const rows = readFileSync(LIST, 'utf-8').split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#')).map((line) => line.trim().split(/\s+/));
    expect(Object.fromEntries(rows.map(([count, kind]) => [kind, Number(count)]))).toEqual(GITHUB_EVENT_CEILINGS);
  });
});

describe('the lines of the ended events (PAN-7501)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'event-records-'));
    vi.stubEnv('OVERDECK_HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const line = (index: number) => ({ kind: 'review', subject: `PAN-${index}`, requests: 1, ceiling: 14, endedAt: index, from: 'server' as const });

  it('are cut to the newest 500 by the server, and are left alone below that', async () => {
    await cutEventRecords();
    for (let index = 1; index <= 3; index += 1) await recordGitHubEvent(line(index));
    await cutEventRecords();
    expect(readGitHubEvents(0).map(({ subject }) => subject)).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);
    appendFileSync(eventRecordsPath(), Array.from({ length: 597 }, (_, index) => `${JSON.stringify(line(index + 4))}\n`).join(''));
    await cutEventRecords();
    const kept = readGitHubEvents(0);
    expect(kept).toHaveLength(EVENT_RECORDS_KEPT);
    expect([kept[0]!.subject, kept.at(-1)!.subject]).toEqual(['PAN-101', 'PAN-600']);
  });

  it('are read from a point in time on, without the broken ones', async () => {
    expect(readGitHubEvents(0)).toEqual([]);
    await recordGitHubEvent(line(1));
    appendFileSync(eventRecordsPath(), 'half a li\n{"kind":"review"}\n');
    await recordGitHubEvent(line(5));
    expect(readGitHubEvents(0)).toHaveLength(2);
    expect(readGitHubEvents(5)).toEqual([line(5)]);
  });
});
