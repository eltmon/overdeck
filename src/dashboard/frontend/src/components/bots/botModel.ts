/**
 * PAN-6218 WI-3: the Bots page's pure model. From the account, the Anywhere status, Public MCP
 * and the relay it derives the machine facts, and from those each row's cost line and Connect
 * action and the page's status line. It also holds the access levels the in-row approval offers
 * and the `/bots?connect=<platform>` link parser. No React here: the page, the flow store and the
 * tests all read the same functions.
 */
import type { AccountView } from '../Settings/anywhere/accountApi';
import type { AnywhereStatus, McpRelayStatus, PublicMcpStatus } from '../Settings/anywhere/anywhereApi';
import type { BotScope } from '../Settings/anywhere/botsApi';
import { BOT_PLATFORMS, isBotPlatform, type BotPlatform } from '../Settings/anywhere/botSnippets';

/** D-3: how a row connects. */
export type BotRowKind = 'shell' | 'hosted' | 'api';

export const BOT_ROW_KIND: Record<BotPlatform, BotRowKind> = {
  hermes: 'shell',
  openclaw: 'shell',
  'grok-build': 'shell',
  'grok-bot': 'hosted',
  'xai-api': 'api',
  chatgpt: 'hosted',
  claude: 'hosted',
  'other-mcp': 'hosted',
};

export const BOT_ROW_TEXT: Record<BotPlatform, string> = {
  hermes: 'Has a shell, so it sets itself up from one prompt. Nothing on this machine turns on.',
  openclaw: 'Has a shell, like Hermes. One prompt, and nothing on this machine turns on.',
  'grok-build': "xAI's coding CLI. It has a shell, so it sets itself up from one prompt.",
  'grok-bot': "Runs in xAI's cloud, so it reaches this machine over a public address.",
  'xai-api': 'Your own script calls the xAI API, which reaches this machine over a public address.',
  chatgpt: "Runs in OpenAI's cloud, so it reaches this machine over a public address.",
  claude: "Runs in Anthropic's cloud. It needs this machine's overdeck.ai address.",
  'other-mcp': 'Any app that asks for an MCP server address. Connections no other row matches are listed here too.',
};

export type RelayAddon = 'yes' | 'no' | 'unknown';

export interface MachineFacts {
  signedIn: boolean;
  /** The viewer is a root session that may sign this machine in. */
  canSignIn: boolean;
  /** `AccountView.manageUrl`; "See the add-on" goes to its `#plans` (D-6). */
  manageUrl: string | null;
  relayAddon: RelayAddon;
  publicMcp: PublicMcpStatus | null;
  relay: McpRelayStatus | null;
  /** PAN-6240: the saved shared-address switch (mcp.public.relay.shared). */
  shared: boolean;
}

/** D-5: the relay add-on from the Anywhere status, or from a refused relay turn-on in this tab. */
export function machineFacts(input: {
  account: AccountView | null | undefined;
  status: AnywhereStatus | null | undefined;
  publicMcp: PublicMcpStatus | null | undefined;
  relay: McpRelayStatus | null | undefined;
  addonRefused: boolean;
}): MachineFacts {
  const { account, status } = input;
  let relayAddon: RelayAddon = 'unknown';
  if (status?.relay) relayAddon = 'yes';
  else if (input.addonRefused) relayAddon = 'no';
  else if (status?.directory?.state === 'online' && status.relay === null) relayAddon = 'no';
  return {
    signedIn: account?.signedIn ?? false,
    canSignIn: account?.canSignIn ?? false,
    manageUrl: account?.manageUrl ?? null,
    relayAddon,
    publicMcp: input.publicMcp ?? null,
    relay: input.relay ?? null,
    shared: input.relay?.shared ?? false,
  };
}

export interface PublicAddress {
  url: string;
  host: string;
  via: 'relay' | 'funnel';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The URL a hosted bot pastes: the relay URL while the relay is online, else the Tailscale Funnel
 * URL while Public MCP is on and that URL is known, else null. Claude takes only the relay URL.
 */
export function publicAddress(facts: MachineFacts, platform?: BotPlatform): PublicAddress | null {
  const { relay, publicMcp } = facts;
  if (relay?.state === 'online' && relay.url) {
    return { url: relay.url, host: relay.hostname ?? hostOf(relay.url), via: 'relay' };
  }
  if (platform === 'claude') return null;
  if (publicMcp?.enabled && publicMcp.mcpUrl) {
    return { url: publicMcp.mcpUrl, host: hostOf(publicMcp.mcpUrl), via: 'funnel' };
  }
  return null;
}

function platformLabel(platform: BotPlatform): string {
  return BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? platform;
}

/** The name the row's text uses for the app; Other MCP app is "your app". */
export function appName(platform: BotPlatform): string {
  return platform === 'other-mcp' ? 'your app' : platformLabel(platform);
}

const NEEDS_SIGN_IN = 'Needs an overdeck.ai sign-in first';

/** The gate a hosted or api row hits before it can connect, or null when it can. */
function addressGate(platform: BotPlatform, facts: MachineFacts): 'sign-in' | 'get-address' | null {
  if (publicAddress(facts, platform)) return null;
  if (!facts.signedIn) return 'sign-in';
  if (facts.relayAddon === 'no') return 'get-address';
  return null;
}

/** FR-2: the row's cost line for the current machine facts. */
export function costLine(platform: BotPlatform, facts: MachineFacts): string {
  const kind = BOT_ROW_KIND[platform];
  if (kind === 'shell') {
    if (!facts.signedIn) return NEEDS_SIGN_IN;
    return `1 click here · 1 paste in ${platformLabel(platform)} · 1 sign-in on overdeck.ai · 1 approval`;
  }
  const hasAddress = publicAddress(facts, platform) !== null;
  const gate = addressGate(platform, facts);
  if (gate === 'sign-in') return NEEDS_SIGN_IN;
  if (gate === 'get-address') {
    return platform === 'claude' ? 'Needs the overdeck.ai relay add-on' : 'Needs a public address for this machine';
  }
  if (kind === 'api') {
    return `${hasAddress ? '1 click' : '2 clicks'} here · 1 command on this machine · paste into your script`;
  }
  return `${hasAddress ? '1 click' : '2 clicks'} here · 1 paste in ${appName(platform)} · 1 approval`;
}

export type ConnectAction = 'connect' | 'sign-in' | 'get-address';

const CONNECT_ACTION_LABELS: Record<ConnectAction, string> = {
  connect: 'Connect',
  'sign-in': 'Sign in to connect',
  'get-address': 'Get an address',
};

/** What the row's button does, behind the same gates as {@link costLine}. */
export function connectAction(platform: BotPlatform, facts: MachineFacts): { action: ConnectAction; label: string } {
  let action: ConnectAction;
  if (BOT_ROW_KIND[platform] === 'shell') action = facts.signedIn ? 'connect' : 'sign-in';
  else action = addressGate(platform, facts) ?? 'connect';
  return { action, label: CONNECT_ACTION_LABELS[action] };
}

export type StatusTone = 'neutral' | 'need' | 'ok';

export interface StatusItem {
  id: 'signin' | 'addon' | 'address' | 'shared';
  tone: StatusTone;
  text: string;
  /** Only on "Public address on". */
  host?: string;
  url?: string;
}

/**
 * FR-3: the machine status line, in order. At most one item is not neutral: the first `need`
 * stays; when any `need` exists, an `ok` item turns neutral (amber wins over emerald).
 */
export function statusItems(facts: MachineFacts): StatusItem[] {
  const items: StatusItem[] = [
    facts.signedIn
      ? { id: 'signin', tone: 'neutral', text: 'Signed in to overdeck.ai' }
      : { id: 'signin', tone: 'need', text: 'Not signed in to overdeck.ai' },
  ];
  if (facts.signedIn && facts.relayAddon !== 'unknown') {
    items.push(
      facts.relayAddon === 'yes'
        ? { id: 'addon', tone: 'neutral', text: 'Relay add-on' }
        : { id: 'addon', tone: 'need', text: 'No relay add-on' },
    );
  }
  const address = publicAddress(facts);
  const relay = facts.relay;
  if (address) items.push({ id: 'address', tone: 'ok', text: 'Public address on', host: address.host, url: address.url });
  else if (relay?.enabled && (relay.state === 'connecting' || relay.state === 'certificate')) {
    items.push({ id: 'address', tone: 'neutral', text: 'Public address turning on' });
  } else if (relay?.state === 'error') items.push({ id: 'address', tone: 'need', text: 'Public address failed' });
  else items.push({ id: 'address', tone: 'neutral', text: 'Public address off' });
  // PAN-6240 D-23: the shared address only while the relay is on and offers it (or it is saved on).
  if (relay?.enabled && (relay.sharedAvailable || relay.shared)) {
    items.push({ id: 'shared', tone: 'neutral', text: facts.shared ? 'Shared address on' : 'Shared address off' });
  }

  let needSeen = false;
  const anyNeed = items.some((item) => item.tone === 'need');
  return items.map((item) => {
    if (item.tone === 'need') {
      if (needSeen) return { ...item, tone: 'neutral' };
      needSeen = true;
      return item;
    }
    if (item.tone === 'ok' && anyNeed) return { ...item, tone: 'neutral' };
    return item;
  });
}

/** The levels a row's approval offers (D-14); `approve` is shown only for a connection that has it. */
export type OfferedAccessLevel = 'read' | 'message' | 'operate';
export type AccessLevel = OfferedAccessLevel | 'approve';

export const ACCESS_LEVELS: ReadonlyArray<{ level: OfferedAccessLevel; title: string; consequence: string }> = [
  { level: 'read', title: 'Read conversations', consequence: 'See your conversations and their messages. Change nothing.' },
  { level: 'message', title: 'Read and send messages', consequence: 'Also send messages into your conversations, as you would.' },
  { level: 'operate', title: 'Read, message and start work', consequence: 'Also start agents on issues. This uses your plan and can change code.' },
];

export const ACCESS_LEVEL_TEXT: Record<AccessLevel, string> = {
  read: 'Read conversations',
  message: 'Read and send messages',
  operate: 'Read, message and start work',
  approve: 'Read, message, start work and approve',
};

/** Mirrors LEVEL_SCOPES in src/lib/mcp/oauth-flow.ts. */
const LEVEL_SCOPES: Record<AccessLevel, readonly BotScope[]> = {
  read: ['read:state', 'read:conversations'],
  message: ['read:state', 'read:conversations', 'tell'],
  operate: ['read:state', 'read:conversations', 'tell', 'operate'],
  approve: ['read:state', 'read:conversations', 'tell', 'operate', 'approve'],
};

export function scopesForLevel(level: AccessLevel): BotScope[] {
  return [...LEVEL_SCOPES[level]];
}

/** The highest level the scopes grant: approve > operate > tell (message) > read. */
export function levelOfScopes(scopes: readonly string[]): AccessLevel {
  if (scopes.includes('approve')) return 'approve';
  if (scopes.includes('operate')) return 'operate';
  if (scopes.includes('tell')) return 'message';
  return 'read';
}

export type BotsLink = { kind: 'none' } | { kind: 'known'; platform: BotPlatform } | { kind: 'unknown'; requested: string };

/** FR-10, D-12: the `connect` parameter of a `/bots` link. */
export function parseBotsLink(search: string): BotsLink {
  const requested = new URLSearchParams(search).get('connect');
  if (requested === null || requested === '') return { kind: 'none' };
  return isBotPlatform(requested) ? { kind: 'known', platform: requested } : { kind: 'unknown', requested };
}
