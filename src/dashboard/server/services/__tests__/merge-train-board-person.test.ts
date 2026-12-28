/** PAN-7668: the page of a person does not share the read of the board that a tab started. */
import { expect, it, vi } from 'vitest';

const listProjects = vi.hoisted(() => vi.fn(() => []));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...(await original<object>()), listProjectsSync: listProjects }));

import { asAsked } from '../../../../lib/network/network-call.js';
import { getMergeTrainBoard, invalidateMergeTrainBoardCache } from '../merge-train-board.js';

it('tabs share one read, people share one of their own, and a write drops both', async () => {
  const all = () => Promise.all([getMergeTrainBoard(), getMergeTrainBoard(), asAsked(() => getMergeTrainBoard()), asAsked(() => getMergeTrainBoard())]);
  const boards = await all();
  expect(new Set(boards).size).toBe(2);
  expect(boards[2]).toBe(boards[3]);
  expect(await getMergeTrainBoard()).toBe(boards[0]);
  invalidateMergeTrainBoardCache();
  expect((await all()).some((board) => boards.includes(board))).toBe(false);
});
