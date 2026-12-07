/**
 * The phone's transcript-link context (PAN-6051 D-10). `MobileApp` provides it; on the desktop it
 * is null and `TranscriptLink` keeps its Stage-deck routing. Kept in its own module so the
 * desktop bundle, which renders `TranscriptLink`, does not load the phone's sheets.
 */
import { createContext } from 'react';

export { isLoopbackUrl } from './loopbackUrl';

export interface MobileBrowserLinkActions {
  /** Opens or reuses the owner's tab for `url` and shows it full screen. */
  readonly openInBrowser: (url: string, conversationName: string | null) => void;
  /** The long-press action sheet for a link. */
  readonly showActions: (url: string, conversationName: string | null) => void;
}

export const MobileBrowserLinkContext = createContext<MobileBrowserLinkActions | null>(null);

/** How long a press on a transcript link takes to open its action sheet. */
export const LINK_LONG_PRESS_MS = 500;
