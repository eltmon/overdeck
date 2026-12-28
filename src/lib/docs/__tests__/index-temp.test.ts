/** PAN-7770: what a killed build of the documentation index leaves, and who removes it. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { INDEX_TEMP_DIR, isOldIndexTemp, newIndexTempName, removeDeadIndexTemps } from '../index-temp.js';

const HOUR = 60 * 60_000;
let root: string;
let dir: string;
const file = (name: string, hoursOld = 0): string => {
  writeFileSync(join(dir, name), 'x');
  const at = new Date(Date.now() - hoursOld * HOUR); // wall-clock-ok: sets the age of a file
  utimesSync(join(dir, name), at, at);
  return `${INDEX_TEMP_DIR}/${name}`;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'index-temp-'));
  dir = join(root, INDEX_TEMP_DIR);
  mkdirSync(dir);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('removes the files of a dead process, and none of a living one or with another name', async () => {
  const dead = `docs-index.${spawnSync(process.execPath, ['-e', '']).pid}.1.tmp.sqlite`;
  for (const end of ['', '-wal', '-shm', '-journal']) file(`${dead}${end}`);
  const stay = [newIndexTempName(), 'docs-index.sqlite', `my-${dead}`, `${dead}.bak`, 'notes.db'];
  stay.forEach((name) => file(name));
  await removeDeadIndexTemps(dir);
  expect(readdirSync(dir).sort()).toEqual(stay.sort());
  await expect(removeDeadIndexTemps(join(root, 'none'))).resolves.toBeUndefined();
});

it('knows a left-over file by its folder, its name and a day without a change', async () => {
  const name = 'docs-index.12.34.tmp.sqlite';
  expect(await isOldIndexTemp(root, file(name, 25))).toBe(true);
  expect(await isOldIndexTemp(root, file(`${name}-wal`, 25))).toBe(true);
  expect(await isOldIndexTemp(root, file(name, 23))).toBe(false);
  expect(await isOldIndexTemp(root, file('mine.sqlite', 25))).toBe(false);
  file(name, 25);
  expect(await isOldIndexTemp(root, name)).toBe(false);
  expect(await isOldIndexTemp(root, `sub/${INDEX_TEMP_DIR}/${name}`)).toBe(false);
  expect(await isOldIndexTemp(root, `${INDEX_TEMP_DIR}/docs-index.9.9.tmp.sqlite`)).toBe(false);
});
