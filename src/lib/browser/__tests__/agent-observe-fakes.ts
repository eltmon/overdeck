// PAN-6043: a one-tab harness for the P7 observe modules — a real AgentBrowser and AgentSessions
// with real control lanes over a fake host, so mutations claim, reads observe and teardown runs
// on the system lane exactly as in production.
import { EventEmitter } from 'node:events';

import type { BrowserAutomationConsoleEntry, BrowserAutomationNetworkEntry, BrowserTabSnapshot } from '@overdeck/contracts';

import { AgentBrowser } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import type { ObserveRuntime } from '../agent-observe-runtime.js';
import { AgentSessions } from '../agent-sessions.js';
import type { ServerTab } from '../host-types.js';
import { buildNavigationPolicyInput } from '../navigation-policy.js';
import { SessionControl } from '../session-control.js';
import { claimForAgent } from '../tab-control.js';

export const OBSERVE_NOW = Date.UTC(2026, 11, 6, 1);

export const agentCaller = (agentId = 'agent-pan-1', uploadRoots: readonly string[] = []): BrowserCaller => ({
  kind: 'agent',
  agentId,
  agentKind: 'agent',
  label: `${agentId} · work`,
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots,
});

export const operatorCaller: BrowserCaller = { kind: 'operator', label: 'Operator' };

export interface ObserveHarnessOptions {
  /** The tab's profile; anything but `agents` is a foreign profile. */
  readonly profileId?: string;
  readonly viewers?: number;
  /** Extra page members (the base page is an EventEmitter with `url()`). */
  readonly page?: Record<string, unknown>;
  /** Extra tab members. */
  readonly tab?: Record<string, unknown>;
  readonly overdeckHome?: string;
}

export function observeHarness(options: ObserveHarnessOptions = {}) {
  const snapshot: BrowserTabSnapshot = {
    tabId: 'tab-1',
    owner: { kind: 'issue', issueId: 'PAN-1' },
    profileId: options.profileId ?? 'agents',
    navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' },
    lifecycle: { _tag: 'Live' },
    canGoBack: false,
    canGoForward: false,
    viewport: { width: 1280, height: 800 },
    hidden: false,
    agent: null,
    executionHost: { kind: 'local' },
    createdAt: 't',
    updatedAt: 't',
  };
  const page = Object.assign(new EventEmitter(), { url: () => 'https://example.com/' }, options.page ?? {});
  const consoleEntries: BrowserAutomationConsoleEntry[] = [];
  const networkEntries: BrowserAutomationNetworkEntry[] = [];
  const tab = Object.assign(
    { tabId: 'tab-1', page, control: new SessionControl(null), viewerSet: new Set(), consoleEntries, networkEntries },
    options.tab ?? {},
  ) as unknown as ServerTab;
  const viewers = new Map([['tab-1', options.viewers ?? 0]]);
  const sessions = new AgentSessions({
    tabs: async () => [{ snapshot, viewers: viewers.get('tab-1')! }],
    claim: async (_tabId, claim) => claimForAgent(tab, claim),
    protect: async () => () => undefined,
    closeTab: async () => undefined,
    atTabLimit: async () => false,
  });
  const browser = new AgentBrowser({
    host: {
      listTabs: async () => [snapshot],
      viewerCounts: async () => viewers,
      openTab: async () => snapshot,
      closeTab: async () => undefined,
      withLiveTab: async (_tabId, work) => work(tab),
      adjust: async () => undefined,
      observeTabEvents: () => () => undefined,
    },
    sessions,
    policy: async () =>
      buildNavigationPolicyInput({
        env: {},
        trustedOrigins: [],
        dashboardPort: 3010,
        dashboardApiPort: 3011,
        traefikDomain: 'overdeck.localhost',
        cliproxyPort: 8317,
        keyProxyPort: 12436,
        privateNetwork: 'loopback',
      }),
    publishReveal: () => undefined,
    agentProfile: async () => 'agents',
  });
  const rt: ObserveRuntime = {
    browser,
    sessions,
    overdeckHome: () => options.overdeckHome ?? '/nonexistent-overdeck-home',
    now: () => OBSERVE_NOW,
  };
  return { rt, browser, sessions, tab, page, viewers, consoleEntries, networkEntries };
}
