/** What the list says about messages that go on by themselves (PAN-8246), and about those that a conversation prepared (PAN-8348). */
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToApproveList } from '../ToApproveList';
import { counting, decided, entry, feedOf, NO_RULE, renderWithClient } from './fixtures';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-29T09:00:00.000Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the list of To approve with countdowns', () => {
  it('says how many messages go on, and when the next one does', async () => {
    renderWithClient(<ToApproveList feed={feedOf(counting(60), counting(30, { id: 'm-2' }), entry({ id: 'm-3', automatic: NO_RULE }))} />);
    const summary = screen.getByTestId('to-approve-automatic-summary');
    expect(summary).toHaveTextContent('2 messages go on automatically, the next one in 30 seconds.');
    await act(async () => { await vi.advanceTimersByTimeAsync(18_000); });
    expect(summary).toHaveTextContent('2 messages go on automatically, the next one in 12 seconds.');
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(summary).toHaveTextContent('2 messages go on automatically, the next one now.');
  });

  it('speaks of one message, and of none when nothing counts', () => {
    const { unmount } = renderWithClient(<ToApproveList feed={feedOf(counting(125))} />);
    expect(screen.getByTestId('to-approve-automatic-summary')).toHaveTextContent('1 message goes on automatically, in 2 min 5 s.');
    unmount();
    renderWithClient(<ToApproveList feed={feedOf(entry({ automatic: NO_RULE }))} />);
    expect(screen.queryByTestId('to-approve-automatic-summary')).toBeNull();
  });

  it('says what goes out, and what goes on or out (PAN-8410)', () => {
    const out = (seconds: number, id: string) => counting(seconds, { id, kind: 'answer', answerFirst: null, outgoing: { person: { id: 'U2', name: 'Mia' }, waits: null } });
    const { unmount } = renderWithClient(<ToApproveList feed={feedOf(out(30, 'a'))} />);
    expect(screen.getByTestId('to-approve-automatic-summary')).toHaveTextContent('1 message goes out automatically, in 30 seconds.');
    unmount();
    renderWithClient(<ToApproveList feed={feedOf(out(30, 'a'), out(60, 'b'), counting(12))} />);
    expect(screen.getByTestId('to-approve-automatic-summary')).toHaveTextContent('3 messages go on or out automatically, the next one in 12 seconds.');
  });

  it('shows under Decided what went out by itself, with its files (PAN-8410)', () => {
    const sent = decided({ kind: 'answer', automaticAfter: 30, editedText: null, files: { passedOn: ['budget.csv'], left: [] } });
    renderWithClient(<ToApproveList feed={{ ...feedOf(), decided: [sent] }} />);
    expect(screen.getByTestId('to-approve-decided-row')).toHaveTextContent(/^Sent automatically after 30 s · Answer to Mia · Slack.*Sent: budget\.csv$/);
  });

  it('shows under Decided what went on by itself', () => {
    renderWithClient(<ToApproveList feed={{ ...feedOf(), decided: [decided({ automaticAfter: 30, editedText: null }), decided({ id: 'm-9' })] }} />);
    const [automatic, approved] = screen.getAllByTestId('to-approve-decided-row');
    expect(automatic).toHaveTextContent(/^Approved automatically after 30 s · Mia · Slack/);
    expect(approved).toHaveTextContent(/^Approved · Mia/);
  });
});

describe('the list of To approve with guests and teammates (PAN-7885)', () => {
  it('says that an entry ended with its shared session, and keeps the text of the other services', () => {
    const rows = [
      decided({ service: 'shared-session', status: 'disconnected', text: '', editedText: null }),
      decided({ id: 'm-9', status: 'disconnected', text: '', editedText: null }),
    ];
    renderWithClient(<ToApproveList feed={{ ...feedOf(), decided: rows }} />);
    const [shared, slack] = screen.getAllByTestId('to-approve-decided-row');
    expect(shared).toHaveTextContent(/^Ended, because the shared session ended · Mia · Shared session · /);
    expect(slack).toHaveTextContent(/^Deleted, because you disconnected the account · Mia · Slack · /);
  });

  it.each([
    ['shared-session', 'Shared session', 'Only Mia, and only until this shared session ends.'],
    ['team', 'Team', 'Only Mia, in every project that this team shares with you.'],
  ] as const)('names the service %s, and how far a rule for its writer goes', (service, name, holds) => {
    renderWithClient(<ToApproveList feed={feedOf(entry({ service, automatic: NO_RULE }))} />);
    expect(screen.getByText(new RegExp(`^${name} · Launch room · `))).toBeInTheDocument();
    expect(screen.getByTestId('to-approve-automatic')).toHaveTextContent(holds);
  });
});

describe('the list of To approve with prepared messages (PAN-8348)', () => {
  const prepared = { kind: 'answer', prepared: true, placeLabel: '#launch', editedText: null } as const;

  it('a replaced message is listed as replaced', () => {
    renderWithClient(<ToApproveList feed={{ ...feedOf(), decided: [decided({ ...prepared, status: 'withdrawn' }), decided({ ...prepared, id: 'm-9' })] }} />);
    const [replaced, sent] = screen.getAllByTestId('to-approve-decided-row');
    expect(replaced).toHaveTextContent(/^Replaced by a newer message · Message from your conversation · Slack · #launch · /);
    expect(sent).toHaveTextContent(/^Sent · Message from your conversation · Slack · #launch · /);
    expect(replaced).not.toHaveTextContent('Mia');
  });

  it('says nothing about messages of other people while nobody else can write', () => {
    const feed = { ...feedOf(entry({ kind: 'answer', answerFirst: null, prepared: { to: null } })), noticeSeen: false };
    const { unmount } = renderWithClient(<ToApproveList feed={{ ...feed, othersCanWrite: false }} />);
    expect(screen.queryByTestId('to-approve-notice')).toBeNull();
    unmount();
    renderWithClient(<ToApproveList feed={feed} />);
    expect(screen.getByTestId('to-approve-notice')).toBeInTheDocument();
  });
});
