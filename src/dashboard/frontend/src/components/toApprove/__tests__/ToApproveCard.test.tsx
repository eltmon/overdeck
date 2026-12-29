/** PAN-7881 WI-4: what the owner reads on an entry, and what each decision sends. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useToApprove, useToApproveDrafts, type ToApproveFeed } from '../../../lib/toApprove';
import { ToApproveList } from '../ToApproveList';
import { decided, entry, feedOf, machine, renderWithClient } from './fixtures';

function List() {
  const { feed, loaded } = useToApprove();
  return loaded ? <ToApproveList feed={feed} /> : null;
}

async function show(feed: ToApproveFeed, answer?: Parameters<typeof machine>[1]) {
  const fake = machine(feed, answer);
  renderWithClient(<List />);
  await screen.findAllByTestId(feed.entries.length > 0 ? 'to-approve-card' : 'to-approve-decided-row');
  return fake;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const target = entry().target;

afterEach(() => {
  cleanup();
  useToApproveDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
});

describe('a card of To approve', () => {
  it('shows who wrote where, the whole text, the quote, the thread, the target, the model and the plan', async () => {
    const long = 'a long line\n'.repeat(400);
    await show(feedOf(entry({
      text: long, quoted: 'the quoted words', files: 2, repeats: 3,
      thread: { messages: [{ user: 'Tom', text: 'an earlier message', fromBot: false }], more: false },
      target: { ...target, projectKey: null, issueId: 'OPS-7', issueTitle: 'Login fails', issueUrl: 'https://tracker.test/OPS-7', ended: true },
    })));
    const card = screen.getByTestId('to-approve-card');
    expect(within(card).getByRole('heading')).toHaveTextContent('Mia');
    expect(card).toHaveTextContent(/Google Chat · Launch room · /);
    expect(screen.getByTestId('to-approve-text').textContent).toBe(long);
    expect(within(card).getByText('Quoted message (16 characters)').closest('details')).toHaveTextContent('the quoted words');
    expect(within(card).getByText(/Earlier in the thread \(1/).closest('details')).toHaveTextContent('Toman earlier message');
    expect(within(card).getByRole('link', { name: 'OPS-7 Login fails' })).toHaveAttribute('href', 'https://tracker.test/OPS-7');
    expect(card).toHaveTextContent('The agent also reads the text of this issue.');
    expect(card).toHaveTextContent('Read by claude-opus-5-6 (Claude Max).');
    expect(card).toHaveTextContent('The work this belongs to has ended.');
    expect(card).toHaveTextContent('2 files, which Overdeck does not get.');
    expect(card).toHaveTextContent('Sent 3 times.');
  });

  it('approves the revision that is shown', async () => {
    const { sent } = await show(feedOf(entry({ revision: 4 })));
    click('Approve');
    await waitFor(() => expect(screen.queryByTestId('to-approve-card')).toBeNull());
    expect(sent).toEqual([{ path: '/api/to-approve/m-1/approve', body: { revision: 4 } }]);
  });

  it('sends the edited text and the box "Show me the answer first"', async () => {
    const { sent } = await show(feedOf(entry()));
    click('Edit');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Fix only the title' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show me the answer first' }));
    click('Approve the edited text');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toEqual({ revision: 1, text: 'Fix only the title', answerFirst: true });
  });

  it('shows the new text and keeps the edit when the writer changed the message meanwhile', async () => {
    let fake: ReturnType<typeof machine>;
    fake = await show(feedOf(entry()), () => {
      fake.state.feed = feedOf(entry({ revision: 2, text: 'Delete the login page', lastError: 'Mia changed the message. Read it again.' }));
      return Response.json({ error: 'The message changed after you read it. Read it again, then decide.' }, { status: 409 });
    });
    click('Edit');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my edit' } });
    click('Approve the edited text');
    await waitFor(() => expect(screen.getByTestId('to-approve-text')).toHaveTextContent('Delete the login page'));
    expect(screen.getByRole('textbox')).toHaveValue('my edit');
    expect(screen.getByRole('alert')).toHaveTextContent('Read it again');
  });

  it('declines with an optional answer to the writer', async () => {
    const { sent } = await show(feedOf(entry()));
    click('Decline');
    fireEvent.change(screen.getByRole('textbox', { name: 'Answer to Mia (optional)' }), { target: { value: ' Not now ' } });
    click('Decline the message');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/m-1/decline', body: { revision: 1, reason: 'Not now' } }]));
  });

  it('asks the owner for the project that the message does not name', async () => {
    const { sent } = await show(feedOf(entry({ target: { ...target, projectKey: null, projects: [{ key: 'web', name: 'Website' }, { key: 'api', name: 'Server' }] } })));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'api' } });
    click('Approve');
    await waitFor(() => expect(sent[0]?.body).toEqual({ revision: 1, projectKey: 'api' }));
  });

  it('approves three selected messages one after the other, and one that is refused stays with its reason', async () => {
    const { sent } = await show(
      feedOf(entry({ id: 'a', revision: 1 }), entry({ id: 'b', revision: 2, writerName: 'Tom' }), entry({ id: 'c', revision: 3, writerName: 'Ana' }), entry({ id: 'd', writerName: 'Kim' })),
      (path) => (path.includes('/b/') ? Response.json({ error: 'Not sent: the machine is full.' }, { status: 502 }) : undefined),
    );
    for (const name of ['Mia', 'Tom', 'Ana']) fireEvent.click(screen.getByRole('checkbox', { name: `Select the message of ${name}` }));
    click('Approve selected (3)');
    await waitFor(() => expect(screen.getAllByTestId('to-approve-card').map((card) => card.dataset['entryId'])).toEqual(['b', 'd']));
    expect(sent.map(({ path, body }) => [path.split('/')[3], body['revision']])).toEqual([['a', 1], ['b', 2], ['c', 3]]);
    expect(within(screen.getAllByTestId('to-approve-card')[0]!).getByRole('alert')).toHaveTextContent('Not sent: the machine is full.');
  });

  it('says why an entry is gone when its writer deleted the message', async () => {
    let fake: ReturnType<typeof machine>;
    fake = await show(feedOf(entry()), () => {
      fake.state.feed = feedOf();
      return Response.json({ error: 'Mia deleted the message, so nothing was sent.' }, { status: 409 });
    });
    click('Approve');
    expect(await screen.findByText('Mia deleted the message, so nothing was sent.')).toBeInTheDocument();
  });

  it('shows an answer that waits with the message it answers, and sends or keeps it', async () => {
    const answer = entry({ id: 'x', kind: 'answer', text: 'The page is fixed', answers: 'Please fix the login page', answerFirst: null });
    const { sent } = await show(feedOf(answer));
    expect(screen.getByRole('heading')).toHaveTextContent('Answer to Mia');
    expect(screen.getByText(/The message it answers/).closest('details')).toHaveTextContent('Please fix the login page');
    expect(screen.queryByRole('checkbox', { name: 'Show me the answer first' })).toBeNull();
    click('Edit');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Done' } });
    click('Send the edited answer');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/approve', body: { revision: 1, text: 'Done' } }]));
  });

  it('does not send an answer that the owner keeps', async () => {
    const { sent } = await show(feedOf(entry({ id: 'x', kind: 'answer', answers: 'q' })));
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    click('Do not send');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/decline', body: { revision: 1 } }]));
  });

  it('shows under Decided the original, the edit and the outcome', async () => {
    await show({ ...feedOf(), decided: [decided(), decided({ id: 'm-9', status: 'declined', editedText: null, reason: 'Not now' })] });
    const [first, second] = screen.getAllByTestId('to-approve-decided-row');
    expect(first).toHaveTextContent(/^Approved · Mia · Slack · #dev/);
    expect(first).toHaveTextContent(/Mia wrotethe first textYour editthe edited text/);
    expect(second).toHaveTextContent('You answered: Not now');
  });
});
