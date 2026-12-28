import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MessagesTimelineRow } from '../../MessagesTimeline.logic';
import { useTimelineJump, type TimelineJumpRequest } from '../useTimelineJump';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const row = (i: number): MessagesTimelineRow => ({
  kind: 'message', id: `row-${i}`, createdAt: at(i),
  message: { id: `m${i}`, role: 'user', text: `${i}`, createdAt: at(i) },
} as MessagesTimelineRow);
const divider = (i: number, id: string): MessagesTimelineRow =>
  ({ kind: 'compact-boundary', id: `row-${id}`, createdAt: at(i), boundary: { id, timestamp: at(i) } } as MessagesTimelineRow);
const jump = (nonce: number, i: number, extra: Partial<TimelineJumpRequest> = {}): TimelineJumpRequest => ({ nonce, messageId: `m${i}`, ...extra });

function setup(initial: { request: TimelineJumpRequest | null; rows: MessagesTimelineRow[]; hasOlder?: boolean }) {
  const finishers: Array<(found: boolean) => void> = [];
  const loadOlderUntil = vi.fn(() => new Promise<boolean>((resolve) => { finishers.push(resolve); }));
  const land = vi.fn();
  const settle = vi.fn();
  const hook = renderHook(
    (props: typeof initial) => useTimelineJump({ hasOlder: false, ...props, loadOlderUntil, land, settle }),
    { initialProps: initial },
  );
  const finish = (walk: number, found: boolean) => act(async () => { finishers[walk]!(found); });
  return { hook, loadOlderUntil, land, settle, finish };
}

describe('useTimelineJump (PAN-7204)', () => {
  it('lands once on a loaded message, and again for a new request', () => {
    const rows = [row(1), row(2)];
    const { hook, land, settle, loadOlderUntil } = setup({ request: jump(1, 2), rows });
    hook.rerender({ request: jump(1, 2), rows: [...rows, row(3)] });
    expect(land.mock.calls).toEqual([[1, 'row-2']]);
    expect(settle.mock.calls).toEqual([[1, 'found']]);
    hook.rerender({ request: jump(2, 2), rows });
    expect(land).toHaveBeenCalledTimes(2);
    expect(loadOlderUntil).not.toHaveBeenCalled();
  });

  it('loads older rows and lands when they arrive', async () => {
    const request = jump(1, 2);
    const { hook, land, settle, loadOlderUntil, finish } = setup({ request, rows: [row(9)], hasOlder: true });
    expect(loadOlderUntil).toHaveBeenCalledWith('m2');
    await finish(0, true);
    expect(land).not.toHaveBeenCalled();
    hook.rerender({ request, rows: [row(1), row(2), row(9)], hasOlder: true });
    expect(land.mock.calls).toEqual([[1, 'row-2']]);
    expect(settle.mock.calls).toEqual([[1, 'loading'], [1, 'found']]);
    expect(loadOlderUntil).toHaveBeenCalledTimes(1);
  });

  it('tells that a target does not exist, with and without older rows', async () => {
    const missing = setup({ request: jump(1, 2), rows: [row(9)], hasOlder: true });
    await missing.finish(0, false);
    expect(missing.settle.mock.calls).toEqual([[1, 'loading'], [1, 'missing']]);
    const whole = setup({ request: jump(1, 2), rows: [row(9)] });
    expect(whole.settle.mock.calls).toEqual([[1, 'missing']]);
    expect(whole.land).not.toHaveBeenCalled();
  });

  describe('a compaction', () => {
    const request = (nonce: number): TimelineJumpRequest => ({ nonce, messageId: 'c1', kind: 'compaction', key: [at(5), 0, 0, 'c1'] });

    it('lands on its divider', () => {
      expect(setup({ request: request(1), rows: [row(1), divider(5, 'c1'), row(6)] }).land.mock.calls).toEqual([[1, 'row-c1']]);
    });

    it('lands on the first row that is not older when it has no divider', () => {
      expect(setup({ request: request(1), rows: [row(1), row(6), row(7)], hasOlder: true }).land.mock.calls).toEqual([[1, 'row-6']]);
    });

    it('loads older rows when its place is not loaded', () => {
      const { land, loadOlderUntil } = setup({ request: request(1), rows: [row(8)], hasOlder: true });
      expect(land).not.toHaveBeenCalled();
      expect(loadOlderUntil).toHaveBeenCalledWith({ messageId: 'c1', key: [at(5), 0, 0, 'c1'], isPlace: true });
    });
  });

  describe('a place without a row of its own, such as a tool call (PAN-7670)', () => {
    const request = (nonce: number): TimelineJumpRequest => ({ nonce, messageId: 'tool', isPlace: true, key: [at(5), 0, 0, 'tool'] });

    it('lands on the last row before it, also when nothing follows', () => {
      expect(setup({ request: request(1), rows: [row(1), row(4), row(7)], hasOlder: true }).land.mock.calls).toEqual([[1, 'row-4']]);
      expect(setup({ request: request(1), rows: [row(1), row(4)] }).land.mock.calls).toEqual([[1, 'row-4']]);
    });

    it('never lands on the working indicator', () => {
      const working: MessagesTimelineRow = { kind: 'working', id: 'working-indicator', createdAt: at(5) };
      expect(setup({ request: request(1), rows: [row(1), row(5), working] }).land.mock.calls).toEqual([[1, 'row-5']]);
    });

    it('prefers the message itself, and loads older rows when its place is not loaded', () => {
      expect(setup({ request: { ...request(1), messageId: 'm1' }, rows: [row(1), row(4)] }).land.mock.calls).toEqual([[0, 'row-1']]);
      const { land, loadOlderUntil } = setup({ request: request(1), rows: [row(8)], hasOlder: true });
      expect(land).not.toHaveBeenCalled();
      expect(loadOlderUntil).toHaveBeenCalledWith({ messageId: 'tool', key: [at(5), 0, 0, 'tool'], isPlace: true });
    });
  });

  it('follows only the second of two jumps', async () => {
    const { hook, land, settle, finish } = setup({ request: jump(1, 2), rows: [row(9)], hasOlder: true });
    hook.rerender({ request: jump(2, 9), rows: [row(9)], hasOlder: true });
    await finish(0, false);
    hook.rerender({ request: jump(2, 9), rows: [row(1), row(2), row(9)], hasOlder: true });
    expect(land.mock.calls).toEqual([[0, 'row-9']]);
    expect(settle.mock.calls).toEqual([[1, 'loading'], [2, 'found']]);
  });
});
