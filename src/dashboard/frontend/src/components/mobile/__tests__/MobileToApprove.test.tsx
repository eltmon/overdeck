/** PAN-7881 WI-4: the phone tab "To approve", also inside the phone app's shell. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionState } from '../../../lib/connectionState';
import { useToApproveDrafts, type ToApproveFeed } from '../../../lib/toApprove';
import { decided, entry, feedOf, machine, renderWithClient } from '../../toApprove/__tests__/fixtures';
import MobileApp, { readMobileRoute } from '../MobileApp';

vi.mock('../../EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../MobileNeedsYou', () => ({ MobileNeedsYou: () => <h2>Needs you list</h2> }));
vi.mock('../NetworkLine', () => ({ NetworkLine: () => null }));
vi.mock('../../NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../browser/MobileBrowserFloat', () => ({ MobileBrowserFloat: () => null }));
vi.mock('../../../lib/notificationPause', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notificationPause')>()),
  useNotificationPauseSync: () => {},
}));

const tabs = () => within(screen.getByRole('navigation', { name: 'Phone sections' }));

function open(path: string, feed: ToApproveFeed) {
  window.history.replaceState({}, '', path);
  const fake = machine(feed);
  renderWithClient(<MobileApp />);
  return fake;
}

describe.each([['the browser', false], ['the phone app', true]])('To approve in %s', (_where, native) => {
  beforeEach(() => {
    if (native) vi.stubGlobal('__OVERDECK_NATIVE__', true);
    useConnectionState.setState({ sessionAuthFailed: false, hasSnapshot: true });
  });
  afterEach(() => {
    cleanup();
    useToApproveDrafts.setState({ drafts: {} });
    window.history.replaceState({}, '', '/');
    vi.unstubAllGlobals();
  });

  it('has a tab with the number right after Needs you', async () => {
    open('/m', feedOf(entry(), entry({ id: 'm-2' })));
    const tab = await screen.findByRole('button', { name: 'To approve, 2 waiting' });
    expect(tabs().getAllByRole('button')[1]).toBe(tab);
    expect(screen.getByTestId('mobile-to-approve-count')).toHaveTextContent('2');
    fireEvent.click(tab);
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m?tab=to-approve');
    expect(screen.getAllByTestId('to-approve-card')).toHaveLength(2);
  });

  it('has no tab when nothing waits and nobody else can write', async () => {
    open('/m', { ...feedOf(), othersCanWrite: false });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/to-approve')).toBe(true));
    await screen.findByText('Needs you list');
    expect(tabs().queryByText('To approve')).toBeNull();
  });

  it('opens the entry of a notification, and edits and approves it there', async () => {
    const { sent } = open('/m?tab=to-approve&entry=m-2', feedOf(entry(), entry({ id: 'm-2', revision: 3, writerName: 'Tom' })));
    const card = (await screen.findAllByTestId('to-approve-card'))[1]!;
    expect(card).toHaveClass('border-ring');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card).getByRole('textbox'), { target: { value: 'from the phone' } });
    fireEvent.click(within(card).getByRole('checkbox', { name: 'Show me the answer first' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Approve the edited text' }));
    await waitFor(() => expect(sent).toEqual([{ path: '/api/to-approve/m-2/approve', body: { revision: 3, text: 'from the phone', answerFirst: true } }]));
  });

  it('shows what became of an entry that was decided on another device, and one that is not kept any more', async () => {
    open('/m?tab=to-approve&entry=m-0', { ...feedOf(), othersCanWrite: false, decided: [decided()] });
    expect((await screen.findByTestId('to-approve-decided-row')).closest('details')).toHaveAttribute('open');
    cleanup();
    open('/m?tab=to-approve&entry=m-7', { ...feedOf(), decided: [decided()] });
    expect(await screen.findByText('This message is not in the list any more.')).toBeInTheDocument();
  });
});

describe('the address of an entry', () => {
  it('is read back', () => {
    expect(readMobileRoute('?tab=to-approve&entry=m-1')).toMatchObject({ tab: 'to-approve', entryId: 'm-1', subjectId: null });
  });

  // An app from before PAN-7881 does not know the tab: it shows Needs you, and sends nothing.
  it('opens Needs you where the tab is not known', () => {
    expect(readMobileRoute('?tab=not-known-here&entry=m-1')).toMatchObject({ tab: 'needs-you', subjectId: null });
  });
});
