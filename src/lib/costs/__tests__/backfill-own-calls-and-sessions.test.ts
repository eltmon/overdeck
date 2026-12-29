/**
 * PAN-7899: the cost backfill leaves out Overdeck's own background calls, and reads only the sessions that a person chose.
 * DbLive resolves the database path at module load, so each test sets HOME and OVERDECK_HOME before a dynamic import.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const T0 = Date.parse('2026-12-21T12:00:00Z');
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7899-')));
  mkdirSync(join(home, '.overdeck/costs'), { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const folderOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9-]/g, '-');
/** A transcript with one line for each request; the input tokens tell the replies apart. */
function transcript(folder: string, session: string, inputs: number[], subagent?: string): void {
  const base = join(home, '.claude/projects', folder);
  const path = subagent ? join(base, session, 'subagents', `agent-${subagent}.jsonl`) : join(base, `${session}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, inputs.map((input) => `${JSON.stringify({
    type: 'assistant', requestId: `req_${input}`, timestamp: new Date(T0 + input * 1000).toISOString(),
    message: { id: `msg_${input}`, model: 'claude-haiku-4-5-20251001', usage: { input_tokens: input, output_tokens: 20 } },
  })}\n`).join(''));
}

async function load() {
  const { reconcile } = await import('../reconciler.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const db = getOverdeckDatabase();
  return {
    db,
    backfill: (opts: { dryRun?: boolean; sessions?: string[] } = {}) => reconcile({ includePi: false, ...opts }),
    stored: () => (db.prepare('SELECT input FROM cost_events ORDER BY input').all() as Array<{ input: number }>).map((row) => row.input),
  };
}

describe("the cost backfill and Overdeck's own background calls", () => {
  it('adds none of their replies and counts their transcripts', async () => {
    transcript(folderOf(join(home, '.overdeck/tmp/background-ai')), id(1), [100]);
    transcript(folderOf(join(home, '.overdeck/tmp/background-ai')), id(2), [200, 300]);
    transcript('-home-u-proj', id(3), [400]);
    const { backfill, stored } = await load();

    expect(await backfill({ dryRun: true })).toMatchObject({ eventsImported: 1, ownCalls: 2 });
    expect(await backfill()).toMatchObject({ eventsImported: 1, ownCalls: 2, sessionsScanned: 1, errors: [] });
    expect(stored()).toEqual([400]);
  });

  it('finds them also when the Overdeck home is reached through a link', async () => {
    mkdirSync(join(home, 'disk/tmp/background-ai'), { recursive: true });
    symlinkSync(join(home, 'disk'), join(home, 'link'));
    process.env.OVERDECK_HOME = join(home, 'link');
    mkdirSync(join(home, 'disk/costs'), { recursive: true });
    transcript(folderOf(join(home, 'disk/tmp/background-ai')), id(1), [100]);
    const { backfill, stored } = await load();

    expect(await backfill()).toMatchObject({ eventsImported: 0, ownCalls: 1 });
    expect(stored()).toEqual([]);
  });

  it('still adds a session of a folder whose name only begins like theirs', async () => {
    transcript(`${folderOf(join(home, '.overdeck/tmp/background-ai'))}-notes`, id(1), [100]);
    const { backfill, stored } = await load();

    expect(await backfill()).toMatchObject({ eventsImported: 1, ownCalls: 0 });
    expect(stored()).toEqual([100]);
  });
});

describe('the cost backfill with a choice of sessions', () => {
  it('adds only the replies of the chosen session and of its subagents', async () => {
    transcript('-home-u-proj', id(1), [100]);
    transcript('-home-u-proj', id(1), [200], 'a');
    transcript('-home-u-proj', id(2), [300]);
    transcript('-home-u-proj', id(2), [400], 'b');
    const { backfill, stored } = await load();

    expect(await backfill({ sessions: [id(1)] })).toMatchObject({ eventsImported: 2, sessionsScanned: 2, sessionsFound: [id(1)] });
    expect(stored()).toEqual([100, 200]);
    expect(await backfill()).toMatchObject({ eventsImported: 2, sessionsFound: [] });
    expect(stored()).toEqual([100, 200, 300, 400]);
  });

  it('adds a missing reply of a transcript that counts as read, once', async () => {
    transcript('-home-u-proj', id(1), [100, 200]);
    const { db, backfill, stored } = await load();
    await backfill();
    db.prepare('DELETE FROM cost_events WHERE input = 200').run();

    expect(await backfill()).toMatchObject({ eventsImported: 0, cacheSkipped: 1 });
    expect(await backfill({ sessions: [id(1)] })).toMatchObject({ eventsImported: 1 });
    expect(await backfill({ sessions: [id(1)] })).toMatchObject({ eventsImported: 0 });
    expect(stored()).toEqual([100, 200]);
  });

  it('says which of the chosen sessions have a transcript', async () => {
    transcript('-home-u-proj', id(1), [100]);
    const { backfill } = await load();

    expect((await backfill({ dryRun: true, sessions: [id(1), id(9)] })).sessionsFound).toEqual([id(1)]);
  });
});
