/** PAN-7249: a crash is named in the activity feed once, after the next start. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { announceLastCrash, crashRecordPath, recordCrash } from '../crash-record.js';

let home: string;
const savedHome = process.env.OVERDECK_HOME;
const report = { at: '2026-12-24T06:59:18.000Z', cause: 'uncaught_exception', version: '1.2.3', uptimeSeconds: 660, pid: 7, message: 'TypeError: boom', detail: 'TypeError: boom\n    at x.ts:1' } as const;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-7249-crash-'));
  process.env.OVERDECK_HOME = home;
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

describe('the crash record', () => {
  it('is announced once with time, version and cause', async () => {
    recordCrash(report);
    const emit = vi.fn(async () => undefined);
    expect(await announceLastCrash(emit)).toBe(true);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      audience: 'feed', level: 'error', details: report.detail,
      message: expect.stringMatching(/crashed at 2026-12-24T06:59:18\.000Z \(version 1\.2\.3.*Cause: TypeError: boom/),
    }));
    expect(await announceLastCrash(emit)).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('stays for the next start when the row could not be stored', async () => {
    recordCrash(report);
    await expect(announceLastCrash(() => Promise.reject(new Error('no store')))).rejects.toThrow('no store');
    expect(await readFile(crashRecordPath(), 'utf8')).toContain('TypeError: boom');
  });

  it('still reports a crash whose record was cut off', async () => {
    await writeFile(crashRecordPath(), '{"at":');
    const emit = vi.fn(async () => undefined);
    expect(await announceLastCrash(emit)).toBe(true);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('could not be read') }));
  });
});
