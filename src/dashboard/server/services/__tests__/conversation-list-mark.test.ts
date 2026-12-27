/** PAN-7355: the mark of the conversation list changes exactly when a page would show another list. */
import { expect, it } from 'vitest';

import { conversationListMark, conversationListSince } from '../conversation-list-mark.js';

const rows = () => [{ name: 'a', title: 'A', isWorking: false }, { name: 'b', title: 'B', isWorking: false }];
const markOf = async (next: Record<string, unknown>[]) => conversationListMark(next);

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

it('sends no linked row for a heartbeat, and the row with its latest time when the machine goes offline', async () => {
  const linked = (machineState: string, machineLastSeenAt: string) => [{ name: 'l', machineState, machineLastSeenAt }];
  const { mark } = conversationListSince(linked('online', 't1'), 'new');
  await markOf(rows());
  const heartbeat = conversationListSince(linked('online', 't2'), mark!);
  expect(heartbeat).toEqual({ mark, delta: { changed: [] } });
  const offline = linked('offline', 't3');
  expect(conversationListSince(offline, heartbeat.mark!).delta).toEqual({ changed: offline });
});

it('fails when a name repeats, so that the pages poll', async () => {
  await expect(markOf([{ name: 'a' }, { name: 'a' }])).rejects.toThrow('same name');
});
