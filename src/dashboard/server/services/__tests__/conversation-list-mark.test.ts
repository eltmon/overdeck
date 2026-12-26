/** PAN-7355: the mark of the conversation list changes exactly when a page would show another list. */
import { expect, it, vi } from 'vitest';

const list = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock('../conversation-list-merged.js', () => ({ getMergedConversationList: async () => list.rows }));

import { conversationListMark, conversationListSince } from '../conversation-list-mark.js';

const rows = () => [{ name: 'a', title: 'A', isWorking: false }, { name: 'b', title: 'B', isWorking: false }];
const markOf = (next: Record<string, unknown>[]) => { list.rows = next; return conversationListMark(); };

it('keeps the mark for the same rows, and changes it for a changed row, a new order, a new row and a removed one', async () => {
  const marks = [await markOf(rows())];
  expect(await markOf(rows())).toBe(marks[0]);
  marks.push(await markOf(rows().map((row) => ({ ...row, isWorking: true }))));
  marks.push(await markOf(rows()));
  marks.push(await markOf(rows().reverse()));
  marks.push(await markOf([...rows(), { name: 'c' }]));
  marks.push(await markOf(rows()));
  expect(new Set(marks).size).toBe(marks.length);
});

it('keeps the mark while a linked machine only sends heartbeats, and changes it when the machine goes offline', async () => {
  const linked = (machineState: string, machineLastSeenAt: string) => [...rows(), { name: 'l', machineState, machineLastSeenAt }];
  const online = await markOf(linked('online', 't1'));
  expect(await markOf(linked('online', 't2'))).toBe(online);
  expect(await markOf(linked('offline', 't2'))).not.toBe(online);
});

it('leaves the marks that pages hold alone, so a page still gets the new time', async () => {
  const held = [{ name: 'l', machineLastSeenAt: 't1' }];
  const { mark } = conversationListSince(held, 'new');
  await markOf(rows());
  const next = [{ name: 'l', machineLastSeenAt: 't2' }];
  expect(conversationListSince(next, mark!).delta).toEqual({ changed: next });
});

it('fails when a name repeats, so that the pages poll', async () => {
  await expect(markOf([{ name: 'a' }, { name: 'a' }])).rejects.toThrow('same name');
});
