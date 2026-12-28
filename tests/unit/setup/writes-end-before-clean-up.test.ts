/** PAN-7760: the runner waits for the writes of a test before the test clears up, and a removal that meets one is always red. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writesHaveEnded } from '../../helpers/writes-have-ended.js';
import { RUNNING_WRITES } from '../../setup/running-writes.js';

const running = (globalThis as Record<symbol, unknown>)[RUNNING_WRITES] as Map<Promise<unknown>, string>;
const BIG = 'x'.repeat(512 * 1024);
let home: string;
let chain: Promise<void> | null;

/** As the ledger does it: a folder, then one line after the other, and nobody waits. */
function writeBehind(folder = join(home, 'quota'), lines = 12): void {
  chain = mkdir(folder, { recursive: true }).then(async () => {
    for (let line = 0; line < lines; line += 1) await appendFile(join(folder, 'ledger'), BIG);
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'writes-end-'));
  chain = null;
});

describe('after a test', () => {
  /** What each afterEach found. A failure in it would not show for the test that has to fail. */
  const found: Array<{ bytes: number; isGone: boolean }> = [];
  afterEach(() => {
    const bytes = chain ? readFileSync(join(home, 'quota', 'ledger')).length : 0;
    rmSync(home, { recursive: true, force: true });
    found.push({ bytes, isGone: !existsSync(home) });
  });

  it('that writes and does not wait', () => { writeBehind(); });
  it.fails('that fails meanwhile', () => {
    writeBehind();
    throw new Error('red on purpose');
  });
  it('the whole chain of writes had ended before the afterEach of both', () => {
    // CI runs a failed test once more, so there can be more than two.
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found).toEqual(found.map(() => ({ bytes: 12 * BIG.length, isGone: true })));
  });
});

describe('the removal of a folder', () => {
  afterEach(async () => {
    await chain;
    rmSync(home, { recursive: true, force: true });
  });

  it('is red while something is written in it, and names the file, with rm and with rmSync', async () => {
    writeBehind();
    const said = /\[test-guard\] .*quota is still being written while the test removes .*writes-end-/;
    expect(() => rmSync(home, { recursive: true, force: true })).toThrow(said);
    await expect(rm(home, { recursive: true, force: true })).rejects.toThrow(said);
  });

  it('goes through while something is written elsewhere, also in a folder whose name begins the same', async () => {
    const other = mkdtempSync(join(tmpdir(), 'writes-end-other-'));
    writeBehind();
    expect(() => rmSync(other, { recursive: true })).not.toThrow();
    await mkdir(join(home, 'quo'));
    expect(() => rmSync(join(home, 'quo'), { recursive: true })).not.toThrow();
  });

  it('goes through after a wait', async () => {
    writeBehind();
    await writesHaveEnded();
    expect(() => rmSync(join(home, 'quota'), { recursive: true })).not.toThrow();
  });
});

it('a write that never ends does not hold the runner for ever', async () => {
  const never = new Promise(() => undefined);
  running.set(never, join(home, 'never'));
  try {
    await expect(writesHaveEnded(60)).resolves.toBeUndefined();
  } finally {
    running.delete(never);
    rmSync(home, { recursive: true, force: true });
  }
});

it('a write that failed is over', async () => {
  await expect(writeFile(join(home, 'missing', 'file'), 'x')).rejects.toThrow('ENOENT');
  await writesHaveEnded();
  expect([...running.values()].filter((path) => path.startsWith(home))).toEqual([]);
  rmSync(home, { recursive: true, force: true });
});

it('a write that nobody waits for and that fails is still reported as unhandled', async () => {
  const listeners = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  try {
    const reported = new Promise((resolve) => { process.once('unhandledRejection', resolve); });
    void appendFile(join(home, 'missing', 'file'), 'x');
    await expect(reported).resolves.toMatchObject({ code: 'ENOENT' });
  } finally {
    process.removeAllListeners('unhandledRejection');
    for (const listener of listeners) process.on('unhandledRejection', listener);
    rmSync(home, { recursive: true, force: true });
  }
});
