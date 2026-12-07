import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiResult, McpRelayStatus, McpSignIn, PublicMcpStatus } from '../../Settings/anywhere/anywhereApi';
import type { ConnectorRow } from '../../Settings/anywhere/botsApi';
import { connectMessageFor } from '../../Settings/anywhere/connectMessage';
import type { BotConnection } from '../botAttribution';
import type { MachineFacts } from '../botModel';
import {
  _resetBotsFlowStoreForTests,
  COPY_FAILED,
  connectedText,
  DENIED_ANNOUNCEMENT,
  MACHINE_AFTER,
  RELAY_ONLINE_LIMIT_MS,
  otherRowActive,
  useBotsFlowStore,
  type BotsFlowDeps,
} from '../botsFlowStore';

const RELAY_URL = 'https://desk-1a2b.mcp.overdeck.ai/mcp';
const PUBLIC_OFF: PublicMcpStatus = { enabled: false, funnelCommands: [], funnelOffCommands: [], mcpUrl: null };
const RELAY_OFF: McpRelayStatus = {
  enabled: false,
  hostname: null,
  url: null,
  state: 'off',
  error: null,
  certificateExpiresAt: null,
  certificateRetryAt: null,
  ctAlert: null,
};

function relay(state: McpRelayStatus['state'], error: string | null = null): McpRelayStatus {
  return { ...RELAY_OFF, enabled: true, hostname: 'desk-1a2b.mcp.overdeck.ai', url: RELAY_URL, state, error };
}

function facts(overrides: Partial<MachineFacts> = {}): MachineFacts {
  return { signedIn: true, canSignIn: true, manageUrl: null, relayAddon: 'yes', publicMcp: PUBLIC_OFF, relay: RELAY_OFF, ...overrides };
}

function ok<T>(body: T): ApiResult<T> {
  return { status: 200, body };
}

interface Fakes {
  deps: BotsFlowDeps;
  savePublicMcp: ReturnType<typeof vi.fn>;
  saveMcpRelay: ReturnType<typeof vi.fn>;
  loadMcpRelay: ReturnType<typeof vi.fn>;
  writeClipboard: ReturnType<typeof vi.fn>;
}

/** `relayStates` are answered in order by the polls; the last one repeats. */
function fakes(relayStates: McpRelayStatus[] = [relay('online')], opts: { relayPut?: ApiResult<unknown>; clipboard?: boolean } = {}): Fakes {
  const savePublicMcp = vi.fn(async (enabled: boolean) => ok({ ...PUBLIC_OFF, enabled }));
  const saveMcpRelay = vi.fn(async (enabled: boolean) => (enabled && opts.relayPut ? opts.relayPut : ok(enabled ? relay('connecting') : RELAY_OFF)));
  let poll = 0;
  const loadMcpRelay = vi.fn(async () => relayStates[Math.min(poll++, relayStates.length - 1)]);
  const writeClipboard = vi.fn(async () => opts.clipboard ?? true);
  const deps = {
    savePublicMcp,
    saveMcpRelay,
    loadMcpRelay,
    writeClipboard,
    now: () => Date.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } as unknown as BotsFlowDeps;
  return { deps, savePublicMcp, saveMcpRelay, loadMcpRelay, writeClipboard };
}

const store = () => useBotsFlowStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  _resetBotsFlowStoreForTests();
});

afterEach(() => {
  _resetBotsFlowStoreForTests();
  vi.useRealTimers();
});

describe('turnOnAndConnect (D-8, D-9)', () => {
  it('turns Public MCP and the relay on once each, polls until online, and ends in address with the relay URL', async () => {
    const fake = fakes([relay('connecting'), relay('certificate'), relay('online')]);
    useBotsFlowStore.setState({ dialog: { platform: 'chatgpt', kind: 'consent' } });

    const done = store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    expect(store().dialog).toBeNull();
    await vi.advanceTimersByTimeAsync(4_000);
    await done;

    expect(fake.savePublicMcp.mock.calls).toEqual([[true]]);
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true]]);
    expect(fake.loadMcpRelay).toHaveBeenCalledTimes(3);
    expect(store().flows.chatgpt).toMatchObject({ phase: 'address', value: RELAY_URL, copied: true, turnedOn: { publicMcp: true, relay: true } });
    expect(fake.writeClipboard).toHaveBeenCalledWith(RELAY_URL);
    expect(store().announcement).toBe('The address is on your clipboard. Waiting for ChatGPT to sign in.');
    expect(store().machineChanges).toBeGreaterThan(0);
  });

  it('moves to the certificate step while the relay gets its certificate', async () => {
    const fake = fakes([relay('connecting'), relay('certificate')]);
    void store().turnOnAndConnect('claude', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(store().flows.claude).toMatchObject({ phase: 'progress', step: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store().flows.claude).toMatchObject({ phase: 'progress', step: 2 });
    expect(store().announcement).toBe("Getting a certificate for this machine's address");
  });

  it('does not touch Public MCP when it was already on, even when a later step fails', async () => {
    const fake = fakes([relay('connecting'), relay('error', 'tunnel refused')]);
    const done = store().turnOnAndConnect('grok-bot', facts({ publicMcp: { ...PUBLIC_OFF, enabled: true } }), fake.deps);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(fake.savePublicMcp).not.toHaveBeenCalled();
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true], [false]]);
    expect(store().flows['grok-bot']).toMatchObject({ phase: 'failed', failedStep: 1, error: 'tunnel refused', machineAfter: MACHINE_AFTER.wasOn });
  });

  it('fails at step 1 on a relay_addon_required refusal, turns Public MCP off once, and marks the add-on refused', async () => {
    const relayPut = { status: 403, body: { error: 'relay_addon_required', message: 'This plan has no relay add-on.' } };
    const fake = fakes([relay('online')], { relayPut });
    await store().turnOnAndConnect('claude', facts({ relayAddon: 'unknown' }), fake.deps);

    expect(store().flows.claude).toMatchObject({
      phase: 'failed',
      failedStep: 1,
      error: 'This plan has no relay add-on.',
      machineAfter: MACHINE_AFTER.closed,
    });
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false]]);
    expect(fake.savePublicMcp.mock.calls.filter(([enabled]) => enabled === false)).toHaveLength(1);
    expect(fake.loadMcpRelay).not.toHaveBeenCalled();
    expect(store().addonRefused).toBe(true);
  });

  it('reads a 403 without a message as browser-only', async () => {
    const fake = fakes([relay('online')], { relayPut: { status: 403, body: { error: 'forbidden' } } });
    await store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    expect(store().flows.chatgpt?.error).toBe('Only a browser on this machine can turn this on.');
    expect(store().addonRefused).toBe(false);
  });

  it('fails at step 0 when Public MCP refuses, with nothing to roll back', async () => {
    const fake = fakes();
    fake.savePublicMcp.mockResolvedValueOnce({ status: 500, body: { error: 'disk full' } });
    await store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    expect(store().flows.chatgpt).toMatchObject({ phase: 'failed', failedStep: 0, error: 'disk full', machineAfter: MACHINE_AFTER.closed });
    expect(fake.savePublicMcp.mock.calls).toEqual([[true]]);
    expect(fake.saveMcpRelay).not.toHaveBeenCalled();
  });

  it('fails at the step it was in when the relay reports an error', async () => {
    const fake = fakes([relay('certificate'), relay('error', 'certificate refused')]);
    const done = store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(store().flows.chatgpt).toMatchObject({ phase: 'failed', failedStep: 2, error: 'certificate refused' });
  });

  it('fails with a rollback when the relay is not online after 180 s', async () => {
    const fake = fakes([relay('connecting')]);
    const done = store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(RELAY_ONLINE_LIMIT_MS - 2_000);
    expect(store().flows.chatgpt?.phase).toBe('progress');
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(store().flows.chatgpt).toMatchObject({ phase: 'failed', failedStep: 1, machineAfter: MACHINE_AFTER.closed, turnedOn: { publicMcp: false, relay: false } });
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true], [false]]);
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false]]);
  });

  it('says Public MCP is still on when turning it off again fails', async () => {
    const fake = fakes([relay('error', 'boom')]);
    fake.savePublicMcp.mockImplementation(async (enabled: boolean) => (enabled ? ok({ ...PUBLIC_OFF, enabled }) : { status: 500, body: { error: 'nope' } }));
    await store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    expect(store().flows.chatgpt).toMatchObject({ phase: 'failed', machineAfter: MACHINE_AFTER.stillOn, turnedOn: { publicMcp: true, relay: false } });
  });

  it('a retry after a failed rollback still owns the Public MCP it left on', async () => {
    const fake = fakes([relay('error', 'boom')]);
    fake.savePublicMcp.mockImplementation(async (enabled: boolean) => (enabled ? ok({ ...PUBLIC_OFF, enabled }) : { status: 500, body: { error: 'nope' } }));
    await store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    expect(store().flows.chatgpt?.machineAfter).toBe(MACHINE_AFTER.stillOn);

    // The page has refreshed: Public MCP now reads on. Turning it off works this time.
    fake.savePublicMcp.mockImplementation(async (enabled: boolean) => ok({ ...PUBLIC_OFF, enabled }));
    await store().retry('chatgpt', facts({ publicMcp: { ...PUBLIC_OFF, enabled: true } }), fake.deps);
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false], [false]]);
    expect(store().flows.chatgpt).toMatchObject({ phase: 'failed', machineAfter: MACHINE_AFTER.closed });
  });

  it('retry runs the turn-on again', async () => {
    const fake = fakes([relay('online')]);
    await store().retry('chatgpt', facts(), fake.deps);
    expect(store().flows.chatgpt?.phase).toBe('address');
  });
});

describe('cancel (D-10)', () => {
  it('during progress with a sign-in active, stops polling and turns nothing off', async () => {
    const fake = fakes([relay('connecting')]);
    void store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(store().flows.chatgpt?.turnedOn).toEqual({ publicMcp: true, relay: true });

    await store().cancel('chatgpt', { otherActive: false, signInsActive: true }, fake.deps);
    const polls = fake.loadMcpRelay.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(store().flows.chatgpt).toBeUndefined();
    expect(fake.loadMcpRelay).toHaveBeenCalledTimes(polls);
    expect(fake.savePublicMcp.mock.calls).toEqual([[true]]);
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true]]);
  });

  it('during progress with nothing else active, rolls back what the flow turned on', async () => {
    const fake = fakes([relay('connecting')]);
    void store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(0);
    await store().cancel('chatgpt', { otherActive: false, signInsActive: false }, fake.deps);
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true], [false]]);
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false]]);
  });

  it('undoes a turn-on that finishes after the cancel', async () => {
    const fake = fakes([relay('connecting')]);
    let finishRelayPut: (value: ApiResult<McpRelayStatus>) => void = () => {};
    fake.saveMcpRelay.mockImplementationOnce(() => new Promise((resolve) => (finishRelayPut = resolve)));
    void store().turnOnAndConnect('chatgpt', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(0);
    await store().cancel('chatgpt', { otherActive: false, signInsActive: false }, fake.deps);
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false]]);

    finishRelayPut(ok(relay('connecting')));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true], [false]]);
    expect(fake.loadMcpRelay).not.toHaveBeenCalled();
    expect(store().flows.chatgpt).toBeUndefined();
  });

  it('during address only resets the row', async () => {
    const fake = fakes();
    await store().startConnect('chatgpt', facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: relay('online') }), null, fake.deps);
    expect(store().flows.chatgpt?.phase).toBe('address');
    await store().cancel('chatgpt', { otherActive: false, signInsActive: false }, fake.deps);
    expect(store().flows.chatgpt).toBeUndefined();
    expect(fake.savePublicMcp).not.toHaveBeenCalled();
    expect(fake.saveMcpRelay).not.toHaveBeenCalled();
  });

  it('otherRowActive sees another row turning on or waiting with its address', () => {
    const base = { step: 0 as const, startedAt: 0, copied: true, turnedOn: { publicMcp: false, relay: false } };
    expect(otherRowActive({ chatgpt: { ...base, phase: 'address' } }, 'claude')).toBe(true);
    expect(otherRowActive({ chatgpt: { ...base, phase: 'address' } }, 'chatgpt')).toBe(false);
    expect(otherRowActive({ hermes: { ...base, phase: 'prompt' } }, 'claude')).toBe(false);
  });
});

describe('startConnect', () => {
  it('copies the stringless prompt for a shell bot, and keeps it when the clipboard refuses', async () => {
    const fake = fakes([], { clipboard: false });
    const environment = { label: 'desk', serverVersion: '0.70.0' };
    await store().startConnect('hermes', facts(), environment, fake.deps);

    const expected = connectMessageFor({ platform: 'hermes', botName: 'Hermes bot', environment });
    expect(expected).not.toContain('odp_');
    expect(store().flows.hermes).toMatchObject({ phase: 'prompt', copied: false, value: expected });
    expect(fake.writeClipboard).toHaveBeenCalledWith(expected);
    expect(store().announcement).toBe(COPY_FAILED);
    expect(fake.savePublicMcp).not.toHaveBeenCalled();
  });

  it('announces a copied prompt', async () => {
    await store().startConnect('openclaw', facts(), null, fakes().deps);
    expect(store().flows.openclaw).toMatchObject({ phase: 'prompt', copied: true });
    expect(store().announcement).toBe('The prompt is on your clipboard.');
  });

  it('copies the address for a hosted bot when there is one, without a dialog', async () => {
    const fake = fakes();
    await store().startConnect('grok-bot', facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: relay('online') }), null, fake.deps);
    expect(store().dialog).toBeNull();
    expect(store().flows['grok-bot']).toMatchObject({ phase: 'address', value: RELAY_URL, copied: true });
  });

  it('opens the consent dialog for a hosted bot without an address', async () => {
    await store().startConnect('chatgpt', facts(), null, fakes().deps);
    expect(store().dialog).toEqual({ platform: 'chatgpt', kind: 'consent' });
    expect(store().flows.chatgpt).toBeUndefined();
  });

  it('opens the sign-in or get-address dialog behind the gates', async () => {
    await store().startConnect('hermes', facts({ signedIn: false }), null, fakes().deps);
    expect(store().dialog).toEqual({ platform: 'hermes', kind: 'sign-in' });
    await store().startConnect('claude', facts({ relayAddon: 'no' }), null, fakes().deps);
    expect(store().dialog).toEqual({ platform: 'claude', kind: 'get-address' });
    store().closeDialog();
    expect(store().dialog).toBeNull();
  });
});

describe('decisions and finishing (D-15, D-15a)', () => {
  function connectorConnection(name: string, createdAt: string): BotConnection {
    const row: ConnectorRow = { id: `c-${name}`, name, scopes: ['read:state'], createdAt, lastUsedAt: null };
    return { kind: 'connector', row };
  }

  function signInConnection(clientName: string, createdAt: string): BotConnection {
    const row: McpSignIn = {
      familyId: 'f',
      clientId: 'c',
      clientName,
      level: 'read',
      scopes: [],
      createdAt,
      lastUsedAt: null,
      accessExpiresAt: null,
      refreshExpiresAt: createdAt,
      headless: false,
    };
    return { kind: 'sign-in', row };
  }

  it('approve sets the row to approved and finishes when the named connection appears after the decision', () => {
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    store().markDecided('hermes', 'approve', { kind: 'connector', name: 'Hermes bot' });
    expect(store().flows.hermes).toMatchObject({ phase: 'approved', expect: { kind: 'connector', name: 'Hermes bot' }, decidedAt: Date.parse('2026-12-06T12:00:00Z') });

    store().finishIfConnected('hermes', [connectorConnection('Hermes bot', '2026-12-06T11:59:00Z'), signInConnection('Hermes bot', '2026-12-06T12:01:00Z')]);
    expect(store().flows.hermes?.phase).toBe('approved');

    store().finishIfConnected('hermes', [connectorConnection('Hermes bot', '2026-12-06T12:01:00Z')]);
    expect(store().flows.hermes).toBeUndefined();
    expect(store().connected.hermes).toBe(true);
    expect(store().announcement).toBe(connectedText('hermes'));
  });

  it('deny resets the row and announces that nothing was granted', () => {
    store().markDecided('chatgpt', 'approve', { kind: 'sign-in', name: 'ChatGPT' });
    store().markDecided('chatgpt', 'deny', { kind: 'sign-in', name: 'ChatGPT' });
    expect(store().flows.chatgpt).toBeUndefined();
    expect(store().announcement).toBe(DENIED_ANNOUNCEMENT);
  });

  it('finishes an address flow when a connection in its row appears after the flow started', async () => {
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    await store().startConnect('chatgpt', facts({ publicMcp: { ...PUBLIC_OFF, enabled: true }, relay: relay('online') }), null, fakes().deps);
    store().finishIfConnected('chatgpt', [signInConnection('Claude', '2026-12-06T12:05:00Z'), signInConnection('ChatGPT', '2026-12-06T11:00:00Z')]);
    expect(store().flows.chatgpt?.phase).toBe('address');
    store().finishIfConnected('chatgpt', [signInConnection('ChatGPT', '2026-12-06T12:05:00Z')]);
    expect(store().flows.chatgpt).toBeUndefined();
    expect(store().connected.chatgpt).toBe(true);

    // The next Connect clears the line.
    await store().startConnect('chatgpt', facts(), null, fakes().deps);
    expect(store().connected.chatgpt).toBeUndefined();
  });
});

describe('a decision while a turn-on runs in the same row', () => {
  it('keeps the running flow, so a later failure still rolls back what it turned on', async () => {
    const fake = fakes([relay('connecting'), relay('error', 'boom')]);
    const done = store().turnOnAndConnect('grok-bot', facts(), fake.deps);
    await vi.advanceTimersByTimeAsync(0);
    store().markDecided('grok-bot', 'deny', { kind: 'connector', name: 'Grok Bot' });
    expect(store().flows['grok-bot']?.phase).toBe('progress');
    expect(store().announcement).toBe(DENIED_ANNOUNCEMENT);

    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(store().flows['grok-bot']).toMatchObject({ phase: 'failed', machineAfter: MACHINE_AFTER.closed });
    expect(fake.savePublicMcp.mock.calls).toEqual([[true], [false]]);
    expect(fake.saveMcpRelay.mock.calls).toEqual([[true], [false]]);
  });
});

describe('turnOffAddress (D-11)', () => {
  it('turns the relay off, then Public MCP, and announces it', async () => {
    const fake = fakes();
    const order: string[] = [];
    fake.saveMcpRelay.mockImplementation(async (enabled: boolean) => (order.push(`relay:${enabled}`), ok(RELAY_OFF)));
    fake.savePublicMcp.mockImplementation(async (enabled: boolean) => (order.push(`public:${enabled}`), ok(PUBLIC_OFF)));
    await store().turnOffAddress(fake.deps);
    expect(order).toEqual(['relay:false', 'public:false']);
    expect(store().announcement).toBe('Public address off.');
    expect(store().turnOffError).toBeNull();
    expect(store().machineChanges).toBe(1);
  });

  it('keeps a refusal for the status line, and clears it on the next success', async () => {
    const fake = fakes();
    fake.saveMcpRelay.mockResolvedValueOnce({ status: 403, body: { error: 'forbidden' } });
    await store().turnOffAddress(fake.deps);
    expect(store().turnOffError).toBe('Only a browser on this machine can turn this on.');
    expect(store().announcement).toBe('Only a browser on this machine can turn this on.');

    await store().turnOffAddress(fake.deps);
    expect(store().turnOffError).toBeNull();
  });
});
