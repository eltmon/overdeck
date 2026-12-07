import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportCheckInput } from '@overdeck/contracts';
import { WaitStep } from '../WaitStep';

// PAN-6045 §5.14 / approved states import.quit, import.keychain, import.fda.

const input: BrowserCookieImportCheckInput = { kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' };

const renderWait = (wait: 'quit' | 'keychain' | 'fda', reason: string, platform: string, browser = 'Chrome') => {
  const handlers = { onRetry: vi.fn(), onBack: vi.fn(), onCancel: vi.fn(), onOpenSystemSettings: vi.fn() };
  render(<WaitStep wait={wait} reason={reason} browser={browser} platform={platform} input={input} pending={false} {...handlers} />);
  return handlers;
};

describe('WaitStep', () => {
  it('asks to close the browser and posts the same check again', () => {
    const handlers = renderWait('quit', 'browserRunning', 'linux');
    expect(screen.getByText('Close Chrome to import its cookies')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(handlers.onRetry).toHaveBeenCalledWith(input);
  });

  it('words the keychain step for Linux and macOS', () => {
    renderWait('keychain', 'needsKeychainApproval', 'linux');
    expect(screen.getByText("Unlock your keyring to read Chrome's cookies")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('words the keychain step for macOS', () => {
    renderWait('keychain', 'needsKeychainApproval', 'darwin');
    expect(screen.getByText("Allow Keychain access to read Chrome's cookies")).toBeInTheDocument();
  });

  it('lists the Full Disk Access steps with the terminal note and opens System Settings', () => {
    const handlers = renderWait('fda', 'needsFullDiskAccess', 'darwin', 'Safari');
    expect(screen.getByText('Allow Full Disk Access so Overdeck can read Safari cookies')).toBeInTheDocument();
    expect(screen.getByText('Turn on Overdeck.')).toBeInTheDocument();
    expect(screen.getByText('If you started Overdeck from a terminal with pan up, turn on that terminal app instead.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(handlers.onOpenSystemSettings).toHaveBeenCalledOnce();
  });

  it('shows the copy the server sent, which names the Keychain item', () => {
    const handlers = { onRetry: vi.fn(), onBack: vi.fn(), onCancel: vi.fn(), onOpenSystemSettings: vi.fn() };
    render(
      <WaitStep
        wait="keychain"
        reason="needsKeychainApproval"
        browser="Helium"
        platform="darwin"
        input={input}
        serverCopy={{ title: "Allow Keychain access to read Helium's cookies", message: 'macOS asks whether Overdeck may use "Helium Storage Key". Choose Allow, then try again.' }}
        pending={false}
        {...handlers}
      />,
    );
    expect(screen.getByText('macOS asks whether Overdeck may use "Helium Storage Key". Choose Allow, then try again.')).toBeInTheDocument();
  });
});
