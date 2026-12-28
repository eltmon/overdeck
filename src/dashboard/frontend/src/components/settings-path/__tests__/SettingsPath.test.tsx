/** PAN-7826 WI-4: settings paths in the dashboard's own texts. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpawnFailedView } from '../../chat/ConversationPlaceholders';
import { SettingsPath } from '../SettingsPath';
import { SettingsPathText } from '../SettingsPathText';
import { installSettingsPathToasts } from '../settingsPathToasts';

const links = (root: ParentNode = document) =>
  [...root.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('SettingsPath (PAN-7826)', () => {
  it('shows the registry names', () => {
    const onNavigate = vi.fn();
    const { container } = render(<p>Open <SettingsPath to="tracker-keys-connect-jira" onNavigate={onNavigate} />.</p>);
    expect(container.textContent).toBe('Open Settings → Tracker Keys → Connect Jira.');
    expect(links()).toEqual([
      ['Settings', '/settings'], ['Tracker Keys', '/settings#tracker-keys'], ['Connect Jira', '/settings#tracker-keys-connect-jira'],
    ]);
    fireEvent.click(screen.getByRole('link', { name: 'Tracker Keys' }));
    expect(window.location.pathname).toBe('/settings');
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('links a path inside a server message', () => {
    const text = 'No key. Add it in Settings → Providers → Google, or in Settings → Nope.';
    const { container } = render(<SettingsPathText text={text} />);
    expect(container.textContent).toBe(text);
    const expected = [['Settings', '/settings'], ['Providers', '/settings#providers'], ['Google', '/settings#provider-google']];
    expect(links()).toEqual(expected);
    cleanup();
    render(<SpawnFailedView error={text} />);
    expect(links()).toEqual(expected);
  });

  it('links a path in a toast', async () => {
    installSettingsPathToasts();
    installSettingsPathToasts();
    render(<Toaster />);
    act(() => {
      toast.error('Sign in under Settings → Usage', { description: 'Or open Settings → Network.', action: { label: 'Retry', onClick: () => {} } });
      toast.success('Saved');
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(links()).toEqual([['Settings', '/settings'], ['Usage', '/settings#usage'], ['Settings', '/settings'], ['Network', '/settings#network']]);
  });
});
