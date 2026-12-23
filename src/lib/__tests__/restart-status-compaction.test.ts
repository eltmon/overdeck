/** PAN-7054: compacting the restart log never drops an event appended without the lock meanwhile. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hook = vi.hoisted(() => ({ onCompactionWrite: null as null | (() => Promise<void>) }));

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      if (String(args[0]).includes('restart-events.jsonl.') && String(args[0]).endsWith('.tmp')) await hook.onCompactionWrite?.();
    },
  };
});

const { appendFile } = await import('node:fs/promises');
const { readRestartEvents, writeRestartStatus } = await import('../restart-status.js');

const event = (ts: string) => ({ ts, trigger: 'pan restart' as const, success: true, durationMs: 1, attempts: 1 });
let home: string;
let log: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7054-compact-'));
  log = join(home, 'restart-events.jsonl');
  vi.stubEnv('OVERDECK_HOME', home);
  writeFileSync(log, Array.from({ length: 200 }, (_, i) => `${JSON.stringify(event(`old-${i}`))}\n`).join(''));
});
afterEach(() => {
  hook.onCompactionWrite = null;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('keeps an event that lands while the log is being compacted, and compacts on the next write', async () => {
  hook.onCompactionWrite = () => appendFile(log, `${JSON.stringify(event('meanwhile'))}\n`);
  await writeRestartStatus(event('first'));
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(202);
  expect(readdirSync(home).filter((name) => name.endsWith('.tmp'))).toEqual([]);

  hook.onCompactionWrite = null;
  await writeRestartStatus(event('second'));
  const events = await readRestartEvents();
  expect(events).toHaveLength(200);
  expect(events.slice(-3).map(({ ts }) => ts)).toEqual(['first', 'meanwhile', 'second']);
});
