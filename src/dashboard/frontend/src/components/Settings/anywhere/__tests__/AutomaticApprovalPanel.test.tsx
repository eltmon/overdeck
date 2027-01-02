/** PAN-8246 WI-6: the people with automatic approval in Settings. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToApproveAsker, ToApproveFeed, ToApprovePerson, ToApproveRecipient } from '@overdeck/contracts';

import { counting, feedOf, machine, renderWithClient } from '../../../toApprove/__tests__/fixtures';
import { ToApproveList } from '../../../toApprove/ToApproveList';
import { useToApprove } from '../../../../lib/toApprove';
import { AutomaticApprovalPanel } from '../AutomaticApprovalPanel';

const MIA: ToApprovePerson = { id: 'p-1', service: 'slack', writerId: 'U-MIA', writerName: 'Mia', seconds: 30, since: '2026-12-20T12:00:00.000Z' };
const TOM: ToApprovePerson = { id: 'p-2', service: 'google-chat', writerId: 'users/77', writerName: 'Tom', seconds: 300, since: '2026-12-28T12:00:00.000Z' };
/** The same person, for what Overdeck sends them in one channel (PAN-8410). */
const MIA_OUT: ToApproveRecipient = { id: 'o-1', service: 'slack', personId: 'U-MIA', personName: 'Mia', placeLabel: '#web', seconds: 60, since: '2026-12-29T12:00:00.000Z' };
/** She wrote in a connected channel, and no message of hers waits (PAN-8477). */
const MIA_ASKS: ToApproveAsker = { key: 'tie-1|U-MIA', service: 'slack', personId: 'U-MIA', personName: 'Mia', placeLabel: '#web', since: null };
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/** A machine that changes its people as the real one does. */
function show(people: ToApprovePerson[], entries = feedOf(), extra: Partial<ToApproveFeed> = {}, children = <AutomaticApprovalPanel />) {
  const fake = machine({ ...entries, people, paused: false, ...extra }, (path, body) => {
    if (!path.endsWith('/people')) return undefined;
    const { feed } = fake.state;
    if ('asker' in body) {
      fake.state.feed = { ...feed, askers: feed.askers!.map((one) => (one.key === body['asker'] ? { ...one, since: body['mayStartWork'] ? '2027-01-02T12:00:00.000Z' : null } : one)) };
      return Response.json({});
    }
    const changed = <R extends { readonly id: string }>(rules: readonly R[]): R[] =>
      rules.flatMap((rule) => (rule.id !== body['id'] ? rule : body['remove'] ? [] : { ...rule, seconds: body['seconds'] as number }));
    const next = changed(feed.people!);
    const recipients = feed.recipients && changed(feed.recipients);
    const paused = 'paused' in body ? body['paused'] as boolean : feed.paused;
    fake.state.feed = { ...feed, people: next, ...(recipients ? { recipients } : {}), paused, entries: feed.entries.map((one) => (paused ? { ...one, automatic: { ...one.automatic!, countdown: null } } : { ...one, ...counting(30, { id: one.id, kind: one.kind, outgoing: one.outgoing }) })) };
    return Response.json({ people: next, paused });
  });
  renderWithClient(children);
  return fake;
}
const rows = () => screen.findAllByTestId('automatic-person');
const button = (name: string) => screen.getByRole('button', { name });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings, Automatic approval', () => {
  it('shows name, service, writer id, seconds and the date for each person', async () => {
    show([MIA, TOM]);
    const [mia, tom] = await rows();
    expect(mia).toHaveTextContent(`Mia · SlackU-MIA · Switched on ${day(MIA.since)}`);
    expect(within(mia!).getByRole('spinbutton')).toHaveValue(30);
    expect(tom).toHaveTextContent(`Tom · Google Chatusers/77 · Switched on ${day(TOM.since)}`);
    expect(within(tom!).getByRole('spinbutton')).toHaveValue(300);
  });

  it('saves other seconds from 5 to 3,600, and shows what the machine has then', async () => {
    const { sent } = show([MIA, TOM]);
    const field = within((await rows())[0]!).getByRole('spinbutton');
    const save = button('Save the seconds for Mia');
    expect(save).toBeDisabled();
    for (const wrong of ['4', '3601', '9.5', '']) {
      fireEvent.change(field, { target: { value: wrong } });
      expect(save).toBeDisabled();
    }
    fireEvent.change(field, { target: { value: '45' } });
    fireEvent.click(save);
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/people', body: { id: 'p-1', seconds: 45 } }]));
    await waitFor(() => expect(button('Save the seconds for Mia')).toBeDisabled());
    expect(screen.getAllByRole('spinbutton').map((input) => (input as HTMLInputElement).value)).toEqual(['45', '300']);
  });

  it('removes one person, and says how to switch it on when nobody is left', async () => {
    const { sent } = show([MIA]);
    await rows();
    fireEvent.click(button('Remove Mia'));
    expect(await screen.findByText('No messages go on automatically. Switch it on at a message that waits in To approve.')).toBeInTheDocument();
    expect(sent).toEqual([{ path: '/api/to-approve/people', body: { id: 'p-1', remove: true } }]);
    expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull();
  });

  it('pauses every countdown, which the cards show with a link to this place, and resumes them', async () => {
    function Both() {
      const { feed } = useToApprove();
      return <><AutomaticApprovalPanel /><ToApproveList feed={feed} /></>;
    }
    const { sent } = show([MIA], feedOf(counting(20), counting(25, { id: 'm-2' })), {}, <Both />);
    await rows();
    expect(screen.getAllByTestId('to-approve-countdown')).toHaveLength(2);
    fireEvent.click(button('Pause all'));
    await waitFor(() => expect(screen.queryByTestId('to-approve-countdown')).toBeNull());
    for (const card of screen.getAllByTestId('to-approve-automatic')) {
      expect(card).toHaveTextContent('Automatic approval is paused. Resume it in Settings → Anywhere → Automatic approval.');
      expect(within(card).getByRole('link', { name: 'Automatic approval' })).toHaveAttribute('href', '/settings#anywhere-automatic-approval');
    }
    await waitFor(() => expect(button('Resume')).toBeEnabled());
    fireEvent.click(button('Resume'));
    await waitFor(() => expect(screen.getAllByTestId('to-approve-countdown').map(({ textContent }) => textContent)).toEqual(['Goes on in 30 seconds.', 'Goes on in 30 seconds.']));
    expect(sent.map(({ body }) => body)).toEqual([{ paused: true }, { paused: false }]);
  });

  it('lists both directions', async () => {
    show([MIA], feedOf(), { recipients: [MIA_OUT] });
    await rows();
    const [on, out] = [screen.getByRole('list', { name: 'Their messages go on to Overdeck' }), screen.getByRole('list', { name: 'Overdeck’s messages go out to them' })];
    expect(within(on).getAllByTestId('automatic-person').map(({ textContent }) => textContent)).toEqual([expect.stringMatching(/^Mia · SlackU-MIA/)]);
    const [row] = within(out).getAllByTestId('automatic-person');
    expect(row).toHaveTextContent(`Mia · Slack · #webU-MIA · Switched on ${day(MIA_OUT.since)}`);
    expect(within(row!).getByRole('spinbutton', { name: 'Seconds before a message for Mia in #web goes out' })).toHaveValue(60);
  });

  it('Remove and Save name the right rule', async () => {
    const { sent } = show([MIA], feedOf(), { recipients: [MIA_OUT] });
    await rows();
    fireEvent.change(screen.getByRole('spinbutton', { name: /goes out$/ }), { target: { value: '90' } });
    fireEvent.click(button('Save the seconds for Mia in #web'));
    await waitFor(() => expect(button('Save the seconds for Mia in #web')).toBeDisabled());
    await waitFor(() => expect(button('Remove Mia in #web')).toBeEnabled());
    expect(screen.getAllByRole('spinbutton').map((input) => (input as HTMLInputElement).value)).toEqual(['30', '90']);
    fireEvent.click(button('Remove Mia in #web'));
    expect(await screen.findByText('No messages go out automatically. Switch it on at a message for that person in To approve.')).toBeInTheDocument();
    expect(sent.map(({ body }) => body)).toEqual([{ id: 'o-1', seconds: 90 }, { id: 'o-1', remove: true }]);
    expect(await rows()).toHaveLength(1);
  });

  it('Pause all pauses both, also when only the second list has somebody', async () => {
    function Both() {
      const { feed } = useToApprove();
      return <><AutomaticApprovalPanel /><ToApproveList feed={feed} /></>;
    }
    const out = counting(25, { id: 'm-2', kind: 'answer', answerFirst: null, outgoing: { person: { id: 'U-MIA', name: 'Mia' }, waits: null } });
    show([], feedOf(counting(20), out), { recipients: [MIA_OUT] }, <Both />);
    await rows();
    expect(screen.getAllByTestId('to-approve-countdown')).toHaveLength(2);
    fireEvent.click(button('Pause all'));
    await waitFor(() => expect(screen.queryByTestId('to-approve-countdown')).toBeNull());
    expect(screen.getByTestId('to-approve-outgoing')).toHaveTextContent('Automatic approval is paused.');
    await waitFor(() => expect(button('Resume')).toBeEnabled());
    fireEvent.click(button('Resume'));
    await waitFor(() => expect(screen.getAllByTestId('to-approve-countdown')).toHaveLength(2));
  });

  it('has no second list on a machine that never sends by itself', async () => {
    show([MIA]);
    await rows();
    expect(screen.queryByText('Overdeck’s messages go out to them')).toBeNull();
  });

  describe('who may ask for work (PAN-8477)', () => {
    const toggle = (name = 'Overdeck may start work that Mia asks for in #web') => screen.findByRole('switch', { name });

    it.each([['as usual', {}], ['while automatic approval is paused and nothing waits first', { paused: true, showFirst: false }]])('switches a person without a card on and off, %s', async (_when, extra) => {
      const { sent } = show([], feedOf(), { askers: [MIA_ASKS, { ...MIA_ASKS, key: 'tie-2|U-MIA', placeLabel: '#all' }], ...extra });
      expect(await toggle()).toHaveAttribute('aria-checked', 'false');
      const [row] = screen.getAllByTestId('work-person');
      expect(row).toHaveTextContent(/^Mia · Slack · #webU-MIA$/);
      fireEvent.click(await toggle());
      await waitFor(async () => expect(await toggle()).toHaveAttribute('aria-checked', 'true'));
      expect(screen.getAllByTestId('work-person')[0]).toHaveTextContent(`U-MIA · Switched on ${day('2027-01-02T12:00:00.000Z')}`);
      expect(await toggle('Overdeck may start work that Mia asks for in #all')).toHaveAttribute('aria-checked', 'false');
      await waitFor(async () => expect(await toggle()).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.keyDown(await toggle(), { key: ' ' });
      await waitFor(async () => expect(await toggle()).toHaveAttribute('aria-checked', 'false'));
      expect(sent.map(({ body }) => body)).toEqual([{ asker: 'tie-1|U-MIA', mayStartWork: true }, { asker: 'tie-1|U-MIA', mayStartWork: false }]);
    });

    it('says when nobody has written yet', async () => {
      show([], feedOf(), { askers: [] });
      expect(await screen.findByText('Nobody else has written in a connected channel or space yet.')).toBeInTheDocument();
    });

    it('has no list on a machine without the switch', async () => {
      show([MIA]);
      await rows();
      expect(screen.queryByText('They may ask for work')).toBeNull();
    });
  });

  it('says why a change did not work', async () => {
    machine({ ...feedOf(), people: [MIA] }, () => Response.json({ error: 'This person has no automatic approval any more.' }, { status: 404 }));
    renderWithClient(<AutomaticApprovalPanel />);
    await rows();
    fireEvent.click(button('Remove Mia'));
    expect(await screen.findByRole('alert')).toHaveTextContent('This person has no automatic approval any more.');
  });

  it('offers nothing on a device that may not read it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'no' }, { status: 403 })));
    renderWithClient(<AutomaticApprovalPanel />);
    expect(await screen.findByText(/This device cannot manage automatic approval/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
