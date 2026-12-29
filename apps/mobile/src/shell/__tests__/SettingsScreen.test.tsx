import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DELETE_ON_WEB_HINT, DELETE_STATEMENT } from '../accountDeletionCopy';
import type { Appearance } from '../appearance';
import { APP_VERSION } from '../config';
import { type LiveActivitySetting, type NotificationsSetting, SettingsScreen } from '../SettingsScreen';
import type { AccountRecord, PairedMachine } from '../types';

const browserOpen = vi.hoisted(() => vi.fn(async (_options: { url: string }) => {}));
vi.mock('@capacitor/browser', () => ({ Browser: { open: browserOpen } }));

const ACCOUNT: AccountRecord = { token: 't', deviceId: 'dev-1', label: 'My phone' };

function notificationsSetting(overrides: Partial<NotificationsSetting> = {}): NotificationsSetting {
  return {
    enabled: true,
    permission: 'granted',
    platform: 'ios',
    onChange: vi.fn(),
    prefs: { v: 1, pause: null, muted: [] },
    onPause: vi.fn(),
    onResume: vi.fn(),
    onToggleCategory: vi.fn(),
    unsynced: [],
    ...overrides,
  };
}

function renderSettings(
  notifications?: NotificationsSetting,
  appearance: Appearance = 'system',
  onAppearanceChange: (appearance: Appearance) => void = () => {},
  deletion: { onDeleteAccount?: () => void } = {},
) {
  return render(
    <SettingsScreen
      account={ACCOUNT}
      machines={[]}
      onForget={() => {}}
      onSignOut={async () => {}}
      onBack={() => {}}
      notifications={notifications}
      appearance={appearance}
      onAppearanceChange={onAppearanceChange}
      onDeleteAccount={deletion.onDeleteAccount}
    />,
  );
}

afterEach(() => cleanup());

describe('SettingsScreen appearance (PAN-5041)', () => {
  it('shows Appearance before the account (PAN-7928)', () => {
    renderSettings();
    const group = screen.getByRole('radiogroup', { name: 'Appearance' });
    const account = screen.getByText('Signed in to overdeck.ai');
    expect(group.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("ac1: renders a radiogroup named 'Appearance' with System, Light and Dark, and only System checked", () => {
    renderSettings(undefined, 'system');
    const group = screen.getByRole('radiogroup', { name: 'Appearance' });
    expect(group).toBeTruthy();
    const system = screen.getByRole('radio', { name: /^System/ });
    const light = screen.getByRole('radio', { name: /^Light/ });
    const dark = screen.getByRole('radio', { name: /^Dark/ });
    expect(system.getAttribute('aria-checked')).toBe('true');
    expect(light.getAttribute('aria-checked')).toBe('false');
    expect(dark.getAttribute('aria-checked')).toBe('false');
  });

  it("ac2: tapping Light calls onAppearanceChange('light') once", () => {
    const onAppearanceChange = vi.fn();
    renderSettings(undefined, 'system', onAppearanceChange);
    fireEvent.click(screen.getByRole('radio', { name: /^Light/ }));
    expect(onAppearanceChange).toHaveBeenCalledTimes(1);
    expect(onAppearanceChange).toHaveBeenCalledWith('light');
  });

  it('ac3: with appearance=dark only the Dark radio is checked', () => {
    renderSettings(undefined, 'dark');
    expect(screen.getByRole('radio', { name: /^System/ }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('radio', { name: /^Light/ }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('radio', { name: /^Dark/ }).getAttribute('aria-checked')).toBe('true');
  });
});

describe('SettingsScreen notifications (PAN-4838 WI-9)', () => {
  it('renders no switch without notifications', () => {
    renderSettings();
    expect(screen.getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual(['Match computer']);
  });

  it('shows the switch on and turns it off', () => {
    const onChange = vi.fn();
    renderSettings(notificationsSetting({ onChange }));
    const toggle = screen.getByRole('switch', { name: /Notifications/ });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.textContent).toContain('On');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(false);
    expect(screen.getByText(/end-to-end encrypted/)).toBeTruthy();
  });

  it('says how to turn notifications on in iOS Settings when permission is denied', () => {
    renderSettings(notificationsSetting({ permission: 'denied' }));
    expect(
      screen.getByText('Notifications are off for Overdeck. Open iOS Settings → Notifications → Overdeck to turn them on.'),
    ).toBeTruthy();
  });
});

describe('SettingsScreen notifications on Android (PAN-4840 FR-9)', () => {
  it('says where to turn notifications on in Android Settings when permission is denied', () => {
    renderSettings(notificationsSetting({ permission: 'denied', platform: 'android' }));
    expect(screen.getByText('Off. Turn them on in Android Settings → Apps → Overdeck → Notifications.')).toBeTruthy();
  });

  it('says the build has no push set up when Firebase is missing', () => {
    renderSettings(notificationsSetting({ permission: 'unavailable', platform: 'android' }));
    expect(screen.getByText('Not set up in this build.')).toBeTruthy();
  });
});

describe('SettingsScreen notification prefs (PAN-5019 WI-9)', () => {
  it('renders six category switches with the exact labels, and toggling one off calls onToggleCategory', () => {
    const onToggleCategory = vi.fn();
    renderSettings(notificationsSetting({ onToggleCategory }));
    for (const label of ['Agent questions', 'Plan approvals', 'Permission prompts', 'Finished work', 'Failures', 'Agent stopped responding']) {
      const toggle = screen.getByRole('switch', { name: label });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    }
    fireEvent.click(screen.getByRole('switch', { name: 'Agent stopped responding' }));
    expect(onToggleCategory).toHaveBeenCalledWith('stopped', false);
  });

  it('shows a muted category as off', () => {
    renderSettings(notificationsSetting({ prefs: { v: 1, pause: null, muted: ['failed'] } }));
    expect(screen.getByRole('switch', { name: 'Failures' }).getAttribute('aria-checked')).toBe('false');
  });

  it("calls onPause('hour') from the 1-hour button and onPause('indefinite') from the Pause switch", () => {
    const onPause = vi.fn();
    renderSettings(notificationsSetting({ onPause }));
    fireEvent.click(screen.getByRole('button', { name: 'Pause for 1 hour' }));
    expect(onPause).toHaveBeenCalledWith('hour');
    fireEvent.click(screen.getByRole('switch', { name: /Pause notifications/ }));
    expect(onPause).toHaveBeenCalledWith('indefinite');
  });

  it('calls onResume when the Pause switch is turned off while paused', () => {
    const onResume = vi.fn();
    renderSettings(notificationsSetting({ onResume, prefs: { v: 1, pause: { until: null }, muted: [] } }));
    fireEvent.click(screen.getByRole('switch', { name: /Pause notifications/ }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('renders Paused until text and hides the pause buttons when paused until a future instant', () => {
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    renderSettings(notificationsSetting({ prefs: { v: 1, pause: { until }, muted: [] } }));
    expect(screen.getByText(/^Paused until/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause for 1 hour' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pause until tomorrow 8:00' })).toBeNull();
  });

  it('renders the indefinite-pause text when until is null', () => {
    renderSettings(notificationsSetting({ prefs: { v: 1, pause: { until: null }, muted: [] } }));
    expect(screen.getByText('Paused until you turn it back on')).toBeTruthy();
  });

  it('renders the help line', () => {
    renderSettings(notificationsSetting());
    expect(
      screen.getByText("Pause and notification types apply on each paired machine. The Notifications switch above turns this phone's registration with overdeck.ai off."),
    ).toBeTruthy();
  });

  it('renders the update line for an outdated machine', () => {
    renderSettings(notificationsSetting({ unsynced: [{ label: 'z790', status: 'outdated' }] }));
    expect(screen.getByText('Update Overdeck on z790 to apply these settings.')).toBeTruthy();
  });

  it('renders the not-yet-sent line for a pending or failed machine', () => {
    renderSettings(notificationsSetting({ unsynced: [{ label: 'desk', status: 'pending' }, { label: 'laptop', status: 'failed' }] }));
    expect(screen.getByText('Not yet sent to desk.')).toBeTruthy();
    expect(screen.getByText('Not yet sent to laptop.')).toBeTruthy();
  });

  it('renders the overdeck.ai line for a relayed machine (PAN-5022 D-12)', () => {
    renderSettings(notificationsSetting({ unsynced: [{ label: 'office', status: 'relayed' }, { label: 'desk', status: 'pending' }] }));
    expect(screen.getByText('Saved at overdeck.ai. office applies it when it connects.')).toBeTruthy();
    expect(screen.queryByText('Not yet sent to office.')).toBeNull();
    expect(screen.getByText('Not yet sent to desk.')).toBeTruthy();
  });
});

const LIVE_ACTIVITY_COPY = 'Shows how many items need you and how many agents are running on the lock screen. Apple and overdeck.ai see these two numbers.';
const HINT = 'Turn on Live Activities for Overdeck in iOS Settings.';

function renderWithLiveActivity(liveActivity: LiveActivitySetting | null) {
  return render(
    <SettingsScreen
      account={ACCOUNT}
      machines={[]}
      liveActivity={liveActivity}
      onForget={() => undefined}
      onSignOut={async () => undefined}
      onBack={() => undefined}
      appearance="system"
      onAppearanceChange={() => undefined}
    />,
  );
}

const setting = (over: Partial<LiveActivitySetting> = {}): LiveActivitySetting => ({
  available: true,
  allowed: true,
  enabled: true,
  onChange: vi.fn(),
  ...over,
});

describe('Settings Live Activity row (PAN-4839 WI-10)', () => {
  it('renders the switch and the privacy line on iOS when allowed', () => {
    renderWithLiveActivity(setting());
    const toggle = screen.getByRole('switch', { name: 'Live Activity' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(LIVE_ACTIVITY_COPY)).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('turns the card off and on through onChange', () => {
    const on = setting({ enabled: true });
    renderWithLiveActivity(on);
    fireEvent.click(screen.getByRole('switch', { name: 'Live Activity' }));
    expect(on.onChange).toHaveBeenCalledWith(false);
    cleanup();
    const off = setting({ enabled: false });
    renderWithLiveActivity(off);
    const toggle = screen.getByRole('switch', { name: 'Live Activity' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(off.onChange).toHaveBeenCalledWith(true);
  });

  it('shows the iOS Settings hint instead of the switch when iOS does not allow Live Activities', () => {
    renderWithLiveActivity(setting({ allowed: false }));
    expect(screen.getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual(['Match computer']);
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('renders nothing on Android or on iOS before 16.2', () => {
    renderWithLiveActivity(null);
    expect(screen.queryByText('Live Activity')).toBeNull();
    cleanup();
    renderWithLiveActivity(setting({ available: false }));
    expect(screen.queryByText('Live Activity')).toBeNull();
    expect(screen.getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual(['Match computer']);
  });
});

describe('SettingsScreen delete account (PAN-5107, PAN-5892)', () => {
  it('ac1: renders Delete account after Sign out, followed by the on-web hint and the deletion statement', () => {
    const onDeleteAccount = vi.fn();
    renderSettings(undefined, 'system', () => {}, { onDeleteAccount });
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    expect(buttons.indexOf('Delete account')).toBeGreaterThan(buttons.indexOf('Sign out'));
    expect(screen.getByText(DELETE_ON_WEB_HINT)).toBeTruthy();
    expect(screen.getByText(DELETE_STATEMENT)).toBeTruthy();
  });

  it('ac2: tapping Delete account calls onDeleteAccount once', () => {
    const onDeleteAccount = vi.fn();
    renderSettings(undefined, 'system', () => {}, { onDeleteAccount });
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    expect(onDeleteAccount).toHaveBeenCalledTimes(1);
  });

  it('ac3: tapping Delete account opens no dialog and shows no Type DELETE field', () => {
    renderSettings(undefined, 'system', () => {}, { onDeleteAccount: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('Type DELETE to confirm')).toBeNull();
  });

  it('ac4: Delete account stays enabled after a tap, so a second tap calls onDeleteAccount again', () => {
    const onDeleteAccount = vi.fn();
    renderSettings(undefined, 'system', () => {}, { onDeleteAccount });
    const button = screen.getByRole('button', { name: 'Delete account' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onDeleteAccount).toHaveBeenCalledTimes(2);
    expect(button.hasAttribute('disabled')).toBe(false);
  });

  it('ac5: without onDeleteAccount, neither the on-web hint nor the deletion statement renders', () => {
    renderSettings();
    expect(screen.queryByText(DELETE_ON_WEB_HINT)).toBeNull();
    expect(screen.queryByText(DELETE_STATEMENT)).toBeNull();
  });

  it('ac6: with no onDeleteAccount, no Delete account button renders', () => {
    renderSettings();
    expect(screen.queryByRole('button', { name: 'Delete account' })).toBeNull();
  });
});

describe('SettingsScreen header (PAN-5208)', () => {
  it('puts the ‹ Machines back button and the Settings title in a header', () => {
    const { container } = renderSettings();
    const header = container.querySelector('header');
    expect(header).not.toBeNull();
    expect(header?.contains(screen.getByRole('button', { name: '‹ Machines' }))).toBe(true);
    expect(header?.contains(screen.getByRole('heading', { name: 'Settings' }))).toBe(true);
  });
});

describe('SettingsScreen changelog (PAN-7787)', () => {
  it("opens the changelog at the top in the system browser, beside the app's own version", () => {
    renderSettings();
    const button = screen.getByRole('button', { name: 'Open the changelog' });
    expect(button.textContent).toBe('Changelog');
    expect(button.parentElement?.textContent).toContain(`Overdeck ${APP_VERSION}`);
    fireEvent.click(button);
    expect(browserOpen).toHaveBeenCalledWith({ url: 'https://docs.overdeck.ai/changelog' });
  });
});

describe('SettingsScreen confirmations (PAN-7942)', () => {
  const show = () => {
    const calls = { onForget: vi.fn(), onSignOut: vi.fn(async () => {}) };
    const machines = [{ environmentId: 'e-1', label: 'desk' }, { environmentId: 'e-2', label: 'laptop' }] as unknown as PairedMachine[];
    render(<SettingsScreen account={ACCOUNT} machines={machines} onBack={() => {}} appearance="system" onAppearanceChange={() => {}} {...calls} />);
    return calls;
  };

  it('Forget names the machine and waits for its own confirmation', () => {
    const { onForget } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Forget laptop' }));
    expect(screen.getByRole('dialog', { name: 'Forget laptop?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onForget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Forget laptop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Forget this machine' }));
    expect(onForget).toHaveBeenCalledExactlyOnceWith('e-2');
  });

  it('Sign out says what is lost and waits for its own confirmation', () => {
    const { onSignOut } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(screen.getByRole('dialog', { name: 'Sign out?' }).textContent).toContain('forgets all paired machines');
    expect(onSignOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this phone' }));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });
});
