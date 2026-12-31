/**
 * A press on a Jira button anywhere in the app, handed over to the Jira box in Settings (PAN-8217 D-4).
 *
 * A browser opens a tab only inside a click, but the address of the Atlassian page is known later, after
 * the box has asked for it. So the press opens an empty tab here, and the box, which may not be mounted
 * yet, takes the request once and points the tab at Atlassian.
 */
import { create } from 'zustand';

import { requestSettingsSection } from './settingsSection';

/** Where the sign-in page will open. */
export interface JiraTab {
  /** False when there is no tab to use, because the browser blocked it or the person closed it. */
  go(url: string): boolean;
  close(): void;
}

export type JiraSetupStep = 'sign_in' | 'token' | 'account';

interface JiraSetupRequest {
  readonly step: JiraSetupStep;
  /** The site to repair; null when no site is set up yet. */
  readonly site: string | null;
  /** Opened in the click; only for `sign_in`. */
  readonly tab: JiraTab | null;
}

/** Call it inside the click. The desktop app refuses a window of a foreign page and opens the browser instead. */
export function openJiraTab(): JiraTab {
  const bridge = window.overdeckBridge;
  if (bridge?.isDesktopApp?.() === true) {
    return {
      go: (url) => {
        void bridge.openExternal(url);
        return true;
      },
      close: () => undefined,
    };
  }
  const tab = window.open('about:blank', '_blank');
  return {
    go: (url) => {
      if (!tab || tab.closed) return false;
      tab.opener = null;
      tab.location.href = url;
      return true;
    },
    close: () => tab?.close(),
  };
}

export const useJiraSetup = create<{ request: JiraSetupRequest | null }>(() => ({ request: null }));

/** Asks the Jira box for `step`, and Settings to show the box. The caller opens Settings. */
export function requestJiraSetup({ step, site }: Omit<JiraSetupRequest, 'tab'>): void {
  useJiraSetup.getState().request?.tab?.close();
  useJiraSetup.setState({ request: { step, site, tab: step === 'sign_in' ? openJiraTab() : null } });
  requestSettingsSection('tracker-keys-connect-jira');
}

/** The waiting request, once. */
export function takeJiraSetup(): JiraSetupRequest | null {
  const { request } = useJiraSetup.getState();
  if (request !== null) useJiraSetup.setState({ request: null });
  return request;
}
