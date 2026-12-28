import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageSendError, sendConversationMessage } from '../../composerSend';
import { resetFlywheelAnswers, sendFlywheelAnswer, useFlywheelAnswer, type AnswerableRow } from '../flywheelAnswers';

vi.mock('../../composerSend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../composerSend')>()),
  sendConversationMessage: vi.fn(),
}));

const send = vi.mocked(sendConversationMessage);
const RAISED = '2026-12-27T18:35:00.000Z';
const ROW: AnswerableRow = { key: 'start the two fixes', text: 'Start the two fixes', firstRaisedAt: RAISED };
const UNKNOWN = 'It is not known whether this arrived. Look at the conversation before you send it again.';

const stateOf = (row: AnswerableRow) => renderHook(() => useFlywheelAnswer(row)).result.current;
const sentIds = (): Array<string | undefined> => send.mock.calls.map((call) => call[5]?.clientMessageId);

beforeEach(() => {
  resetFlywheelAnswers();
  send.mockReset();
});

/** Fails once with `error`, sends again, and returns what the card said and whether the second id was new. */
async function failThenRetry(error: unknown) {
  send.mockRejectedValueOnce(error).mockResolvedValueOnce(null);
  await sendFlywheelAnswer(ROW, 'Yes, both');
  const after = stateOf(ROW);
  await sendFlywheelAnswer(ROW, 'Yes, both');
  const [first, second] = sentIds();
  return { after, newId: first !== second };
}

describe('sendFlywheelAnswer (PAN-7710)', () => {
  it('accepted: sends the item and the answer to the Flywheel, and is sent', async () => {
    send.mockResolvedValue(null);
    await sendFlywheelAnswer(ROW, 'Yes, both');
    expect(send).toHaveBeenCalledWith(
      'conv-flywheel', 'Operator answered your needs-you item:\n\nItem: Start the two fixes\nAnswer: Yes, both',
      undefined, undefined, undefined, { clientMessageId: expect.stringMatching(/^nya-\d+-[a-z0-9]+-0$/), replaceRefused: true },
    );
    expect(stateOf(ROW)).toMatchObject({ state: 'sent', text: 'Yes, both' });
    await sendFlywheelAnswer(ROW, 'again');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('another answer was sent first: says so and keeps the id', async () => {
    const { after, newId } = await failThenRetry(new MessageSendError('x', { status: 409, code: 'different-send', deliveryUnknown: true }));
    expect(after).toMatchObject({ state: 'open', text: 'Yes, both', error: 'Another answer to this was sent first, so yours was not sent. Look at the conversation.' });
    expect(newId).toBe(false);
  });

  it('refused, as by a stopped Flywheel: says why and keeps the id, so the item still has one answer', async () => {
    const reason = 'Session has ended — start a new run to interact';
    const { after, newId } = await failThenRetry(new MessageSendError('x', { status: 422, reason }));
    expect(after).toMatchObject({ state: 'open', text: 'Yes, both', error: `Not sent: ${reason}` });
    expect(newId).toBe(false);
  });

  it('the server does not know: says so and takes a new id', async () => {
    const { after, newId } = await failThenRetry(new MessageSendError('x', { status: 503 }));
    expect(after).toMatchObject({ state: 'open', text: 'Yes, both', error: UNKNOWN });
    expect(newId).toBe(true);
  });

  it('no answer from the server: says so and keeps the id, so the receipt decides', async () => {
    const { after, newId } = await failThenRetry(new MessageSendError('x', {}));
    expect(after).toMatchObject({ state: 'open', text: 'Yes, both', error: UNKNOWN });
    expect(newId).toBe(false);
  });

  it('two sends at the same time make one request', async () => {
    let finish!: (value: null) => void;
    send.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const first = sendFlywheelAnswer(ROW, 'one');
    const second = sendFlywheelAnswer(ROW, 'two');
    expect(stateOf(ROW)).toMatchObject({ state: 'sending', text: 'one' });
    finish(null);
    await Promise.all([first, second]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('two items of one tick get different ids, and an item raised again gets a new one', async () => {
    send.mockResolvedValue(null);
    await sendFlywheelAnswer(ROW, 'yes');
    await sendFlywheelAnswer({ ...ROW, key: 'start the two fixez' }, 'yes');
    await sendFlywheelAnswer({ ...ROW, firstRaisedAt: '2026-12-28T18:35:00.000Z' }, 'yes');
    expect(new Set(sentIds()).size).toBe(3);
  });

  it('an answer in the transcript is sent, whatever this tab knows', () => {
    expect(stateOf({ ...ROW, answer: { text: 'From the phone', at: RAISED } })).toEqual({ state: 'sent', text: 'From the phone' });
  });
});
