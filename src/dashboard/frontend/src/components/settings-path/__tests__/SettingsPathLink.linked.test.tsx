/** PAN-7826 WI-5: a settings path in a conversation of a linked machine. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast, Toaster } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_SECTION_EVENT } from '../../../lib/settingsSection';
import { ConversationPullRequestProvider } from '../../chat/TranscriptPullRequestLink';
import { MACHINES_QUERY_KEY } from '../../Settings/anywhere/machinesApi';
import { SettingsPathLink } from '../SettingsPathLink';
import { installSettingsPathToasts } from '../settingsPathToasts';

const openedHere = vi.fn();

beforeEach(() => {
  installSettingsPathToasts();
  openedHere.mockClear();
  window.addEventListener(SETTINGS_SECTION_EVENT, openedHere);
  window.history.replaceState(null, '', '/conv/x');
});

afterEach(() => {
  cleanup();
  window.removeEventListener(SETTINGS_SECTION_EVENT, openedHere);
  window.history.replaceState(null, '', '/');
});

function show(routes: ReadonlyArray<{ kind: string; url: string }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(MACHINES_QUERY_KEY, { links: [{ environmentId: 'env-desk', label: 'desk', routes }], inbound: [] });
  render(
    <QueryClientProvider client={client}>
      <ConversationPullRequestProvider conversation={{ name: '@env-desk/20261228-1a2b' }}>
        <SettingsPathLink place="tracker-keys">Tracker Keys</SettingsPathLink>
      </ConversationPullRequestProvider>
      <Toaster />
    </QueryClientProvider>,
  );
}

describe('SettingsPathLink in a linked conversation (PAN-7826)', () => {
  it("opens the linked machine's dashboard", () => {
    show([{ kind: 'lan', url: 'tcp://192.168.1.5:3011' }, { kind: 'tailnet', url: 'wss://desk.tail1234.ts.net/ws/link' }]);
    const link = screen.getByRole('link', { name: 'Tracker Keys' });
    expect(link).toHaveAttribute('href', 'https://desk.tail1234.ts.net/settings#tracker-keys');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('title', 'Open Settings → Tracker Keys on desk');
  });

  it('names the machine when no address is known, and never opens the local settings', async () => {
    show([{ kind: 'lan', url: 'tcp://192.168.1.5:3011' }]);
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tracker Keys' }));
    expect(await screen.findByText('This setting is on desk. Open Overdeck on that machine: Settings → Tracker Keys.')).toBeInTheDocument();
    // The message is about the other machine, so it has no link to this one either.
    expect(screen.queryByRole('link')).toBeNull();
    expect(window.location.pathname).toBe('/conv/x');
    expect(openedHere).not.toHaveBeenCalled();
  });

  it('an error toast of a linked conversation never opens the local settings', async () => {
    show([{ kind: 'tailnet', url: 'wss://desk.tail1234.ts.net/ws/link' }]);
    const links = screen.getAllByRole('link').length;
    // As link-client.ts passes on an error of the machine desk.
    act(() => { toast.error('Resume failed. Set claude.permissionMode: bypass in Settings on desk → Permissions.'); });
    fireEvent.click(await screen.findByText(/Settings on desk → Permissions/));
    expect(screen.getAllByRole('link')).toHaveLength(links);
    expect(window.location.pathname).toBe('/conv/x');
    expect(openedHere).not.toHaveBeenCalled();
  });
});
