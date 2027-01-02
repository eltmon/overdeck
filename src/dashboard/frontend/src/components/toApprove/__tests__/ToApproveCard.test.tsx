/** PAN-7881 WI-4: what the owner reads on an entry, and what each decision sends. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { IssueDrawerAvailableContext } from '../../drawer/issueDrawerAvailableContext';
import { PhoneCapabilitiesContext } from '../../mobile/phoneCapabilities';
import { approveEntry, useToApprove, useToApproveDrafts, type ToApproveEntry, type ToApproveFeed } from '../../../lib/toApprove';
import { ToApproveList } from '../ToApproveList';
import { decided, entry, feedOf, machine, renderWithClient } from './fixtures';

function List() {
  const { feed, loaded } = useToApprove();
  return loaded ? <ToApproveList feed={feed} /> : null;
}

async function show(feed: ToApproveFeed, answer?: Parameters<typeof machine>[1], files?: Parameters<typeof machine>[2]) {
  const fake = machine(feed, answer, files);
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
  vi.restoreAllMocks();
});

describe('a card of To approve', () => {
  it('opens the issue in the drawer where there is one, beside a button for the tracker (PAN-8027)', async () => {
    const unregister = registerDrawerHost();
    machine(feedOf(entry({ target: { ...target, projectKey: null, issueId: 'OPS-7', issueTitle: 'Login fails', issueUrl: 'https://tracker.test/OPS-7' } })));
    renderWithClient(<IssueDrawerAvailableContext.Provider value><List /></IssueDrawerAvailableContext.Provider>);
    const card = await screen.findByTestId('to-approve-card');
    fireEvent.click(within(card).getByRole('link', { name: 'OPS-7 Login fails' }));
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'OPS-7', trackerUrl: 'https://tracker.test/OPS-7' });
    expect(within(card).getByRole('link', { name: 'Open OPS-7 on its tracker' })).toHaveAttribute('href', 'https://tracker.test/OPS-7');
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
  });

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

  it('shows the quote of a chat message open, with its writer, and says when one is missing (PAN-8023)', async () => {
    await show(feedOf(
      entry({ id: 'a', quoted: 'When does the export run', quotedWriter: 'Mia' }),
      entry({ id: 'b', quoted: 'When does the export run', quotedWriter: null }),
      entry({ id: 'c', quotedWriter: null, quoteMissing: true }),
      entry({ id: 'd', quoted: 'from Linear' }),
      entry({ id: 'e' }),
    ));
    const [known, unknown, missing, linear, none] = screen.getAllByTestId('to-approve-card');
    for (const [card, label] of [[known!, 'Quoted message of Mia (24 characters)'], [unknown!, 'Quoted message, writer not known (24 characters)']] as const) {
      const quote = within(card).getByText(label).closest('details');
      expect(quote).toHaveAttribute('open');
      expect(quote).toHaveTextContent('When does the export run');
      expect(card).toHaveTextContent('Files of the quoted message are not passed on.');
    }
    expect(missing).toHaveTextContent('This message quotes another one that Overdeck cannot read. It is not passed on.');
    expect(within(linear!).getByText('Quoted message (11 characters)').closest('details')).not.toHaveAttribute('open');
    for (const card of [missing!, linear!, none!]) expect(card).not.toHaveTextContent('Files of the quoted message');
    expect(none).not.toHaveTextContent(/quote/i);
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

  it('names the bot that gets the message, and what an approval does not cover', async () => {
    await show(feedOf(entry({ target: { ...target, projectKey: 'web', projectName: 'Website', bot: { id: 'mb_1', name: 'Ops' } } })));
    expect(document.body).toHaveTextContent('For the bot Ops in Website. Approving passes the message on. What the bot wants to change still waits for you.');
    expect(document.body).not.toHaveTextContent('Starts a conversation');
  });

  it('declines with an optional answer to the writer', async () => {
    const { sent } = await show(feedOf(entry()));
    click('Decline');
    fireEvent.change(screen.getByRole('textbox', { name: 'Answer to Mia (optional)' }), { target: { value: ' Not now ' } });
    click('Decline the message');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/m-1/decline', body: { revision: 1, reason: 'Not now' } }]));
  });

  it.each(['machine', 'app'] as const)('offers no answer to a %s, which is told nothing (PAN-8543)', async (service) => {
    const { sent } = await show(feedOf(entry({ service, writerName: 'Laptop', answerFirst: null })));
    click('Decline');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByTestId('to-approve-card')).toHaveTextContent('Laptop is told nothing. It read only that this waits for you.');
    click('Decline the message');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/m-1/decline', body: { revision: 1 } }]));
  });

  it('has no Edit for a text that cannot be edited (PAN-8543)', async () => {
    await show(feedOf(entry({ service: 'machine', text: 'Start a lane.', fixedText: true, answerFirst: null })));
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled();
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

  it('warns above an answer that may be about something else, and names where it goes (PAN-8023)', async () => {
    const mixed = { kind: 'answer', answerFirst: null, mixed: true } as const;
    const { sent } = await show(feedOf(entry({ id: 'x', ...mixed }), entry({ id: 'y', ...mixed, service: 'slack' }), entry({ id: 'z', kind: 'answer', answerFirst: null })));
    const cards = screen.getAllByTestId('to-approve-card');
    const warning = 'Something else was written in the conversation during this turn. Read the whole text before you send it: it may be about something private.';
    expect(cards.map((card) => card.textContent?.includes(warning))).toEqual([true, true, false]);
    expect(within(cards[1]!).getByRole('button', { name: 'Send it to the channel' })).toBeInTheDocument();
    expect(within(cards[2]!).getByRole('button', { name: 'Send' })).toBeInTheDocument();
    fireEvent.click(within(cards[0]!).getByRole('button', { name: 'Send it to the space' }));
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/approve', body: { revision: 1 } }]));
  });

  it('does not send an answer that the owner keeps', async () => {
    const { sent } = await show(feedOf(entry({ id: 'x', kind: 'answer', answers: 'q' })));
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    click('Do not send');
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/decline', body: { revision: 1 } }]));
  });

  describe('with files (PAN-7891)', () => {
    const ready = (kept: Array<[name: string, type: string, size?: number]>, left: Array<{ name: string; why: string }> = []) => ({
      files: kept.length + left.length,
      attachments: { state: 'ready' as const, kept: kept.map(([name, type, size = 7], index) => ({ n: index + 1, name, type, size })), left },
    });
    const HTML = '<img src=x onerror="alert(1)"><b>bold</b>';

    it('cannot be approved or selected while they load', async () => {
      const { sent } = await show(feedOf(entry({ files: 1, attachments: { state: 'loading' } }), entry({ id: 'm-2', writerName: 'Tom' })));
      const [card, other] = screen.getAllByTestId('to-approve-card');
      expect(within(card!).getByRole('status')).toHaveTextContent('Loading files…');
      expect(within(card!).getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(within(card!).getByRole('checkbox', { name: 'Select the message of Mia' })).toBeDisabled();
      expect(within(card!).getByRole('button', { name: 'Decline' })).toBeEnabled();
      expect(within(other!).getByRole('button', { name: 'Approve' })).toBeEnabled();
      expect(sent).toEqual([]);
    });

    it('shows a picture as a picture, text as text and never as HTML, and the rest by name, kind and size', async () => {
      const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shot');
      const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      await show(
        feedOf(entry({ text: '', ...ready([['shot.png', 'image/png'], ['page.html', 'text/html'], ['plan.pdf', 'application/pdf', 2_097_152]], [{ name: 'budget', why: 'it is in Google Drive' }]) })),
        undefined,
        { '/api/to-approve/m-1/files/1': 'picture', '/api/to-approve/m-1/files/2': HTML + 'x'.repeat(3_000) },
      );
      expect(screen.getByTestId('to-approve-text')).toHaveTextContent('(no text)');
      expect(await screen.findByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'blob:shot');
      expect((made.mock.calls[0]![0] as Blob).type).toBe('image/png');
      const [, page, plan] = screen.getAllByTestId('to-approve-file');
      const text = await within(page!).findByText((shown) => shown.startsWith(HTML));
      expect(text.textContent).toHaveLength(2_000);
      expect(page!.querySelector('img, b')).toBeNull();
      expect(page).toHaveTextContent('These are the first 2,000 characters.');
      expect(plan).toHaveTextContent('plan.pdf application/pdf, 2.0 MB');
      expect(screen.getByRole('list', { name: 'Files that are not passed on' })).toHaveTextContent('Not passed on: budget (it is in Google Drive)');
      // Only what is shown is fetched.
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/files/3'))).toBe(false);
      cleanup();
      expect(revoked).toHaveBeenCalledWith('blob:shot');
    });

    it('downloads a file, and in the phone app hands it to the share sheet', async () => {
      const shareFile = vi.fn(async (_input: { name: string; mime: string; data: Blob }) => undefined);
      machine(feedOf(), undefined, { '/api/to-approve/m-1/files/1': '%PDF-1' });
      renderWithClient(
        <PhoneCapabilitiesContext.Provider value={{ machineLabel: 'workstation', shareFile }}>
          <ToApproveList feed={feedOf(entry(ready([['plan.pdf', 'application/pdf']])))} />
        </PhoneCapabilitiesContext.Provider>,
      );
      click('Download');
      await waitFor(() => expect(shareFile).toHaveBeenCalledTimes(1));
      const [{ name, mime, data }] = shareFile.mock.calls[0]!;
      expect([name, mime, await data.text()]).toEqual(['plan.pdf', 'application/pdf', '%PDF-1']);
    });

    it('says so when a file cannot be shown or downloaded', async () => {
      await show(feedOf(entry(ready([['shot.png', 'image/png']]))));
      expect(await screen.findByText('The file could not be shown.')).toBeInTheDocument();
      click('Download');
      expect(await screen.findByRole('alert')).toHaveTextContent('The file could not be downloaded.');
      expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
    });

    it('sends each selected message with the files its card shows, and one without files as before', async () => {
      const { sent } = await show(feedOf(entry({ id: 'a', ...ready([['plan.pdf', 'application/pdf']]) }), entry({ id: 'b', writerName: 'Tom' }), entry({ id: 'c', writerName: 'Ana', files: 1 })));
      for (const name of ['Mia', 'Tom', 'Ana']) fireEvent.click(screen.getByRole('checkbox', { name: `Select the message of ${name}` }));
      click('Approve selected (3)');
      await waitFor(() => expect(sent).toHaveLength(3));
      expect(sent.map(({ body }) => body)).toEqual([{ revision: 1, withFiles: true }, { revision: 1 }, { revision: 1 }]);
    });
  });

  describe('a message that a conversation prepared (PAN-8348)', () => {
    const prepared = (more: Partial<ToApproveEntry> = {}) => entry({
      id: 'x', kind: 'answer', service: 'slack', placeLabel: '#launch', writerName: 'Olive', text: 'The budget is ready.', answerFirst: null, prepared: { to: null },
      target: { ...target, projectKey: null, conversation: 'otter', conversationTitle: 'Budget plan' }, ...more,
    });

    it('a prepared message says where it goes and what it replaces', async () => {
      await show(feedOf(prepared({ prepared: { to: null, replaced: { trouble: 'Slack did not answer.' } } })));
      const card = screen.getByTestId('to-approve-card');
      expect(within(card).getByRole('heading')).toHaveTextContent('Message from Budget plan');
      expect(card).toHaveTextContent('It starts a new message in the channel. Everybody in the channel can read it once it is sent.');
      expect(card).toHaveTextContent('It takes the place of an earlier message that you did not send. The last try to send that one ended with: Slack did not answer.');
      expect(card).not.toHaveTextContent('Olive');
    });

    it('names the message whose thread it goes into', async () => {
      const at = new Date(Date.now() - 7_200_000).toISOString();
      await show(feedOf(
        prepared({ service: 'google-chat', prepared: { to: { writer: 'Mia', at } }, target }),
        prepared({ id: 'y', prepared: { to: { writer: null, at }, replaced: { trouble: null } } }),
      ));
      const [first, second] = screen.getAllByTestId('to-approve-card');
      expect(first).toHaveTextContent(/Message from your conversation.*It goes into the thread of Mia’s message \(2h ago\)\. Everybody in the space can read it once it is sent\./);
      expect(second).toHaveTextContent('It goes into the thread of your message (2h ago). Everybody in the channel');
      expect(second).toHaveTextContent('It takes the place of an earlier message that you did not send.');
      expect(second).not.toHaveTextContent('The last try');
      expect(screen.getAllByRole('checkbox', { name: 'Select the message to #launch' })).toHaveLength(2);
    });

    it('is edited and sent like a message, and its files are not those of an answer', async () => {
      const { sent } = await show(feedOf(prepared({ files: 1, attachments: { state: 'ready', kept: [{ n: 1, name: 'budget.csv', type: 'text/csv', size: 3 }], left: [] } })), undefined, { '/api/to-approve/x/files/1': 'a,b' });
      expect(screen.getByTestId('to-approve-card')).toHaveTextContent('Without the files, the message ends with: Not sent with this message: budget.csv.');
      click('Edit');
      fireEvent.change(screen.getByRole('textbox', { name: 'The message to #launch' }), { target: { value: 'Here is the budget.' } });
      click('Send the edited message with 1 file');
      await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ revision: 1, text: 'Here is the budget.', withFiles: true }]));
    });
  });

  describe('an answer with files (PAN-8250)', () => {
    type Kept = Extract<ToApproveEntry['attachments'], { state: 'ready' }>['kept'];
    const PATCH = '--- a/login.ts\n+++ b/login.ts\n-old\n+new';
    const KEPT: Kept = [{ n: 1, name: 'shot.png', type: 'image/png', size: 7 }, { n: 2, name: 'fix.patch', type: 'text/x-patch', size: 40 }];
    const LEFT = [{ name: '.env', why: 'it may hold a key, a password or a sign-in' }];
    const answer = (kept: Kept = KEPT, more: Partial<ToApproveEntry> = {}) => entry({
      id: 'x', kind: 'answer', answerFirst: null, text: 'Here it is.', files: kept.length + LEFT.length, attachments: { state: 'ready', kept, left: LEFT }, ...more,
    });
    const buttons = () => within(screen.getByTestId('to-approve-card')).getAllByRole('button').map((button) => button.textContent).filter((name) => name !== 'Download');

    it('shows the picture, the text of the patch and why a file is not attached', async () => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shot');
      vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      await show(feedOf(answer(KEPT, { service: 'slack' })), undefined, { '/api/to-approve/x/files/1': 'picture', '/api/to-approve/x/files/2': PATCH });
      expect(await screen.findByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'blob:shot');
      expect((await screen.findByText((shown) => shown.startsWith('--- a/login.ts'))).textContent).toBe(PATCH);
      expect(screen.getByRole('list', { name: 'Files that are not attached' })).toHaveTextContent('Not attached: .env (it may hold a key, a password or a sign-in)');
      expect(screen.getByText('Everybody in the channel can open these files. Look at each one before you send it.')).toBeInTheDocument();
    });

    const AS_TEXT = 'Goes out as text: a message with its whole content.';
    const AS_LINK = 'Goes out as a download link. overdeck.ai keeps an encrypted copy for 7 days. Everybody who has the link can download it.';
    const UNCHECKED = `${AS_LINK} Overdeck did not check it for keys and passwords.`;

    it('says in Google Chat that a file goes out as text', async () => {
      await show(feedOf(answer([KEPT[1]!], { service: 'google-chat' })), undefined, { '/api/to-approve/x/files/2': PATCH });
      expect(screen.getByText('Everybody in the space can read or download this file. Look at it before you send it.')).toBeInTheDocument();
      expect(screen.getByText(AS_TEXT)).toBeInTheDocument();
      expect(await screen.findByText((shown) => shown.startsWith('--- a/login.ts'))).toBeInTheDocument();
      expect(buttons()[0]).toBe('Send with 1 file');
      cleanup();
      await show(feedOf(answer([KEPT[1]!, { ...KEPT[1]!, n: 3, name: 'notes.md' }], { service: 'google-chat' })));
      expect(screen.getByText('Everybody in the space can read or download these files. Look at each one before you send it.')).toBeInTheDocument();
      expect(screen.getAllByText(AS_TEXT)).toHaveLength(2);
    });

    it('shows no text of an archive, and says of every file how it goes out (PAN-8329)', async () => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shot');
      vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      const kept: Kept = [
        { ...KEPT[0]!, link: 'binary' }, KEPT[1]!,
        { n: 3, name: 'long.log', type: 'application/octet-stream', size: 30_000, link: 'text' },
        { n: 4, name: 'site.zip', type: 'application/octet-stream', size: 9, link: 'binary' },
      ];
      const { sent } = await show(feedOf(answer(kept, { service: 'google-chat' })), undefined, {
        '/api/to-approve/x/files/1': 'picture', '/api/to-approve/x/files/2': PATCH, '/api/to-approve/x/files/3': 'line one', '/api/to-approve/x/files/4': 'PK zipped',
      });
      expect(await screen.findByRole('img', { name: 'shot.png' })).toBeInTheDocument();
      expect(await screen.findByText('line one')).toBeInTheDocument();
      const [shot, patch, log, site] = screen.getAllByTestId('to-approve-file');
      for (const [row, says] of [[shot, UNCHECKED], [patch, AS_TEXT], [log, AS_LINK], [site, UNCHECKED]] as const) expect(within(row!).getByText(says)).toBeInTheDocument();
      expect(site).toHaveTextContent(`site.zip 1 KBDownload${UNCHECKED}`);
      expect(site).not.toHaveTextContent(/PK|Loading|could not be shown/);
      click('Send with 4 files');
      await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/approve', body: { revision: 1, withFiles: true, linksShown: true } }]));
    });

    it('says nothing of links in Slack or without the files', async () => {
      await show(feedOf(answer(KEPT, { service: 'slack' })));
      expect(screen.getByTestId('to-approve-card')).not.toHaveTextContent(/goes out as/i);
      cleanup();
      const { sent } = await show(feedOf(answer([{ ...KEPT[1]!, link: 'text' }], { service: 'google-chat' })));
      click('Send without the files');
      await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ revision: 1, withoutFiles: true }]));
    });

    it('shows a long text in full before the press, and folds it again', async () => {
      const long = `${'+const a = 1;\n'.repeat(400)}the last line`;
      await show(feedOf(answer([KEPT[1]!], { service: 'google-chat' })), undefined, { '/api/to-approve/x/files/2': long });
      const file = screen.getByTestId('to-approve-file');
      const text = () => within(file).getByText((shown) => shown.startsWith('+const a')).textContent;
      expect(await within(file).findByText('These are the first 2,000 of 5,613 characters.')).toBeInTheDocument();
      expect(text()).toBe(long.slice(0, 2_000));
      const all = within(file).getByRole('button', { name: 'Show all of fix.patch' });
      expect(all).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(all);
      expect(text()).toBe(long);
      expect(file).toHaveTextContent('These are all 5,613 characters.');
      fireEvent.click(within(file).getByRole('button', { name: 'Show less of fix.patch' }));
      expect(text()).toHaveLength(2_000);
    });

    it('shows the line that the answer ends with when it goes without the files, as the machine writes it', async () => {
      await show(feedOf(answer([KEPT[0]!, { ...KEPT[1]!, name: 'login_fix.patch' }])));
      const card = screen.getByTestId('to-approve-card');
      expect(card).toHaveTextContent('Without the files, the answer ends with: Not sent with this answer: shot.png, login fix.patch.');
      expect(card).toHaveTextContent('Only you see this list:');
      cleanup();
      await show(feedOf(answer([])));
      expect(screen.getByTestId('to-approve-card')).not.toHaveTextContent('Without the files');
    });

    it('names the number on the button and sends the files that are shown', async () => {
      const { sent } = await show(feedOf(answer()));
      expect(buttons()).toEqual(['Send with 2 files', 'Send without the files', 'Edit', 'Do not send']);
      click('Send with 2 files');
      await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/approve', body: { revision: 1, withFiles: true } }]));
    });

    it('sends the edited text without the files', async () => {
      const { sent } = await show(feedOf(answer([KEPT[1]!], { service: 'slack' })));
      expect(screen.getByText('Everybody in the channel can open this file. Look at it before you send it.')).toBeInTheDocument();
      expect(buttons()[0]).toBe('Send with 1 file');
      click('Edit');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: ' ' } });
      for (const name of ['Send the edited answer with 1 file', 'Send without the files']) expect(screen.getByRole('button', { name })).toBeDisabled();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Later.' } });
      click('Send without the files');
      await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/x/approve', body: { revision: 1, text: 'Later.', withoutFiles: true } }]));
    });

    it('is sent as before when no file was kept', async () => {
      const { sent } = await show(feedOf(answer([])));
      expect(buttons()).toEqual(['Send', 'Edit', 'Do not send']);
      expect(screen.getByTestId('to-approve-card')).not.toHaveTextContent(/everybody in the/i);
      click('Send');
      await waitFor(() => expect(sent[0]?.body).toEqual({ revision: 1, withFiles: true }));
    });

    it('shows the sentence of the server when the files were refused, and both buttons stay usable', async () => {
      const lastError = 'Not sent: 100 files are already online for this connection. Each one ends after 7 days. Try again, or press Send without the files.';
      await show(feedOf(answer(KEPT, { lastError })));
      expect(screen.getByRole('alert')).toHaveTextContent(lastError);
      for (const name of ['Send with 2 files', 'Send without the files']) expect(screen.getByRole('button', { name })).toBeEnabled();
    });

    it('waits 170 seconds for a send with files, and 60 for one without', async () => {
      machine(feedOf());
      const limit = vi.spyOn(AbortSignal, 'timeout');
      await approveEntry(answer());
      expect(limit).toHaveBeenLastCalledWith(170_000);
      await approveEntry(answer(), {}, true);
      expect(limit).toHaveBeenLastCalledWith(60_000);
    });

    it('is under Decided with the names that were sent and that were not', async () => {
      await show({ ...feedOf(), decided: [decided({ kind: 'answer', files: { passedOn: ['fix.patch'], left: LEFT } })] });
      const row = screen.getByTestId('to-approve-decided-row');
      expect(within(row).getByText('Sent: fix.patch')).toBeInTheDocument();
      expect(within(row).getByText('Not sent: .env (it may hold a key, a password or a sign-in)')).toBeInTheDocument();
    });
  });

  it('shows under Decided the original, the edit and the outcome', async () => {
    await show({ ...feedOf(), decided: [decided(), decided({ id: 'm-9', status: 'declined', editedText: null, reason: 'Not now' })] });
    const [first, second] = screen.getAllByTestId('to-approve-decided-row');
    expect(first).toHaveTextContent(/^Approved · Mia · Slack · #dev/);
    expect(first).toHaveTextContent(/Mia wrotethe first textYour editthe edited text/);
    expect(second).toHaveTextContent('You answered: Not now');
  });

  it('names under Decided the files that were passed on and those that were not', async () => {
    await show({ ...feedOf(), decided: [
      decided({ files: { passedOn: ['shot.png', 'notes.txt'], left: [{ name: 'budget', why: 'it is in Google Drive' }] } }),
      decided({ id: 'm-8', files: { passedOn: ['a.txt'], left: [] } }),
      decided({ id: 'm-9' }),
    ] });
    const [both, onlyPassed, none] = screen.getAllByTestId('to-approve-decided-row');
    expect(within(both!).getByText('Passed on: shot.png, notes.txt')).toBeInTheDocument();
    expect(within(both!).getByText('Not passed on: budget (it is in Google Drive)')).toBeInTheDocument();
    expect(onlyPassed).toHaveTextContent('Passed on: a.txt');
    expect(onlyPassed).not.toHaveTextContent('Not passed on');
    expect(none).not.toHaveTextContent(/passed on/i);
  });
});
