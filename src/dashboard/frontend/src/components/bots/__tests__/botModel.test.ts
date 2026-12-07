import { describe, expect, it } from 'vitest';

import type { AccountView } from '../../Settings/anywhere/accountApi';
import type { AnywhereStatus, McpRelayStatus, PublicMcpStatus } from '../../Settings/anywhere/anywhereApi';
import { BOT_PLATFORMS } from '../../Settings/anywhere/botSnippets';
import {
  ACCESS_LEVELS,
  BOT_ROW_KIND,
  BOT_ROW_TEXT,
  appName,
  connectAction,
  costLine,
  levelOfScopes,
  machineFacts,
  parseBotsLink,
  publicAddress,
  scopesForLevel,
  statusItems,
  type MachineFacts,
} from '../botModel';

const RELAY_URL = 'https://desk-1a2b.mcp.overdeck.ai/mcp';
const FUNNEL_URL = 'https://desk.tail1234.ts.net:8443/mcp';

const RELAY_OFF: McpRelayStatus = {
  enabled: false,
  hostname: null,
  url: null,
  state: 'off',
  error: null,
  certificateExpiresAt: null,
  certificateRetryAt: null,
  ctAlert: null,
  shared: false,
  sharedAvailable: false,
  sharedUrl: 'https://mcp.overdeck.ai/mcp',
  sharedAutoApprove: null,
};
const RELAY_ONLINE: McpRelayStatus = { ...RELAY_OFF, enabled: true, hostname: 'desk-1a2b.mcp.overdeck.ai', url: RELAY_URL, state: 'online' };
const PUBLIC_OFF: PublicMcpStatus = { enabled: false, funnelCommands: [], funnelOffCommands: [], mcpUrl: null };
const FUNNEL_ON: PublicMcpStatus = { ...PUBLIC_OFF, enabled: true, mcpUrl: FUNNEL_URL };

function facts(overrides: Partial<MachineFacts> = {}): MachineFacts {
  return { signedIn: true, canSignIn: true, manageUrl: 'https://overdeck.ai/account', relayAddon: 'yes', publicMcp: PUBLIC_OFF, relay: RELAY_OFF, shared: false, ...overrides };
}

const SIGNED_OUT = facts({ signedIn: false, relayAddon: 'unknown' });
const NO_ADDON = facts({ relayAddon: 'no' });
const READY = facts();
const RELAY_ADDRESS = facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: RELAY_ONLINE });

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    signedIn: true,
    githubLogin: 'someone',
    manageUrl: 'https://overdeck.ai/account',
    plan: null,
    tokenRejected: false,
    relay: null,
    canSignIn: true,
    accountError: null,
    signIn: { state: 'idle', authorizeUrl: null, message: null },
    ...overrides,
  };
}

function status(overrides: Partial<AnywhereStatus> = {}): AnywhereStatus {
  return {
    machine: null,
    addresses: [],
    devices: { active: 0 },
    vault: { state: 'ready', backend: null },
    problems: [],
    tailscale: { nextStep: 'serve', serveUrl: null, magicDnsName: null },
    viewer: { kind: 'root-session' },
    ...overrides,
  };
}

describe('rows', () => {
  it('has a kind and a one-line description for every platform, per D-3', () => {
    for (const { id } of BOT_PLATFORMS) {
      expect(BOT_ROW_TEXT[id]).toMatch(/\.$/);
      expect(BOT_ROW_KIND[id]).toBeDefined();
    }
    expect(['hermes', 'openclaw', 'grok-build'].map((id) => BOT_ROW_KIND[id as 'hermes'])).toEqual(['shell', 'shell', 'shell']);
    expect(['grok-bot', 'chatgpt', 'claude', 'other-mcp'].map((id) => BOT_ROW_KIND[id as 'claude'])).toEqual(['hosted', 'hosted', 'hosted', 'hosted']);
    expect(BOT_ROW_KIND['xai-api']).toBe('api');
  });

  it('names Other MCP app "your app" and every other platform by its label', () => {
    expect(appName('other-mcp')).toBe('your app');
    expect(appName('chatgpt')).toBe('ChatGPT');
    expect(appName('grok-bot')).toBe('Grok Bot');
  });
});

describe('machineFacts relay add-on (D-5)', () => {
  const base = { account: account(), publicMcp: PUBLIC_OFF, relay: RELAY_OFF, addonRefused: false };

  it("is 'yes' when the status carries a relay", () => {
    const relay = { using: false, bytesUsed: 0, capBytes: 1, stopped: false };
    expect(machineFacts({ ...base, status: status({ relay }) }).relayAddon).toBe('yes');
    expect(machineFacts({ ...base, status: status({ relay }), addonRefused: true }).relayAddon).toBe('yes');
  });

  it("is 'no' when the directory is online and relay is null, or a relay turn-on was refused", () => {
    const online = { state: 'online' as const, plan: 'free' as const, url: null, refusal: null };
    expect(machineFacts({ ...base, status: status({ directory: online, relay: null }) }).relayAddon).toBe('no');
    expect(machineFacts({ ...base, status: status(), addonRefused: true }).relayAddon).toBe('no');
  });

  it("is 'unknown' otherwise", () => {
    expect(machineFacts({ ...base, status: status() }).relayAddon).toBe('unknown');
    const connecting = { state: 'connecting' as const, plan: null, url: null, refusal: null };
    expect(machineFacts({ ...base, status: status({ directory: connecting, relay: null }) }).relayAddon).toBe('unknown');
    // An older server sends no relay key at all.
    expect(machineFacts({ ...base, status: status({ directory: { state: 'online', plan: 'free', url: null, refusal: null } }) }).relayAddon).toBe('unknown');
    expect(machineFacts({ ...base, status: null }).relayAddon).toBe('unknown');
  });

  it('reads the sign-in facts from the account and defaults them when it is not loaded', () => {
    expect(machineFacts({ ...base, status: null })).toMatchObject({ signedIn: true, canSignIn: true, manageUrl: 'https://overdeck.ai/account' });
    expect(machineFacts({ ...base, account: undefined, status: null, publicMcp: undefined, relay: undefined })).toEqual({
      signedIn: false,
      canSignIn: false,
      manageUrl: null,
      relayAddon: 'unknown',
      publicMcp: null,
      relay: null,
      shared: false,
    });
  });

  it('reads shared from the relay status (PAN-6240)', () => {
    expect(machineFacts({ ...base, status: null, relay: { ...RELAY_ONLINE, shared: true } }).shared).toBe(true);
    expect(machineFacts({ ...base, status: null }).shared).toBe(false);
  });
});

describe('publicAddress', () => {
  it('is the relay URL while the relay is online', () => {
    expect(publicAddress(RELAY_ADDRESS)).toEqual({ url: RELAY_URL, host: 'desk-1a2b.mcp.overdeck.ai', via: 'relay' });
    expect(publicAddress(RELAY_ADDRESS, 'claude')).toEqual({ url: RELAY_URL, host: 'desk-1a2b.mcp.overdeck.ai', via: 'relay' });
  });

  it('is the Funnel URL while Public MCP is on, except for claude', () => {
    const funnel = facts({ publicMcp: FUNNEL_ON });
    expect(publicAddress(funnel)).toEqual({ url: FUNNEL_URL, host: 'desk.tail1234.ts.net:8443', via: 'funnel' });
    expect(publicAddress(funnel, 'chatgpt')?.via).toBe('funnel');
    expect(publicAddress(funnel, 'claude')).toBeNull();
  });

  it('is null while the relay is not online and Funnel has no URL', () => {
    expect(publicAddress(READY)).toBeNull();
    expect(publicAddress(facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: { ...RELAY_ONLINE, state: 'certificate' } }))).toBeNull();
  });
});

describe('costLine', () => {
  it('shell rows', () => {
    expect(costLine('hermes', SIGNED_OUT)).toBe('Needs an overdeck.ai sign-in first');
    expect(costLine('hermes', READY)).toBe('1 click here · 1 paste in Hermes · 1 sign-in on overdeck.ai · 1 approval');
    expect(costLine('openclaw', NO_ADDON)).toBe('1 click here · 1 paste in OpenClaw · 1 sign-in on overdeck.ai · 1 approval');
    expect(costLine('grok-build', RELAY_ADDRESS)).toBe('1 click here · 1 paste in Grok Build · 1 sign-in on overdeck.ai · 1 approval');
  });

  it('hosted rows', () => {
    expect(costLine('grok-bot', RELAY_ADDRESS)).toBe('1 click here · 1 paste in Grok Bot · 1 approval');
    expect(costLine('other-mcp', RELAY_ADDRESS)).toBe('1 click here · 1 paste in your app · 1 approval');
    expect(costLine('chatgpt', SIGNED_OUT)).toBe('Needs an overdeck.ai sign-in first');
    expect(costLine('claude', NO_ADDON)).toBe('Needs the overdeck.ai relay add-on');
    expect(costLine('chatgpt', NO_ADDON)).toBe('Needs a public address for this machine');
    expect(costLine('chatgpt', READY)).toBe('2 clicks here · 1 paste in ChatGPT · 1 approval');
    expect(costLine('claude', facts({ relayAddon: 'unknown' }))).toBe('2 clicks here · 1 paste in Claude · 1 approval');
  });

  it('hosted rows with an address skip the gates, and a Funnel-only address still gates claude', () => {
    const signedOutFunnel = facts({ signedIn: false, relayAddon: 'unknown', publicMcp: FUNNEL_ON });
    expect(costLine('chatgpt', signedOutFunnel)).toBe('1 click here · 1 paste in ChatGPT · 1 approval');
    expect(costLine('claude', signedOutFunnel)).toBe('Needs an overdeck.ai sign-in first');

    const funnelNoAddon = facts({ relayAddon: 'no', publicMcp: FUNNEL_ON });
    expect(publicAddress(funnelNoAddon, 'claude')).toBeNull();
    expect(costLine('claude', funnelNoAddon)).toBe('Needs the overdeck.ai relay add-on');
    expect(costLine('grok-bot', funnelNoAddon)).toBe('1 click here · 1 paste in Grok Bot · 1 approval');
  });

  it('the api row', () => {
    expect(costLine('xai-api', RELAY_ADDRESS)).toBe('1 click here · 1 command on this machine · paste into your script');
    expect(costLine('xai-api', SIGNED_OUT)).toBe('Needs an overdeck.ai sign-in first');
    expect(costLine('xai-api', NO_ADDON)).toBe('Needs a public address for this machine');
    expect(costLine('xai-api', READY)).toBe('2 clicks here · 1 command on this machine · paste into your script');
  });
});

describe('connectAction', () => {
  it('follows the cost line gates', () => {
    expect(connectAction('hermes', SIGNED_OUT)).toEqual({ action: 'sign-in', label: 'Sign in to connect' });
    expect(connectAction('hermes', NO_ADDON)).toEqual({ action: 'connect', label: 'Connect' });
    expect(connectAction('chatgpt', SIGNED_OUT)).toEqual({ action: 'sign-in', label: 'Sign in to connect' });
    expect(connectAction('claude', NO_ADDON)).toEqual({ action: 'get-address', label: 'Get an address' });
    expect(connectAction('xai-api', NO_ADDON)).toEqual({ action: 'get-address', label: 'Get an address' });
    expect(connectAction('chatgpt', READY)).toEqual({ action: 'connect', label: 'Connect' });
    expect(connectAction('claude', RELAY_ADDRESS)).toEqual({ action: 'connect', label: 'Connect' });
    expect(connectAction('grok-bot', facts({ signedIn: false, publicMcp: FUNNEL_ON })).action).toBe('connect');
  });
});

describe('statusItems', () => {
  function nonNeutral(items: ReturnType<typeof statusItems>) {
    return items.filter((item) => item.tone !== 'neutral');
  }

  it('signed in with the add-on and the address on: one ok item carrying the host and URL', () => {
    const items = statusItems(RELAY_ADDRESS);
    expect(items.map((item) => [item.id, item.tone, item.text])).toEqual([
      ['signin', 'neutral', 'Signed in to overdeck.ai'],
      ['addon', 'neutral', 'Relay add-on'],
      ['address', 'ok', 'Public address on'],
    ]);
    expect(items[2]).toMatchObject({ host: 'desk-1a2b.mcp.overdeck.ai', url: RELAY_URL });
  });

  it('signed out with the address on: only the sign-in need is not neutral', () => {
    const items = statusItems(facts({ signedIn: false, relayAddon: 'unknown', publicMcp: FUNNEL_ON }));
    expect(items.map((item) => item.id)).toEqual(['signin', 'address']);
    expect(nonNeutral(items)).toEqual([{ id: 'signin', tone: 'need', text: 'Not signed in to overdeck.ai' }]);
    expect(items[1]).toMatchObject({ tone: 'neutral', text: 'Public address on', host: 'desk.tail1234.ts.net:8443' });
  });

  it('keeps only the first need', () => {
    const items = statusItems(facts({ relayAddon: 'no', relay: { ...RELAY_OFF, enabled: true, state: 'error', error: 'boom' } }));
    expect(items.map((item) => [item.id, item.tone, item.text])).toEqual([
      ['signin', 'neutral', 'Signed in to overdeck.ai'],
      ['addon', 'need', 'No relay add-on'],
      ['address', 'neutral', 'Public address failed'],
    ]);
  });

  it('shows the relay failure as the need when nothing else needs doing', () => {
    expect(nonNeutral(statusItems(facts({ relay: { ...RELAY_OFF, enabled: true, state: 'error', error: 'boom' } })))).toEqual([
      { id: 'address', tone: 'need', text: 'Public address failed' },
    ]);
  });

  it('says the address is turning on while the relay connects or gets a certificate', () => {
    for (const state of ['connecting', 'certificate'] as const) {
      const items = statusItems(facts({ relay: { ...RELAY_OFF, enabled: true, state } }));
      expect(items[items.length - 1]).toEqual({ id: 'address', tone: 'neutral', text: 'Public address turning on' });
    }
  });

  it('omits the add-on item while signed out or unknown, and says the address is off', () => {
    expect(statusItems(facts({ relayAddon: 'unknown' })).map((item) => item.text)).toEqual(['Signed in to overdeck.ai', 'Public address off']);
    expect(statusItems(facts({ signedIn: false, relayAddon: 'no' })).map((item) => item.id)).toEqual(['signin', 'address']);
  });

  it('never returns two non-neutral items', () => {
    const variants: MachineFacts[] = [];
    for (const signedIn of [true, false]) {
      for (const relayAddon of ['yes', 'no', 'unknown'] as const) {
        for (const relay of [RELAY_OFF, RELAY_ONLINE, { ...RELAY_OFF, enabled: true, state: 'error' as const }]) {
          for (const publicMcp of [PUBLIC_OFF, FUNNEL_ON]) variants.push(facts({ signedIn, relayAddon, relay, publicMcp }));
        }
      }
    }
    for (const variant of variants) expect(nonNeutral(statusItems(variant)).length).toBeLessThanOrEqual(1);
  });
});

describe('access levels (D-14)', () => {
  it('offers read, message and operate in that order', () => {
    expect(ACCESS_LEVELS.map((entry) => entry.level)).toEqual(['read', 'message', 'operate']);
    expect(ACCESS_LEVELS[0]).toEqual({ level: 'read', title: 'Read conversations', consequence: 'See your conversations and their messages. Change nothing.' });
  });

  it('round-trips every level through its scopes', () => {
    for (const level of ['read', 'message', 'operate', 'approve'] as const) {
      expect(levelOfScopes(scopesForLevel(level))).toBe(level);
    }
    expect(scopesForLevel('operate')).toEqual(['read:state', 'read:conversations', 'tell', 'operate']);
    expect(levelOfScopes(['read:state'])).toBe('read');
    expect(levelOfScopes(['read:state', 'tell'])).toBe('message');
  });
});

describe('parseBotsLink', () => {
  it('reads the connect parameter', () => {
    expect(parseBotsLink('')).toEqual({ kind: 'none' });
    expect(parseBotsLink('?other=1')).toEqual({ kind: 'none' });
    expect(parseBotsLink('?connect=hermes')).toEqual({ kind: 'known', platform: 'hermes' });
    expect(parseBotsLink('?connect=nope')).toEqual({ kind: 'unknown', requested: 'nope' });
  });
});

describe('statusItems shared address (PAN-6240)', () => {
  const ids = (f: MachineFacts) => statusItems(f).map((item) => [item.id, item.tone, item.text]);

  it('adds "Shared address off" while the relay is on and offers the shared address', () => {
    expect(ids(facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: { ...RELAY_ONLINE, sharedAvailable: true } })).at(-1)).toEqual([
      'shared', 'neutral', 'Shared address off',
    ]);
  });

  it('adds "Shared address on" while the shared switch is on', () => {
    const relay = { ...RELAY_ONLINE, shared: true };
    expect(ids(facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay, shared: true })).at(-1)).toEqual([
      'shared', 'neutral', 'Shared address on',
    ]);
  });

  it('has no shared item while the relay is off, or on without the shared address offered or saved', () => {
    expect(statusItems(facts({ relay: { ...RELAY_OFF, sharedAvailable: true, shared: true }, shared: true })).map((i) => i.id)).not.toContain('shared');
    expect(statusItems(RELAY_ADDRESS).map((i) => i.id)).not.toContain('shared');
  });
});
