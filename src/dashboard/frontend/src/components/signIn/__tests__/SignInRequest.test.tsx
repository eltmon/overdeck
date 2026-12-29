/** PAN-7838 WI-3: a sign-in in the person's own browser, and how its link leaves each kind of app. */
import type { NeedsYouSignIn, NeedsYouSignInGroup } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type PhoneCapabilities, PhoneCapabilitiesContext } from '../../mobile/phoneCapabilities';
import { SignInRequest } from '../SignInRequest';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const URL_SLACK = 'https://api.slack.com/apps?team=T1#new';
const asker = { agentId: 'agent-pan-1', agentKind: 'agent' } as const;
const slack: NeedsYouSignIn = { ...asker, id: 'request-1', site: 'Slack', reason: 'To create the app', tabId: '', url: URL_SLACK, why: null };
const github: NeedsYouSignIn = { ...slack, id: 'request-2', site: 'GitHub', reason: 'To add a webhook', url: 'https://github.com/settings' };

function show(browser: 'own' | 'overdeck', signIns: NeedsYouSignIn[], capabilities: PhoneCapabilities | null = null) {
  const id = `${browser === 'own' ? 'own-' : ''}sign-in:PAN-1`;
  const group: NeedsYouSignInGroup = { ...asker, id, kind: 'sign-in', browser, issueId: 'PAN-1', expiresAt: '2026-12-29T00:00:00.000Z', signIns };
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = render(
    <QueryClientProvider client={client}>
      <PhoneCapabilitiesContext.Provider value={capabilities}><SignInRequest group={group} /></PhoneCapabilitiesContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, invalidate };
}

/** Clicks the link; true when the page itself would follow it. */
function followed(link: HTMLElement): boolean {
  const click = createEvent.click(link);
  // The test environment must not navigate, so the default is stopped after the component had its say.
  let prevented = false;
  document.addEventListener('click', (event) => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
  fireEvent(link, click);
  return !prevented;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.overdeckBridge;
});

describe('in the own browser', () => {
  it('has one link to the page, Done and Decline, and no way into the browser of Overdeck', () => {
    const { container } = show('own', [slack]);
    expect(screen.getByText('Slack').parentElement).toHaveTextContent('Slack: To create the app');
    const link = screen.getByRole('link', { name: 'Open api.slack.com' });
    expect(link).toHaveAttribute('href', URL_SLACK);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('title', URL_SLACK);
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Done', 'Decline']);
    expect(screen.getByText('Opens in your own browser. Press Done when you are signed in.')).toBeInTheDocument();
    expect(container.innerHTML).not.toContain('/m/browser');
    expect(followed(link)).toBe(true);
  });

  it.each([['Done', 'done'], ['Decline', 'declined']])('%s posts the outcome of its own site and reads the list again', async (name, outcome) => {
    const fetchMock = vi.fn(async () => Response.json({ status: outcome }));
    vi.stubGlobal('fetch', fetchMock);
    const { invalidate } = show('own', [slack, github]);
    fireEvent.click(within(screen.getAllByRole('listitem')[1]!).getByRole('button', { name }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['agent-requests'] }));
    expect(fetchMock.mock.calls).toEqual([['/api/agent-requests/request-2/sign-in', expect.objectContaining({ method: 'POST', body: JSON.stringify({ outcome }) })]]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['the answer of the dashboard', async () => Response.json({ error: 'request is expired' }, { status: 409 }), 'HTTP 409: request is expired'],
    ['a dashboard that is gone', async () => { throw new TypeError('x'); }, 'Could not reach the dashboard'],
  ])('shows %s as text, and can be pressed again', async (_name, fetchImpl, text) => {
    vi.stubGlobal('fetch', vi.fn(fetchImpl));
    show('own', [slack]);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled());
  });

  it('leaves the phone app through its capability, and the page stays', () => {
    const openExternal = vi.fn(async () => undefined);
    show('own', [slack], { machineLabel: 'desk', openExternal });
    expect(followed(screen.getByRole('link'))).toBe(false);
    expect(openExternal.mock.calls).toEqual([[URL_SLACK]]);
  });

  it('leaves the desktop app through its bridge, and the page stays', () => {
    const openExternal = vi.fn(async () => undefined);
    window.overdeckBridge = { isDesktopApp: () => true, openExternal } as unknown as typeof window.overdeckBridge;
    show('own', [slack]);
    expect(followed(screen.getByRole('link'))).toBe(false);
    expect(openExternal.mock.calls).toEqual([[URL_SLACK]]);
  });
});

it("names Overdeck's browser on the button, and says why only when it is known", () => {
  show('overdeck', [{ ...slack, url: null, tabId: 'tab-1', why: 'The session stays open for hours.' }, { ...github, url: null, tabId: 'tab-2' }]);
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(["Open in Overdeck's browser"]);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getAllByText(/^Why there:/).map((line) => line.textContent)).toEqual(['Why there: The session stays open for hours.']);
});
