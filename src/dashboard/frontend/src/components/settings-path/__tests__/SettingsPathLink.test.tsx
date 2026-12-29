/** PAN-7826 WI-3: what a click on a step of a settings path does. */
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationPullRequestProvider } from '../../chat/TranscriptPullRequestLink';
import { SETTINGS_SECTION_EVENT } from '../../../lib/settingsSection';
import { SettingsPathLink } from '../SettingsPathLink';
import { settingsLinkMode, settingsPlaceFromHref } from '../settingsLinkMode';

const requested = vi.fn();
const onRequest = (event: Event) => requested((event as CustomEvent<string>).detail);

beforeEach(() => {
  requested.mockClear();
  window.addEventListener(SETTINGS_SECTION_EVENT, onRequest);
  window.history.replaceState({ kept: true }, '', '/conv/12');
});

afterEach(() => {
  cleanup();
  window.removeEventListener(SETTINGS_SECTION_EVENT, onRequest);
  window.history.replaceState(null, '', '/');
});

const open = () => {
  render(<SettingsPathLink place="tracker-keys">Tracker Keys</SettingsPathLink>);
  return screen.queryByRole('link', { name: 'Tracker Keys' });
};

describe('SettingsPathLink (PAN-7826)', () => {
  it('opens the place in the app on a plain click', () => {
    const link = open()!;
    expect(link).toHaveAttribute('href', '/settings#tracker-keys');
    expect(link).toHaveAttribute('title', 'Open Settings → Tracker Keys');
    fireEvent.click(link);
    expect(window.location.pathname).toBe('/settings');
    expect(requested).toHaveBeenCalledExactlyOnceWith('tracker-keys');
  });

  it('opens the top of the settings for the word Settings', () => {
    render(<SettingsPathLink place={null}>Settings</SettingsPathLink>);
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(window.location.pathname).toBe('/settings');
    expect(requested).not.toHaveBeenCalled();
  });

  it.each(['ctrlKey', 'metaKey', 'shiftKey', 'altKey'])('leaves a click with %s to the browser', (key) => {
    const link = open()!;
    const click = createEvent.click(link, { [key]: true });
    // Read before happy-dom follows the link.
    let prevented: boolean | undefined;
    document.body.addEventListener('click', (event) => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
    fireEvent(link, click);
    expect(prevented).toBe(false);
    expect(requested).not.toHaveBeenCalled();
  });

  it('opens a new tab in a pop-out', () => {
    window.history.replaceState(null, '', '/popout/conversation/12');
    const link = open()!;
    expect(link).toHaveAttribute('target', '_blank');
    document.body.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(link);
    expect(window.location.pathname).toBe('/popout/conversation/12');
    expect(requested).not.toHaveBeenCalled();
  });

  it('shows text in a shared session', () => {
    window.history.replaceState(null, '', '/#/shared/BCDF-GHJK');
    expect(open()).toBeNull();
    expect(screen.getByText('Tracker Keys')).toBeInTheDocument();
  });

  it('saves the place in the transcript before it leaves', () => {
    render(
      <ConversationPullRequestProvider conversation={{ name: 'c1' }}>
        <div data-testid="messages-timeline-scroll">
          <div data-message-id="m7"><SettingsPathLink place="tracker-keys">Tracker Keys</SettingsPathLink></div>
        </div>
      </ConversationPullRequestProvider>,
    );
    screen.getByTestId('messages-timeline-scroll').getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    document.querySelector<HTMLElement>('[data-message-id]')!.getBoundingClientRect = () => ({ top: 60 }) as DOMRect;
    const replaced = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(screen.getByRole('link'));
    expect(replaced).toHaveBeenCalledWith({ kept: true, transcriptReturn: { conversationName: 'c1', messageId: 'm7', offsetTop: -40 } }, '');
    replaced.mockRestore();
  });
});

describe('settingsLinkMode (PAN-7826)', () => {
  it.each([
    ['/', 'app'], ['/conv/12', 'app'], ['/popout/pane?deck=a&pane=b', 'tab'], ['/terminal/agent-1', 'tab'], ['/?terminal=agent-1', 'tab'],
    ['/m', 'phone'], ['/m/pipeline', 'phone'], ['/memory', 'app'], ['/#/shared/BCDF-GHJK', 'none'], ['/team', 'none'],
  ])('%s is %s', (address, mode) => {
    expect(settingsLinkMode(new URL(address, window.location.origin) as unknown as Location)).toBe(mode);
  });

  it('reads the place of an address of this dashboard only', () => {
    expect(settingsPlaceFromHref('/settings')).toEqual({ id: null });
    expect(settingsPlaceFromHref('/settings#network')).toEqual({ id: 'network' });
    expect(settingsPlaceFromHref(`${window.location.origin}/settings#network`)).toEqual({ id: 'network' });
    for (const other of [undefined, '/settings#nope', '/settings/x', 'https://github.com/settings#network', '/conv/1']) {
      expect(settingsPlaceFromHref(other), other).toBeNull();
    }
  });
});
