/** PAN-8410: the switch for messages of Overdeck to a person, and the countdown or the reason to wait on their card. */
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useToApprove, useToApproveDrafts, type ToApproveEntry, type ToApproveFeed } from '../../../lib/toApprove';
import { ToApproveList } from '../ToApproveList';
import { counting, entry, feedOf, machine, NO_RULE, renderWithClient } from './fixtures';

const RULE = { id: 'o-1', seconds: 30 };
const MIA = { id: 'U2', name: 'Mia' };
const READERS = 'Everybody in #web can read them, not only Mia. It holds for this account of Mia in Slack, and only in this channel.';
const LIMIT = 'Within an hour, 6 messages for Mia went out by themselves or count now, so it waits for you.';

/** An answer with a file, or what a conversation prepared. */
function outgoing(more: Partial<ToApproveEntry> = {}): ToApproveEntry {
  return entry({
    kind: 'answer', service: 'slack', placeLabel: '#web', answerFirst: null, text: 'Here it is.', files: 1,
    attachments: { state: 'ready', kept: [{ n: 1, name: 'budget.csv', type: 'text/csv', size: 3 }], left: [] },
    outgoing: { person: MIA, waits: null }, automatic: NO_RULE, ...more,
  });
}
const going = (seconds = 30, more: Partial<ToApproveEntry> = {}): ToApproveEntry => outgoing({ automatic: { ...counting(seconds).automatic!, rule: RULE }, ...more });

function List() {
  const { feed, loaded } = useToApprove();
  return loaded ? <ToApproveList feed={feed} /> : null;
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(50); });
async function show(feed: ToApproveFeed) {
  const fake = machine(feed);
  renderWithClient(<List />);
  await settle();
  return fake;
}
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await settle();
};
const box = () => screen.getByRole('checkbox', { name: /^Send Overdeck’s messages for Mia in #web automatically after/ });
const part = () => screen.getByTestId('to-approve-outgoing');
const buttons = () => within(screen.getByTestId('to-approve-card')).getAllByRole('button').map(({ textContent }) => textContent);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-29T09:00:00.000Z'));
});
afterEach(() => {
  cleanup();
  useToApproveDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the switch for the person a message is for', () => {
  it('says who else reads it before the tick, and switches it on with 30 seconds', async () => {
    const { sent } = await show(feedOf(outgoing()));
    expect(part()).toHaveTextContent(READERS);
    expect(part()).not.toHaveTextContent('Google Chat');
    expect(box()).not.toBeChecked();
    expect(box()).toHaveAccessibleName('Send Overdeck’s messages for Mia in #web automatically after 30 seconds');
    expect(screen.queryByTestId('to-approve-automatic')).toBeNull();
    fireEvent.click(box());
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/automatic', body: { seconds: 30 } }]);
    expect(box()).toBeChecked();
    expect(part()).toHaveTextContent(READERS);
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes out in 30 seconds.');
    fireEvent.click(box());
    await settle();
    expect(sent.at(-1)).toMatchObject({ path: '/api/to-approve/people', body: { remove: true } });
  });

  it('says in Google Chat that nobody tells who is from outside', async () => {
    await show(feedOf(outgoing({ service: 'google-chat', placeLabel: 'Launch room' })));
    expect(part()).toHaveTextContent('only in this space. Google Chat does not tell Overdeck who is from outside your organization, so look who is in the space.');
  });

  it('is not there without a certain person: the sentence stands alone', async () => {
    const waits = 'It answers your own message, so it waits for you.';
    await show(feedOf(outgoing({ outgoing: { person: null, waits }, automatic: undefined })));
    expect(part()).toHaveTextContent(new RegExp(`^${waits}$`));
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('is not there for an answer without files, nor from an older machine', async () => {
    await show(feedOf(outgoing({ outgoing: undefined, automatic: undefined })));
    expect(screen.queryByTestId('to-approve-outgoing')).toBeNull();
    expect(buttons()).toEqual(['Download', 'Send with 1 file', 'Send without the files', 'Edit', 'Do not send']);
  });
});

describe('a message of Overdeck that counts', () => {
  it('shows the seconds, the whole text, the file and every button', async () => {
    const { sent } = await show(feedOf(going()));
    const announced = screen.getByRole('status').textContent;
    expect(announced).toBe('This message goes out in 30 seconds unless you stop it.');
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes out in 24 seconds.');
    expect(screen.getByRole('status').textContent).toBe(announced);
    expect(screen.getByTestId('to-approve-text')).toHaveTextContent('Here it is.');
    expect(screen.getByTestId('to-approve-card')).toHaveTextContent('budget.csv text/csv, 1 KB');
    expect(buttons()).toEqual(['Download', 'Send now', 'Send without the files', 'Edit', 'Do not send', 'Wait for me']);
    await press('Send now');
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/approve', body: { revision: 1, withFiles: true } }]);
  });

  it('opens Edit only after the machine stopped the countdown', async () => {
    const { sent } = await show(feedOf(going()));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/hold', body: { revision: 1 } }]);
    expect(screen.getByRole('textbox')).toHaveValue('Here it is.');
  });

  it('stops for this message only with Wait for me', async () => {
    const { sent } = await show(feedOf(going()));
    await press('Wait for me');
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/hold', body: { revision: 1 } }]);
    expect(part()).toHaveTextContent('You stopped the countdown. This message waits for you.');
    expect(box()).toBeChecked();
  });
});

describe('a message of Overdeck that waits with a rule', () => {
  const waiting = { rule: RULE, countdown: null, stopped: null } as const;

  it('says why', async () => {
    await show(feedOf(outgoing({ outgoing: { person: MIA, waits: LIMIT }, automatic: waiting })));
    expect(part()).toHaveTextContent(LIMIT);
    expect(screen.queryByTestId('to-approve-countdown')).toBeNull();
  });

  it('says that everything is paused', async () => {
    await show({ ...feedOf(outgoing({ outgoing: { person: MIA, waits: LIMIT }, automatic: waiting })), paused: true });
    expect(part()).toHaveTextContent('Automatic approval is paused.');
    expect(part()).not.toHaveTextContent(LIMIT);
  });

  it('shows what the last look found', async () => {
    const lastError = 'Not sent: budget.csv changed on the computer after the conversation named it. The card shows it as it was.';
    await show(feedOf(outgoing({ lastError, automatic: { ...waiting, stopped: 'failed' } })));
    expect(screen.getByRole('alert')).toHaveTextContent(lastError);
  });
});
