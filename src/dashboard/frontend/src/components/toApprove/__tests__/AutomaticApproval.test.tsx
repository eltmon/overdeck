/** PAN-8246: the switch for a writer and the countdown on the card of a message. */
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useToApprove, useToApproveDrafts, type ToApproveFeed } from '../../../lib/toApprove';
import { TO_APPROVE_QUERY_KEY } from '../../../lib/watchedFeedKeys';
import { ToApproveList } from '../ToApproveList';
import { counting, entry, feedOf, machine, NO_RULE, renderWithClient } from './fixtures';

const NOW = Date.parse('2026-12-29T09:00:00.000Z');
const RULE = { id: 'p-1', seconds: 30 };

function List() {
  const { feed, loaded } = useToApprove();
  return loaded ? <ToApproveList feed={feed} /> : null;
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(50); });
async function show(feed: ToApproveFeed, answer?: Parameters<typeof machine>[1]) {
  const fake = machine(feed, answer);
  const { client } = renderWithClient(<List />);
  await settle();
  const again = async (next: ToApproveFeed) => {
    fake.state.feed = next;
    await act(async () => { await client.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY }); });
    await settle();
  };
  return { ...fake, again };
}
const click = async (name: string | RegExp, root: HTMLElement = document.body) => {
  fireEvent.click(within(root).getByRole('button', { name }));
  await settle();
};
const box = () => screen.getByRole('checkbox', { name: /^Approve messages of Mia automatically after/ });
const answerBox = () => screen.getByRole('checkbox', { name: 'Show me the answer first' });
const buttons = () => within(screen.getByTestId('to-approve-card')).getAllByRole('button').map(({ textContent }) => textContent);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  useToApproveDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the switch for a writer', () => {
  it('sends 30 seconds with one tick, and says for whom it is', async () => {
    const { sent } = await show(feedOf(entry({ service: 'slack', automatic: NO_RULE })));
    expect(screen.getByTestId('to-approve-automatic')).toHaveTextContent('Only this account of Mia in Slack, in every place there. Not somebody else with the same name.');
    expect(box()).not.toBeChecked();
    expect(box()).toHaveAccessibleName('Approve messages of Mia automatically after 30 seconds');
    fireEvent.click(box());
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/automatic', body: { seconds: 30 } }]);
    expect(box()).toBeChecked();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.getByTestId('to-approve-automatic')).toHaveTextContent('Only this account of Mia in Slack');
  });

  it('takes a whole number from 5 to 3,600 only', async () => {
    const { sent } = await show(feedOf(entry({ automatic: NO_RULE })));
    const field = screen.getByRole('spinbutton');
    for (const wrong of ['4', '3601', '7.5', '']) {
      fireEvent.change(field, { target: { value: wrong } });
      expect(box()).toBeDisabled();
      expect(screen.getByText('Enter a whole number from 5 to 3,600.')).toBeInTheDocument();
    }
    for (const right of ['5', '3600']) {
      fireEvent.change(field, { target: { value: right } });
      expect(box()).toBeEnabled();
    }
    fireEvent.click(box());
    await settle();
    expect(sent.map(({ body }) => body)).toEqual([{ seconds: 3_600 }]);
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes on in 60 min 0 s.');
  });

  it('removes the rule when the tick is taken away, and keeps the choice for the answer', async () => {
    const { sent } = await show(feedOf(entry({ automatic: { rule: RULE, countdown: null, stopped: 'owner' } })));
    fireEvent.click(answerBox());
    await settle();
    fireEvent.click(box());
    await settle();
    expect(sent.slice(1)).toEqual([{ path: '/api/to-approve/people', body: { id: 'p-1', remove: true } }]);
    expect(box()).not.toBeChecked();
    expect(answerBox()).toBeChecked();
  });

  it('is not there for an answer, nor for an entry of a machine without a countdown', async () => {
    await show(feedOf(entry({ id: 'a', kind: 'answer', automatic: NO_RULE }), entry({ id: 'b' })));
    expect(screen.getAllByTestId('to-approve-card')).toHaveLength(2);
    expect(screen.queryByTestId('to-approve-automatic')).toBeNull();
    expect(screen.queryByTestId('to-approve-automatic-summary')).toBeNull();
  });
});

describe('the switch for work (PAN-8477)', () => {
  const WORK = { key: 'tie-1|U-MIA', placeLabel: '#web', on: false } as const;
  const LABEL = 'Overdeck may start work that Mia asks for in #web';
  const work = () => screen.getByRole('checkbox', { name: LABEL });

  it('sends the key of the writer, and changes neither the other box nor the text that was typed', async () => {
    const { sent } = await show(feedOf(entry({ service: 'slack', automatic: NO_RULE, work: WORK })));
    await click('Edit');
    fireEvent.change(screen.getByRole('textbox', { name: /^The text that Overdeck gets/ }), { target: { value: 'my own words' } });
    expect(work()).not.toBeChecked();
    fireEvent.click(work());
    await settle();
    expect(work()).toBeChecked();
    expect(box()).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: /^The text that Overdeck gets/ })).toHaveValue('my own words');
    expect(screen.getByTestId('to-approve-work')).toHaveTextContent('Spending money, deletions, settings, secrets and work outside the project still need you.');
    fireEvent.click(work());
    await settle();
    expect(work()).not.toBeChecked();
    const path = '/api/to-approve/people';
    expect(sent).toEqual([{ path, body: { asker: WORK.key, mayStartWork: true } }, { path, body: { asker: WORK.key, mayStartWork: false } }]);
  });

  it('is there without a countdown, and says why a change did not work', async () => {
    await show(feedOf(entry({ work: WORK })), () => Response.json({ error: 'The place is not connected any more.' }, { status: 404 }));
    fireEvent.click(work());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('The place is not connected any more.');
    expect(work()).not.toBeChecked();
  });

  it('is not there when the machine names none, as for an answer', async () => {
    await show(feedOf(entry({ id: 'a', kind: 'answer' }), entry({ id: 'b', automatic: NO_RULE })));
    expect(screen.getAllByTestId('to-approve-card')).toHaveLength(2);
    expect(screen.queryByTestId('to-approve-work')).toBeNull();
  });
});

describe('the countdown on the card', () => {
  it('shows the seconds that are left, and says it only once to a screen reader', async () => {
    await show(feedOf(counting(30)));
    const announced = screen.getByRole('status').textContent;
    expect(announced).toBe('This message goes on in 30 seconds unless you stop it.');
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes on in 24 seconds.');
    expect(screen.getByRole('status').textContent).toBe(announced);
    expect(buttons()).toEqual(['Approve now', 'Edit', 'Decline', 'Wait for me']);
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes on now…');
  });

  it('never shows more than its length when the clock of the machine is ahead', async () => {
    await show(feedOf(counting(300, { automatic: { rule: RULE, countdown: { endsAt: new Date(NOW + 300_000).toISOString(), seconds: 30 }, stopped: null } })));
    expect(screen.getByTestId('to-approve-countdown')).toHaveTextContent('Goes on in 30 seconds.');
  });

  it('stops for this message only with Wait for me', async () => {
    const { sent } = await show(feedOf(counting(30, { revision: 4 }), counting(60, { id: 'm-2' })));
    const [first, second] = screen.getAllByTestId('to-approve-card');
    await click('Wait for me', first);
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/hold', body: { revision: 4 } }]);
    expect(first).toHaveTextContent('You stopped the countdown. This message waits for you.');
    expect(within(first!).getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(within(second!).getByTestId('to-approve-countdown')).toBeInTheDocument();
  });

  it.each([['Edit', 'The text that Overdeck gets from Mia'], ['Decline', 'Answer to Mia (optional)']])('opens %s only after the machine stopped it', async (name, field) => {
    const { sent } = await show(feedOf(counting()));
    fireEvent.click(screen.getByRole('button', { name }));
    expect(screen.queryByRole('textbox')).toBeNull();
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/hold', body: { revision: 1 } }]);
    expect(screen.getByRole('textbox', { name: field })).toBeInTheDocument();
  });

  it('opens nothing and says why when the message goes on already', async () => {
    await show(feedOf(counting()), () => Response.json({ error: 'This message was decided, or goes on already.' }, { status: 409 }));
    await click('Edit');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('goes on already');
  });

  it('stops when it was switched on elsewhere while a field is open here, and tries again when that failed', async () => {
    let isDown = true;
    const { sent, again } = await show(feedOf(entry({ automatic: NO_RULE })), (path) => (isDown && path.endsWith('/hold') ? Response.json({ error: 'No answer.' }, { status: 502 }) : undefined));
    const holds = () => sent.filter(({ path }) => path === '/api/to-approve/m-1/hold').length;
    await click('Edit');
    expect(sent).toEqual([]);
    const now = counting();
    await again(feedOf(now));
    await again(feedOf({ ...now, repeats: 2 }));
    expect(holds()).toBe(1);
    expect(screen.getByRole('alert')).toHaveTextContent('No answer. The countdown still runs, and Overdeck tries again to stop it.');
    isDown = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await settle();
    expect(holds()).toBe(2);
    expect(screen.queryByTestId('to-approve-countdown')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(holds()).toBe(2);
    expect(screen.getByRole('textbox')).toHaveValue('Please fix the login page');
  });

  it('does not try to stop it after zero', async () => {
    const { sent, again } = await show(feedOf(entry({ automatic: NO_RULE })), () => Response.json({ error: 'No answer.' }, { status: 502 }));
    await click('Edit');
    await again(feedOf(counting(5)));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThanOrEqual(3);
  });

  it('says that automatic approval is paused', async () => {
    await show({ ...feedOf(entry({ automatic: { rule: RULE, countdown: null, stopped: null } })), paused: true });
    expect(screen.getByTestId('to-approve-automatic')).toHaveTextContent('Automatic approval is paused.');
    expect(screen.queryByTestId('to-approve-countdown')).toBeNull();
  });
});

describe('Show me the answer first', () => {
  it('is stored at the press, also before anything counts', async () => {
    const { sent } = await show(feedOf(entry({ automatic: NO_RULE })));
    fireEvent.click(answerBox());
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/answer-first', body: { revision: 1, answerFirst: true } }]);
    expect(answerBox()).toBeChecked();
    fireEvent.click(box());
    await settle();
    expect(sent.at(-1)).toEqual({ path: '/api/to-approve/m-1/automatic', body: { seconds: 30 } });
    expect(answerBox()).toBeChecked();
    fireEvent.click(answerBox());
    await settle();
    await click('Wait for me');
    expect(answerBox()).not.toBeChecked();
    await click('Approve');
    expect(sent.at(-1)).toEqual({ path: '/api/to-approve/m-1/approve', body: { revision: 1 } });
  });

  // The countdown starts without a press on the card: the files arrive, the writer is switched on at another message, or Resume.
  it.each([
    ['its files arrive', entry({ files: 1, attachments: { state: 'loading' }, automatic: { rule: RULE, countdown: null, stopped: null } }), false],
    ['the writer is switched on at another message', entry({ automatic: NO_RULE }), false],
    ['automatic approval goes on after a pause', entry({ automatic: { rule: RULE, countdown: null, stopped: null } }), true],
  ])('is kept when a countdown starts because %s', async (_why, before, paused) => {
    const { sent, state, again } = await show({ ...feedOf(before), paused });
    fireEvent.click(answerBox());
    await settle();
    expect(sent.map(({ path, body }) => [path, body['answerFirst']])).toEqual([['/api/to-approve/m-1/answer-first', true]]);
    // The list as the machine has it now.
    const { answerFirst } = state.feed.entries[0]!;
    await again(feedOf(counting(30, { answerFirst })));
    expect(screen.getByTestId('to-approve-countdown')).toBeInTheDocument();
    expect(answerBox()).toBeChecked();
  });

  it('stays a draft with a machine that has no countdown', async () => {
    const { sent } = await show(feedOf(entry()));
    fireEvent.click(answerBox());
    await settle();
    expect(sent).toEqual([]);
    await click('Approve');
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/approve', body: { revision: 1, answerFirst: true } }]);
  });

  it('is stored before the card shows it as set while the message counts', async () => {
    let answer: (response: Response) => void = () => undefined;
    const { sent, state } = await show(feedOf(counting()));
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const done = await real(input, init);
      return String(input).endsWith('/answer-first') ? new Promise<Response>((resolve) => { answer = resolve; }) : done;
    }));
    fireEvent.click(answerBox());
    await settle();
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/answer-first', body: { revision: 1, answerFirst: true } }]);
    expect(answerBox()).toBeDisabled();
    expect(answerBox()).not.toBeChecked();
    expect(state.feed.entries[0]!.answerFirst).toBe(true);
    answer(Response.json({ id: 'm-1', answerFirst: true }));
    await settle();
    expect(answerBox()).toBeEnabled();
    expect(answerBox()).toBeChecked();
  });

  it('is stored before Approve selected can send the message', async () => {
    const { sent } = await show(feedOf(entry({ automatic: NO_RULE }), entry({ id: 'm-2', writerName: 'Tom', automatic: NO_RULE })));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select the message of Mia' }));
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Show me the answer first' })[0]!);
    const all = screen.getByRole('button', { name: 'Approve selected (1)' });
    expect(all).toBeDisabled();
    fireEvent.click(all);
    await settle();
    expect(sent.map(({ path }) => path)).toEqual(['/api/to-approve/m-1/answer-first']);
    expect(all).toBeEnabled();
  });

  it('stays as it was when the machine refuses', async () => {
    await show(feedOf(counting()), () => Response.json({ error: 'The message changed.' }, { status: 409 }));
    fireEvent.click(answerBox());
    await settle();
    expect(answerBox()).not.toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('The message changed.');
  });
});
