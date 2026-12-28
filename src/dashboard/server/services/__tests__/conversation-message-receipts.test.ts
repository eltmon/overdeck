import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../http-helpers.js', () => ({
  jsonResponse: (body: unknown, options?: { status?: number }) => ({ body, status: options?.status ?? 200 }),
}));

import { jsonResponse } from '../../http-helpers.js';
import { createMessageCommits } from '../conversation-message-commits.js';
import {
  createConversationMessageReceipts,
  handleConversationMessageCancel,
  type ConversationDeliveryGate,
} from '../conversation-message-receipts.js';

describe('conversation message HTTP receipts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('joins concurrent retries and replays the original complete response without a second delivery', async () => {
    const send = createConversationMessageReceipts().deliver;
    const accepted = jsonResponse({ ok: true, imagesDropped: 2 });
    let finish!: (response: typeof accepted) => void;
    const deliver = vi.fn(() => new Promise<typeof accepted>((resolve) => { finish = resolve; }));
    const body = { clientMessageId: 'send-1', message: 'hello', deliverAs: 'steer' };
    const first = send('conversation-a', body, deliver);
    const retry = send('conversation-a', { ...body, retry: true }, deliver);
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledTimes(1);
    finish(accepted);
    expect(await first).toBe(accepted);
    expect(await retry).toBe(accepted);
    expect(await send('conversation-a', { ...body, retry: true }, deliver)).toBe(accepted);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('does not inject an unknown retry after restart or receipt expiry', async () => {
    const send = createConversationMessageReceipts().deliver;
    const deliver = vi.fn(async () => jsonResponse({ ok: true }));
    const body = { clientMessageId: 'send-1', message: 'hello' };
    const unknown = await send('a', { ...body, retry: true }, deliver);
    expect(unknown).toMatchObject({ status: 409, body: { deliveryUnknown: true, retryable: false } });
    expect(deliver).not.toHaveBeenCalled();
    await send('a', body, deliver);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(await send('a', { ...body, retry: true }, deliver)).toMatchObject({ status: 409 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('retains ambiguous delivery errors without invoking the transport again', async () => {
    const send = createConversationMessageReceipts().deliver;
    const deliver = vi.fn(async () => { throw new Error('response lost after injection'); });
    const body = { clientMessageId: 'send-1', message: 'hello' };
    await expect(send('a', body, deliver)).rejects.toThrow('response lost');
    await expect(send('a', { ...body, retry: true }, deliver)).rejects.toThrow('response lost');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('scopes IDs by conversation and rejects changed text, delivery mode, or confirmation', async () => {
    const send = createConversationMessageReceipts().deliver;
    const deliver = vi.fn(async () => jsonResponse({ ok: true }));
    const body = { clientMessageId: 'send-1', message: 'hello', deliverAs: 'steer' };
    await send('a', body, deliver);
    for (const change of [{ message: 'different' }, { deliverAs: 'follow_up' }, { confirmationNonce: 'approved' }]) {
      expect(await send('a', { ...body, ...change, retry: true }, deliver)).toMatchObject({ status: 409, body: { code: 'different-send' } });
    }
    await send('b', body, deliver);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('preserves legacy no-ID clients but validates identified retries', async () => {
    const send = createConversationMessageReceipts().deliver;
    const response = jsonResponse({ kind: 'confirmation', nonce: 'abc' }, { status: 422 });
    const deliver = vi.fn(async () => response);
    expect(await send('a', { message: '/pan stop' }, deliver)).toBe(response);
    expect(await send('a', { message: 'hello', retry: true }, deliver)).toMatchObject({ status: 400 });
    expect(await send('a', { clientMessageId: 'x'.repeat(129) }, deliver)).toMatchObject({ status: 400 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
  it('cancel while pending makes commit() return false and isCancelled() true', async () => {
    const receipts = createConversationMessageReceipts();
    let gate!: ConversationDeliveryGate;
    let finish!: () => void;
    const run = vi.fn((g: ConversationDeliveryGate) => {
      gate = g;
      return new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
        finish = () => resolve(g.commit() ? jsonResponse({ ok: true }) : jsonResponse({ code: 'cancelled' }, { status: 409 }));
      });
    });
    const pending = receipts.deliver('a', { clientMessageId: 'c1', message: 'hi' }, run);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(receipts.cancel('a', 'c1')).toBe('cancelled');
    expect(gate.isCancelled()).toBe(true);
    expect(gate.commit()).toBe(false);
    finish();
    expect(await pending).toMatchObject({ status: 409 });
    expect(receipts.cancel('a', 'c1')).toBe('cancelled');
  });

  it('cancel after commit answers delivered, also after the receipt settles', async () => {
    const receipts = createConversationMessageReceipts();
    let finish!: () => void;
    const run = vi.fn((g: ConversationDeliveryGate) => {
      g.commit();
      return new Promise<ReturnType<typeof jsonResponse>>((resolve) => { finish = () => resolve(jsonResponse({ ok: true })); });
    });
    const pending = receipts.deliver('a', { clientMessageId: 'c1', message: 'hi' }, run);
    await Promise.resolve();
    expect(receipts.cancel('a', 'c1')).toBe('delivered');
    finish();
    expect(await pending).toMatchObject({ status: 200 });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts.cancel('a', 'c1')).toBe('delivered');
  });

  it('cancel of an unknown id writes a tombstone that refuses a late POST without calling run', async () => {
    const receipts = createConversationMessageReceipts();
    const run = vi.fn(async () => jsonResponse({ ok: true }));
    expect(receipts.cancel('a', 'late')).toBe('unknown');
    expect(receipts.cancel('a', 'late')).toBe('unknown');
    expect(await receipts.deliver('a', { clientMessageId: 'late', message: 'hi' }, run)).toMatchObject({
      status: 409,
      body: { code: 'cancelled', deliveryUnknown: false, retryable: false },
    });
    expect(await receipts.deliver('a', { clientMessageId: 'late', message: 'other', retry: true }, run)).toMatchObject({
      status: 409,
      body: { code: 'cancelled' },
    });
    expect(run).not.toHaveBeenCalled();
    expect(receipts.cancel('a', 'late')).toBe('cancelled');
    // The tombstone is scoped to its conversation.
    await receipts.deliver('b', { clientMessageId: 'late', message: 'hi' }, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancel of a receipt that settled without committing answers cancelled', async () => {
    const receipts = createConversationMessageReceipts();
    const refusal = jsonResponse({ code: 'permission-pending' }, { status: 409 });
    const run = vi.fn(async () => refusal);
    expect(await receipts.deliver('a', { clientMessageId: 'c1', message: 'hi' }, run)).toBe(refusal);
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts.cancel('a', 'c1')).toBe('cancelled');
    expect(await receipts.deliver('a', { clientMessageId: 'c1', message: 'hi', retry: true }, run)).toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancel with an invalid id answers invalid', () => {
    const receipts = createConversationMessageReceipts();
    expect(receipts.cancel('a', undefined)).toBe('invalid');
    expect(receipts.cancel('a', 42)).toBe('invalid');
    expect(receipts.cancel('a', 'bad id')).toBe('invalid');
    expect(receipts.cancel('a', 'x'.repeat(129))).toBe('invalid');
  });

  it('a send without a clientMessageId runs with the open gate', async () => {
    const receipts = createConversationMessageReceipts();
    let gate!: ConversationDeliveryGate;
    await receipts.deliver('a', { message: 'hi' }, async (g) => { gate = g; return jsonResponse({ ok: true }); });
    expect(gate.isCancelled()).toBe(false);
    expect(gate.commit()).toBe(true);
  });

  it('handleConversationMessageCancel answers 404 for an unknown conversation, 400 for an invalid id, 200 with the outcome', () => {
    const exists = (name: string) => name === 'known';
    expect(handleConversationMessageCancel('missing', { clientMessageId: 'h1' }, exists)).toMatchObject({
      status: 404,
      body: { error: 'Conversation not found' },
    });
    expect(handleConversationMessageCancel('known', { clientMessageId: '' }, exists)).toMatchObject({ status: 400 });
    expect(handleConversationMessageCancel('known', {}, exists)).toMatchObject({ status: 400 });
    expect(handleConversationMessageCancel('known', { clientMessageId: 'handler-tombstone' }, exists)).toMatchObject({
      status: 200,
      body: { outcome: 'unknown' },
    });
  });

  describe('a send that replaces a refused one (PAN-7710)', () => {
    const refusal = jsonResponse({ error: 'Session has ended' }, { status: 422 });
    const FIRST = { clientMessageId: 'q1', message: 'yes', replaceRefused: true };
    const SECOND = { ...FIRST, message: 'yes, both' };
    const pasted = (gate: ConversationDeliveryGate) => { gate.commit(); return Promise.resolve(jsonResponse({ ok: true })); };

    it.each([
      ['before the commit point', async () => refusal],
      ['by the transport, after it', async (gate: ConversationDeliveryGate) => { gate.commit(); gate.notDelivered?.(); return refusal; }],
    ])('is delivered once under the same id when the first was refused %s', async (_when, refuse) => {
      const { deliver } = createConversationMessageReceipts('journal-x', { note: () => {}, mayHaveDelivered: () => false });
      expect(await deliver('a', FIRST, refuse)).toBe(refusal);
      const run = vi.fn(pasted);
      expect(await deliver('a', SECOND, run)).toMatchObject({ status: 200 });
      expect(await deliver('a', SECOND, run)).toMatchObject({ status: 200 });
      expect(await deliver('a', FIRST, run)).toMatchObject({ status: 409, body: { code: 'different-send' } });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('is not delivered when the first is under way, may have arrived, was cancelled, or when it does not ask', async () => {
      const { deliver, cancel } = createConversationMessageReceipts('journal-x', { note: () => {}, mayHaveDelivered: () => false });
      const run = vi.fn(pasted);
      const post = (id: string, body: object, handler: (gate: ConversationDeliveryGate) => Promise<ReturnType<typeof jsonResponse>>) =>
        deliver('a', { ...body, clientMessageId: id }, handler);
      void post('under-way', FIRST, () => new Promise(() => {}));
      await post('unknown', FIRST, async (gate) => { gate.commit(); return jsonResponse({}, { status: 503 }); });
      await post('threw', FIRST, async () => { throw new Error('lost'); }).catch(() => {});
      for (const id of ['under-way', 'unknown', 'threw']) {
        expect(await post(id, SECOND, run)).toMatchObject({ body: { code: 'different-send' } });
      }
      await post('cancelled', FIRST, async () => refusal);
      expect(cancel('a', 'cancelled')).toBe('cancelled');
      expect(await post('cancelled', FIRST, run)).toBe(refusal);
      await post('composer', FIRST, async () => refusal);
      expect(await post('composer', { message: 'yes' }, run)).toBe(refusal);
      expect(run).not.toHaveBeenCalled();
    });
  });

  it('a tombstone expires after 24 h so a new POST with that id delivers', async () => {
    const receipts = createConversationMessageReceipts();
    const run = vi.fn(async () => jsonResponse({ ok: true }));
    expect(receipts.cancel('a', 'old')).toBe('unknown');
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(await receipts.deliver('a', { clientMessageId: 'old', message: 'hi' }, run)).toMatchObject({ status: 200 });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('a server that starts again in the middle of a delivery (PAN-7275)', () => {
  const BODY = { clientMessageId: 'send-1', message: 'hello' };
  const RETRY = { ...BODY, retry: true, sentToBoot: 'journal-first' };
  const NOW = Date.parse('2026-12-24T10:00:00Z');
  let dir: string;
  let file: string;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    dir = mkdtempSync(join(tmpdir(), 'pan-7275-'));
    file = join(dir, 'commits.jsonl');
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One server process: its receipts are its own, the file is not. */
  const receipts = (boot: string) => createConversationMessageReceipts(`journal-${boot}`, createMessageCommits(() => file));
  const server = (boot: string) => receipts(boot).deliver;
  const paste = () => vi.fn(async (gate: ConversationDeliveryGate) => (gate.commit() ? jsonResponse({ ok: true }) : jsonResponse({}, { status: 409 })));

  it('delivers what the first one had received but not begun to paste, and only once', async () => {
    void server('first')('a', BODY, () => new Promise(() => {})); // the snapshot before the paste; then the crash
    const pasted = paste();
    const second = server('second');
    expect(await second('a', RETRY, pasted)).toMatchObject({ status: 200 });
    expect(await second('a', RETRY, pasted)).toMatchObject({ status: 200 });
    expect(pasted).toHaveBeenCalledTimes(1);
    // A third start: the second one had pasted it.
    expect(await server('third')('a', { ...RETRY, sentToBoot: 'journal-second' }, pasted)).toMatchObject({ status: 409, body: { deliveryUnknown: true } });
    expect(pasted).toHaveBeenCalledTimes(1);
  });

  it('refuses what the first one had begun to paste, because it may have arrived', async () => {
    void server('first')('a', BODY, (gate) => { gate.commit(); return new Promise(() => {}); });
    await Promise.resolve(); // the delivery starts in the next microtask
    expect(readFileSync(file, 'utf8')).toContain('send-1');
    const pasted = paste();
    expect(await server('second')('a', RETRY, pasted)).toMatchObject({ status: 409, body: { deliveryUnknown: true, retryable: false } });
    // The same id in another conversation is another message.
    expect(await server('second')('b', RETRY, pasted)).toMatchObject({ status: 200 });
    expect(pasted).toHaveBeenCalledTimes(1);
  });

  it('refuses a retry for a process that kept no notes', async () => {
    const pasted = paste();
    expect(await server('second')('a', { ...RETRY, sentToBoot: '0b9e7a52-older' }, pasted)).toMatchObject({ status: 409 });
    expect(pasted).not.toHaveBeenCalled();
  });

  it('does not deliver a message whose cancel the first one had confirmed', async () => {
    const first = receipts('first');
    void first.deliver('a', BODY, () => new Promise(() => {}));
    expect(first.cancel('a', 'send-1')).toBe('cancelled');
    const pasted = paste();
    expect(await server('second')('a', RETRY, pasted)).toMatchObject({ status: 409 });
    expect(pasted).not.toHaveBeenCalled();
  });

  it('never calls a message cancelled that the first one may have pasted', async () => {
    void server('first')('a', BODY, (gate) => { gate.commit(); return new Promise(() => {}); });
    await Promise.resolve();
    const second = receipts('second');
    expect(second.cancel('a', 'send-1')).toBe('unknown');
    expect(await second.deliver('a', RETRY, paste())).toMatchObject({ status: 409, body: { deliveryUnknown: true } });
  });

  it('refuses a retry that does not say where it was sent, and one whose list cannot be read', async () => {
    const pasted = paste();
    expect(await server('second')('a', { ...BODY, retry: true }, pasted)).toMatchObject({ status: 409 });
    const unreadable = createConversationMessageReceipts('journal-second', createMessageCommits(() => dir)).deliver;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await unreadable('a', RETRY, pasted)).toMatchObject({ status: 409 });
    expect(pasted).not.toHaveBeenCalled();
    // A list that cannot be written stops no message.
    expect(await unreadable('a', { ...BODY, clientMessageId: 'new' }, pasted)).toMatchObject({ status: 200 });
    vi.mocked(console.error).mockRestore();
  });

  it('keeps every line, and stops no message, when the list cannot be shortened', async () => {
    writeFileSync(file, `${JSON.stringify([0, '["a","old"]'])}\n${JSON.stringify([NOW, '["a","send-1"]'])}\n`);
    mkdirSync(`${file}.next`); // the new list cannot be written
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pasted = paste();
    const second = server('second');
    expect(await second('a', RETRY, pasted)).toMatchObject({ status: 409 });
    expect(await second('a', { ...BODY, clientMessageId: 'new' }, pasted)).toMatchObject({ status: 200 });
    expect(readFileSync(file, 'utf8')).toContain('send-1');
    vi.mocked(console.error).mockRestore();
  });

  it('reads past a line that a crash cut off, and forgets a line after a day', async () => {
    const day = 24 * 60 * 60 * 1_000;
    writeFileSync(file, `${JSON.stringify([NOW - day, '["a","old"]'])}\n`);
    appendFileSync(file, '[17981');
    createMessageCommits(() => file).note('["a","new"]');
    const later = createMessageCommits(() => file);
    expect([later.mayHaveDelivered('["a","old"]'), later.mayHaveDelivered('["a","new"]')]).toEqual([false, true]);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});
