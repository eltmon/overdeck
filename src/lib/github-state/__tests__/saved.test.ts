import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readSavedState, SAVED_MAX_AGE_MS, StateSaver, writeSavedState, type SavedState } from '../saved.js';

const state: SavedState = {
  'o/r': {
    view: {
      open: { value: [], confirmedAt: 5, restored: false }, finished: null,
      issuesChangedAt: { value: '2026-12-25T10:00:00Z', confirmedAt: 5, restored: false }, defaultBranch: null,
    },
    passed: {},
  },
};
let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'github-saved-'));
  path = join(dir, 'github-quota', 'state.json');
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

it('gives back what was written, marked restored, and leaves no temporary file', async () => {
  await writeSavedState(state, path);
  const { view } = (await readSavedState(path))['o/r']!;
  expect(view.open).toEqual({ value: [], confirmedAt: 5, restored: true });
  expect(view.issuesChangedAt?.restored).toBe(true);
  expect(view.finished).toBeNull();
  expect(await readdir(join(dir, 'github-quota'))).toEqual(['state.json']);
});

it('ignores a missing, damaged, foreign, old or half-written file', async () => {
  expect(await readSavedState(path)).toEqual({});
  await writeSavedState(state, path);
  const file = (over: object) => JSON.stringify({ format: 1, savedAt: Date.now(), repositories: state, ...over });
  for (const text of [
    '{"format":1,', 'null', file({ format: 2 }), file({ savedAt: Date.now() - SAVED_MAX_AGE_MS - 1 }), file({ repositories: { 'o/r': { view: { open: 3 }, passed: {} } } }),
  ]) {
    await writeFile(path, text);
    expect(await readSavedState(path), text).toEqual({});
  }
});

it('writes several changes once', async () => {
  const collect = vi.fn(() => state);
  const saver = new StateSaver(collect, (known) => writeSavedState(known, path));
  saver.schedule();
  saver.schedule();
  await saver.flush();
  await saver.flush();
  expect(collect).toHaveBeenCalledTimes(1);
  expect(Object.keys(await readSavedState(path))).toEqual(['o/r']);
});

it('reads the checks of a commit again whose status was saved without its link', async () => {
  const status = { context: 'go-client/test', state: 'success', at: 1 };
  const passed = { old: { runs: [], statuses: [status] }, new: { runs: [], statuses: [{ ...status, targetUrl: null }] }, none: { runs: [], statuses: [] } };
  await writeSavedState({ 'o/r': { ...state['o/r']!, passed } } as unknown as SavedState, path);
  expect(Object.keys((await readSavedState(path))['o/r']!.passed)).toEqual(['new', 'none']);
});
