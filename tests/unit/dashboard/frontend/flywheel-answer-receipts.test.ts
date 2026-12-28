/**
 * PAN-7710: the page's answers against the server's real receipts, with a Flywheel that can be
 * stopped. A new store stands for a page that was loaded again, or for another device.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/http-helpers.js', () => ({
  jsonResponse: (body: unknown, options?: { status?: number }) => ({ body, status: options?.status ?? 200 }),
}));
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../../src/dashboard/frontend/src/lib/messageRequest', () => ({ requestMessage: request }));

import { resetFlywheelAnswers, sendFlywheelAnswer } from '../../../../src/dashboard/frontend/src/lib/needsYou/flywheelAnswers';
import { jsonResponse } from '../../../../src/dashboard/server/http-helpers.js';
import { createConversationMessageReceipts, type ConversationDeliveryGate } from '../../../../src/dashboard/server/services/conversation-message-receipts.js';

const ROW = { key: 'pick a name', text: 'Pick a name', firstRaisedAt: '2026-12-27T18:35:00.000Z' };
let running: boolean;
let delivered: string[];
let answers: Array<{ status: number; body: string }>;

beforeEach(() => {
  running = true;
  delivered = [];
  answers = [];
  resetFlywheelAnswers();
  const receipts = createConversationMessageReceipts('journal-test', { note: () => {}, mayHaveDelivered: () => false });
  request.mockReset().mockImplementation(async (_endpoint: string, name: string, payload: Record<string, unknown>) => {
    const response = await receipts.deliver(name, payload, async (gate: ConversationDeliveryGate) => {
      if (!running) return jsonResponse({ error: 'Session has ended' }, { status: 422 });
      gate.commit();
      delivered.push(String(payload['message']).split('Answer: ')[1]!);
      return jsonResponse({ ok: true });
    }) as unknown as { status: number; body: unknown };
    answers.push({ status: response.status, body: JSON.stringify(response.body) });
    return answers.at(-1);
  });
});

const lastAnswer = () => answers.at(-1);

describe('an answer to the Flywheel at the message door (PAN-7710)', () => {
  it.each(['Overdeck', 'Overdeck, please'])('refused, then sent as %j from a page loaded again: delivered once', async (second) => {
    running = false;
    await sendFlywheelAnswer(ROW, 'Overdeck');
    expect(lastAnswer()).toMatchObject({ status: 422 });
    running = true;
    resetFlywheelAnswers();
    await sendFlywheelAnswer(ROW, second);
    expect(lastAnswer()).toMatchObject({ status: 200 });
    expect(delivered).toEqual([second]);
  });

  it('refused twice in one tab, answered on another device: the first tab cannot send a second answer', async () => {
    running = false;
    await sendFlywheelAnswer(ROW, 'one');
    await sendFlywheelAnswer(ROW, 'two');
    running = true;
    // The other device has no memory of the refusals; the ids are the same.
    await request('', 'conv-flywheel', { ...request.mock.calls[0]![2], message: 'Answer: from the phone' });
    await sendFlywheelAnswer(ROW, 'three');
    expect(lastAnswer()!.body).toContain('different-send');
    expect(delivered).toEqual(['from the phone']);
  });

  it('a delivered first answer still refuses a different second one', async () => {
    await sendFlywheelAnswer(ROW, 'yes');
    resetFlywheelAnswers();
    await sendFlywheelAnswer(ROW, 'no');
    expect(lastAnswer()).toMatchObject({ status: 409, body: expect.stringContaining('different-send') });
    expect(delivered).toEqual(['yes']);
  });
});
