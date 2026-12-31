/** PAN-8246 WI-6: the people with automatic approval in Settings. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToApproveFeed, ToApprovePerson } from '@overdeck/contracts';

import { counting, feedOf, machine, renderWithClient } from '../../../toApprove/__tests__/fixtures';
import { ToApproveList } from '../../../toApprove/ToApproveList';
import { useToApprove } from '../../../../lib/toApprove';
import { AutomaticApprovalPanel } from '../AutomaticApprovalPanel';

const MIA: ToApprovePerson = { id: 'p-1', service: 'slack', writerId: 'U-MIA', writerName: 'Mia', seconds: 30, since: '2026-12-20T12:00:00.000Z' };
const TOM: ToApprovePerson = { id: 'p-2', service: 'google-chat', writerId: 'users/77', writerName: 'Tom', seconds: 300, since: '2026-12-28T12:00:00.000Z' };
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/** A machine that changes its people as the real one does. */
function show(people: ToApprovePerson[], entries = feedOf(), extra: Partial<ToApproveFeed> = {}, children = <AutomaticApprovalPanel />) {
  const fake = machine({ ...entries, people, paused: false, ...extra }, (path, body) => {
    if (!path.endsWith('/people')) return undefined;
    const { feed } = fake.state;
    const next = 'paused' in body
      ? feed.people!
      : feed.people!.flatMap((person) => (person.id !== body['id'] ? person : body['remove'] ? [] : { ...person, seconds: body['seconds'] as number }));
    const paused = 'paused' in body ? body['paused'] as boolean : feed.paused;
    fake.state.feed = { ...feed, people: next, paused, entries: feed.entries.map((one) => (paused ? { ...one, automatic: { ...one.automatic!, countdown: null } } : counting(30, { id: one.id }))) };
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
