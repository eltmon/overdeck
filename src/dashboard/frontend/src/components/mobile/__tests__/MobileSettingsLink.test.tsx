/** PAN-7826 WI-5: a tap on a settings path on the phone. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationPullRequestProvider } from '../../chat/TranscriptPullRequestLink';
import { SettingsPath } from '../../settings-path/SettingsPath';
import { MobileSettingsLinkProvider } from '../MobileSettingsLink';
import { PhoneCapabilitiesContext, type PhoneCapabilities } from '../phoneCapabilities';

const openSettingsSheet = vi.fn();
const LINKED = '@env-laptop/20261228-1a2b';

beforeEach(() => {
  openSettingsSheet.mockClear();
  window.history.replaceState(null, '', '/m?conversation=12');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function show({ capabilities = null, conversation = '20261228-aaaa' }: { capabilities?: PhoneCapabilities | null; conversation?: string } = {}) {
  const client = new QueryClient();
  client.setQueryData(['mobile-conversation', LINKED], { name: LINKED, machineLabel: 'laptop' });
  render(
    <QueryClientProvider client={client}>
      <PhoneCapabilitiesContext.Provider value={capabilities}>
        <MobileSettingsLinkProvider openSettingsSheet={capabilities ? undefined : openSettingsSheet}>
          <ConversationPullRequestProvider conversation={{ name: conversation }}>
            <p><SettingsPath to="appearance" /></p>
            <p><SettingsPath to="tracker-keys-connect-jira" /></p>
          </ConversationPullRequestProvider>
        </MobileSettingsLinkProvider>
      </PhoneCapabilitiesContext.Provider>
    </QueryClientProvider>,
  );
}
const tap = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('settings paths on the phone (PAN-7826)', () => {
  it("opens the phone's settings for Appearance", () => {
    show();
    tap('Appearance');
    expect(openSettingsSheet).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says that Tracker Keys is on the computer', () => {
    show();
    expect(screen.queryByRole('link')).toBeNull();
    tap('Tracker Keys');
    expect(screen.getByRole('dialog', { name: 'On the computer' }))
      .toHaveTextContent(`This setting is on ${window.location.host}. Open there: Settings → Tracker Keys`);
    tap('Close');
    tap('Connect Jira');
    expect(screen.getByRole('dialog')).toHaveTextContent('Open there: Settings → Tracker Keys → Connect Jira');
    expect(openSettingsSheet).not.toHaveBeenCalled();
  });

  it("offers the app's own settings screen in the phone app", () => {
    vi.stubGlobal('__OVERDECK_NATIVE__', true);
    const openSettings = vi.fn();
    show({ capabilities: { machineLabel: 'desk', openSettings } });
    tap('Appearance');
    tap("Open this phone's settings");
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    tap('Tracker Keys');
    expect(screen.getByRole('dialog')).toHaveTextContent('This setting is on desk. Open there: Settings → Tracker Keys');
  });

  it('names the linked machine, also for a setting the phone has', () => {
    show({ conversation: LINKED });
    tap('Appearance');
    expect(screen.getByRole('dialog', { name: 'On the computer' })).toHaveTextContent('This setting is on laptop. Open there: Settings → Appearance');
    expect(openSettingsSheet).not.toHaveBeenCalled();
  });
});
