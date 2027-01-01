import { describe, expect, it } from 'vitest';

import type { BrowserAutomationConsoleEntry, BrowserAutomationNetworkEntry, BrowserTabSnapshot } from '@overdeck/contracts';

import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';
import { AgentBrowser } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { readConsole, readNetwork } from '../agent-logs.js';
import { AgentSessions } from '../agent-sessions.js';
import type { ServerTab } from '../host-types.js';
import { buildNavigationPolicyInput } from '../navigation-policy.js';
import { SessionControl } from '../session-control.js';
import { claimForAgent } from '../tab-control.js';

// PAN-6043 WI-3: browser_console and browser_network read the tab's diagnostic buffers on the observe lane.

const agentA: BrowserCaller = {
  kind: 'agent',
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  label: 'PAN-1 · work',
  scopes: [{ kind: 'issue', issueId: 'PAN-1' }],
  projectKey: 'overdeck',
  uploadRoots: [],
};

const iso = (second: number) => new Date(Date.UTC(2026, 11, 6, 0, 0, second)).toISOString();

function harness(options: { profileId?: string; viewers?: number } = {}) {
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
    createdAt: 't',
    updatedAt: 't',
  };
  const consoleEntries: BrowserAutomationConsoleEntry[] = [];
  const networkEntries: BrowserAutomationNetworkEntry[] = [];
  const tab = {
    tabId: 'tab-1',
    page: { url: () => 'https://example.com/' },
    control: new SessionControl(null),
    viewerSet: new Set(),
    consoleEntries,
    networkEntries,
  } as unknown as ServerTab;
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
  return { rt: { browser, now: () => Date.UTC(2026, 11, 6, 1) }, tab, sessions, consoleEntries, networkEntries };
}

const network = (second: number, url: string, failed: boolean, resourceType = 'fetch'): BrowserAutomationNetworkEntry => ({
  url,
  method: 'GET',
  status: failed ? null : 200,
  failed,
  timestamp: iso(second),
  resourceType,
});

describe('readConsole', () => {
  it('answers the newest matching entries of one level with total, truncated and untrusted', async () => {
    const h = harness();
    const levels = ['log', 'warning', 'error'];
    for (let i = 0; i < 300; i++) h.consoleEntries.push({ level: levels[i % 3]!, text: `m${i}`, timestamp: iso(i) });
    const answer = await readConsole(h.rt, agentA, { level: ['error'], limit: 5 });
    expect(answer.entries.map((entry) => entry.text)).toEqual(['m287', 'm290', 'm293', 'm296', 'm299']);
    expect(answer.entries.every((entry) => entry.level === 'error')).toBe(true);
    expect(answer.total).toBe(100);
    expect(answer.truncated).toBe(true);
    expect(answer.untrusted).toBe(true);
    expect(answer.now).toBe(new Date(Date.UTC(2026, 11, 6, 1)).toISOString());
  });

  it('keeps 50 by default, filters by since and accepts one level as a string', async () => {
    const h = harness();
    for (let i = 0; i < 60; i++) h.consoleEntries.push({ level: 'log', text: `m${i}`, timestamp: iso(i) });
    const all = await readConsole(h.rt, agentA, {});
    expect(all.entries).toHaveLength(50);
    expect(all.entries[0]!.text).toBe('m10');
    const since = await readConsole(h.rt, agentA, { since: iso(57), level: 'log' });
    expect(since).toMatchObject({ total: 2, truncated: false });
    expect(since.entries.map((entry) => entry.text)).toEqual(['m58', 'm59']);
  });

  it('runs while a person controls the tab without claiming it', async () => {
    const h = harness({ viewers: 1 });
    await h.tab.control.take('viewer-1');
    h.consoleEntries.push({ level: 'error', text: 'boom', timestamp: iso(1) });
    await expect(readConsole(h.rt, agentA, {})).resolves.toMatchObject({ total: 1 });
    expect(h.tab.control.agentId).toBeNull();
    expect(h.sessions.holds(agentA, 'tab-1')).toBe(false);
  });

  it('works on a watched tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    h.consoleEntries.push({ level: 'log', text: 'hi', timestamp: iso(1) });
    await expect(readConsole(h.rt, agentA, {})).resolves.toMatchObject({ total: 1 });
  });
});

describe('readNetwork', () => {
  it('filters by since, failedOnly and urlIncludes together', async () => {
    const h = harness();
    h.networkEntries.push(
      network(1, 'https://x.test/api/old', true),
      network(5, 'https://x.test/api/ok', false),
      network(6, 'https://x.test/page', true),
      network(7, 'https://x.test/api/new', true),
    );
    const answer = await readNetwork(h.rt, agentA, { since: iso(2), failedOnly: true, urlIncludes: 'api' });
    expect(answer.entries.map((entry) => entry.url)).toEqual(['https://x.test/api/new']);
    expect(answer).toMatchObject({ total: 1, truncated: false, untrusted: true });
  });

  it('filters by resource type without regard to case', async () => {
    const h = harness();
    h.networkEntries.push(network(1, 'https://x.test/', false, 'document'), network(2, 'https://x.test/a', false, 'xhr'));
    const answer = await readNetwork(h.rt, agentA, { resourceType: 'XHR' });
    expect(answer.entries.map((entry) => entry.url)).toEqual(['https://x.test/a']);
  });
});

it('leaves the requests to a vendor whose write access has one owner out of the log of an agent (PAN-8213)', async () => {
  const odb = setupOverdeckTestDb();
  try {
    ownVendorForTest();
    const h = harness();
    h.networkEntries.push(network(1, 'https://x.test/a', false), network(2, 'https://github.com/acme?token=1', false), network(3, 'wss://alive.github.com/', false));
    expect(await readNetwork(h.rt, agentA, {})).toMatchObject({ total: 1, entries: [{ url: 'https://x.test/a' }] });
    expect((await readNetwork(h.rt, { kind: 'operator', label: 'Operator' }, { tabId: 'tab-1' })).total).toBe(3);
  } finally {
    teardownOverdeckTestDb(odb);
  }
});
