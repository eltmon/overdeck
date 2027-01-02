/**
 * The look of the phone screens (PAN-7942), shared by `/m` and the phone app's shell.
 *
 * `PhoneAppearance` is the root of a phone screen. It loads the phone tokens, gives the page the
 * shared default theme when none is selected, and on `/m` follows System / Light / Dark. The theme
 * goes on <html>, because the page background, sheets and toasts render outside this element; a
 * theme that is already there stays. It reads and writes no server setting: the theme picker and
 * its storage are PAN-7975.
 *
 * Its class `phone-page` marks the phone's page for the field rule of phoneTokens.css (PAN-8568).
 *
 * `PhoneStatus` shows one state as a colored dot and a word, never as a color alone.
 */
import { DEFAULT_DESIGN_LANGUAGE } from '@overdeck/contracts';
import { type ReactNode, useLayoutEffect } from 'react';

import { useMobileAppearance } from './useMobileAppearance';
import './phoneTokens.css';

export function PhoneAppearance({ name, children }: { name: string; children: ReactNode }) {
  useLayoutEffect(() => {
    const { dataset } = document.documentElement;
    if (!dataset.theme) dataset.theme = DEFAULT_DESIGN_LANGUAGE;
  }, []);
  // A no-op in the phone app, where ShellApp's installAppearance owns light and dark.
  useMobileAppearance();
  return (
    // app-viewport-shell: pinned to the visual viewport (PAN-5585), so the shell never makes the
    // document overflow and the iOS keyboard never pushes the header off-screen.
    <div data-component={name} className="phone-page phone-surface app-viewport-shell flex flex-col bg-background text-foreground">
      {children}
    </div>
  );
}

export type PhoneStatusKind = 'running' | 'waiting' | 'failed' | 'completed';

/** Running is blue, waiting for a person amber, failed red and completed green. */
export function PhoneStatus({ status, children }: { status: PhoneStatusKind; children: ReactNode }) {
  return (
    <span data-component="phone-status" data-status={status} className="phone-status">
      <span aria-hidden="true" className="phone-dot" />
      {children}
    </span>
  );
}
