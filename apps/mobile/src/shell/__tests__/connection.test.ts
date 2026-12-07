import { EventEmitter } from 'node:events';

import {
  ChannelOpenError,
  type ChannelOpenErrorCode,
  type ClientSignaling,
  createMachineDialer,
  type DirectoryWebClient,
  type DirectoryWebState,
  type MachineDialer,
  RESPONDER_CLOSED_CAUSE,
  type RtcDuplexWeb,
  type SecureChannel,
} from '@overdeck/anywhere-channel/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MIN_PAN_VERSION } from '../config';
import { channelError, ConnectionError, createConnection, identityDetailOf, LINK_OPEN_ATTEMPTS, DIRECT_TIMEOUT_WITH_RELAY_MS, DIRECTORY_MAX_WAIT_MS, DIRECTORY_WAIT_MS, type ConnectionDirectory } from '../connection';
import { createRelayMeter, type RelayMeter } from '../relayMeter';
import type { PairedMachine } from '../types';

class FakeRaw extends EventEmitter {
  bytesIn = 0;
  bytesOut = 0;
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

type DialOpts = Parameters<MachineDialer['dialMachine']>[1];

function fakeDirectory(opts: { relayAllowed: boolean; online?: boolean; direct: 'ok' | 'fail'; relay?: 'ok' | 'fail' }) {
  const dials: DialOpts[] = [];
  const raws: FakeRaw[] = [];
  let relayStopped = false;
  const dialer: MachineDialer = {
    dialMachine: vi.fn(async (_env: string, dial: DialOpts) => {
      dials.push(dial);
      const outcome = dial.relay ? opts.relay ?? 'fail' : opts.direct;
      if (outcome === 'fail') throw new Error(`${dial.relay ? 'relay' : 'direct'} dial failed`);
      const raw = new FakeRaw();
      raws.push(raw);
      return raw as unknown as RtcDuplexWeb;
    }),
    close: vi.fn(),
    evict: vi.fn(),
    sessionOf: vi.fn(() => null),
    restartIce: vi.fn(async () => {}),
    onRecovered: vi.fn(() => () => {}),
  };
  const stateListeners = new Set<(state: DirectoryWebState) => void>();
  const client = {
    state: (opts.online === false ? 'connecting' : 'online') as DirectoryWebState,
    relayAllowed: opts.relayAllowed,
    failedAttempts: 0,
    onStateChange(listener: (state: DirectoryWebState) => void) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };
  const setState = (state: DirectoryWebState): void => {
    client.state = state;
    for (const listener of [...stateListeners]) listener(state);
  };
  const failAttempt = (): void => {
    client.failedAttempts += 1;
    for (const listener of [...stateListeners]) listener(client.state);
  };
  const directory: ConnectionDirectory = { client, dialer, relayStopped: () => relayStopped };
  return { directory, dials, raws, dialer, setState, failAttempt, stopRelay: () => (relayStopped = true) };
}

/** PAN-6220: a link message-2 failure as the initiator reports it. */
const msg2Failure = (messageBytes: number): ChannelOpenError =>
  new ChannelOpenError('identity-refused', 'did not prove the pinned machine key', { messageBytes, recvError: messageBytes < 48 ? 'Insufficient bytes' : 'could not verify data' });

const MACHINE: PairedMachine = {
  environmentId: '0b5c6c1e-3f2a-4d8e-9a7b-1c2d3e4f5a6b',
  label: 'desk',
  machineKeyHex: 'ab'.repeat(32),
  linkPublicKeyHex: 'cd'.repeat(32),
  linkSecretKeyHex: 'ef'.repeat(32),
  token: 'opt_test',
  tokenId: 'tok-1',
  pairedAt: '2026-11-03T00:00:00.000Z',
};

let meter: RelayMeter;
let sent: number[];

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  meter = createRelayMeter((bytes) => {
    sent.push(bytes);
    return true;
  });
});

afterEach(() => {
  meter.stop();
  vi.useRealTimers();
});

const rejection = (promise: Promise<unknown>): Promise<ConnectionError> =>
  promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error as ConnectionError,
  );

describe('dialRaw', () => {
  it('uses the direct route and never asks for the relay when direct works', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'ok' });
    await createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials).toEqual([{ relay: false, timeoutMs: DIRECT_TIMEOUT_WITH_RELAY_MS }]);
  });

  it('uses the dialer default timeout for direct when the relay is not allowed', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    await createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials).toEqual([{ relay: false }]);
  });

  it('dials the relay after a direct failure when the relay is allowed', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    await createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials.map((d) => d.relay)).toEqual([false, true]);
  });

  it('fails with no-path and the FR-7 sentence when the relay is not allowed', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'fail' });
    const error = await rejection(createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk'));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.kind).toBe('no-path');
    expect(error.message).toBe('No direct path to desk. Install Tailscale on it or use the relay plan.');
    expect(f.dials.map((d) => d.relay)).toEqual([false]);
  });

  it('does not dial the relay after relay-status stopped', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    f.stopRelay();
    const error = await rejection(createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk'));
    expect(error.kind).toBe('no-path');
    expect(f.dials).toEqual([{ relay: false }]);
  });

  it('does not report directory-offline at 10 s while the first attempt is still connecting (PAN-6156 D-8)', async () => {
    const f = fakeDirectory({ relayAllowed: true, online: false, direct: 'ok' });
    const pending = createConnection({ directory: f.directory, meter, log: vi.fn() }).dialRaw(MACHINE.environmentId, 'desk').then(
      () => 'resolved',
      () => 'rejected',
    );
    await vi.advanceTimersByTimeAsync(DIRECTORY_MAX_WAIT_MS - 1);
    expect(f.dials).toEqual([]);
    f.setState('online');
    expect(await pending).toBe('resolved');
  });

  it('reports directory-offline once a failed attempt is seen after 10 s (PAN-6156 D-8)', async () => {
    const f = fakeDirectory({ relayAllowed: true, online: false, direct: 'ok' });
    const log = vi.fn();
    const pending = rejection(createConnection({ directory: f.directory, meter, log }).dialRaw(MACHINE.environmentId, 'desk'));
    await vi.advanceTimersByTimeAsync(DIRECTORY_WAIT_MS);
    f.failAttempt();
    const error = await pending;
    expect(error.kind).toBe('directory-offline');
    expect(error.message).toBe('Not connected to overdeck.ai.');
    expect(f.dials).toEqual([]);
    expect(log).toHaveBeenCalledWith(`link desk: directory not online after ${DIRECTORY_WAIT_MS} ms (connecting, 1 failed attempts)`);
  });

  it('a failure before 10 s waits until 10 s (PAN-6156 D-8)', async () => {
    const f = fakeDirectory({ relayAllowed: true, online: false, direct: 'ok' });
    let settled = false;
    const pending = rejection(createConnection({ directory: f.directory, meter, log: vi.fn() }).dialRaw(MACHINE.environmentId, 'desk'));
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    f.failAttempt();
    await vi.advanceTimersByTimeAsync(DIRECTORY_WAIT_MS - 3_000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).kind).toBe('directory-offline');
  });

  it('reports directory-offline at 30 s with no failed attempt (PAN-6156 D-8)', async () => {
    const f = fakeDirectory({ relayAllowed: true, online: false, direct: 'ok' });
    const log = vi.fn();
    const pending = rejection(createConnection({ directory: f.directory, meter, log }).dialRaw(MACHINE.environmentId, 'desk'));
    await vi.advanceTimersByTimeAsync(DIRECTORY_MAX_WAIT_MS);
    const error = await pending;
    expect(error.kind).toBe('directory-offline');
    expect(f.dials).toEqual([]);
    expect(log).toHaveBeenCalledWith(`link desk: directory not online after ${DIRECTORY_MAX_WAIT_MS} ms (connecting, 0 failed attempts)`);
  });

  it('waits for a connecting directory and dials once it is online (PAN-5018)', async () => {
    const f = fakeDirectory({ relayAllowed: false, online: false, direct: 'ok' });
    const dialed = createConnection({ directory: f.directory, meter, log: vi.fn() }).dialRaw(MACHINE.environmentId, 'desk');
    await vi.advanceTimersByTimeAsync(DIRECTORY_WAIT_MS - 1);
    expect(f.dials).toEqual([]);
    f.setState('online');
    const raw = await dialed;
    expect(raw).toBe(f.raws[0]);
    expect(f.dials).toEqual([{ relay: false }]);
  });

  it('stops waiting at once when the directory refuses', async () => {
    const f = fakeDirectory({ relayAllowed: false, online: false, direct: 'ok' });
    const pending = rejection(createConnection({ directory: f.directory, meter, log: vi.fn() }).dialRaw(MACHINE.environmentId, 'desk'));
    f.setState('refused');
    expect((await pending).kind).toBe('directory-offline');
  });

  it('stops waiting when the dial is aborted', async () => {
    const f = fakeDirectory({ relayAllowed: false, online: false, direct: 'ok' });
    const controller = new AbortController();
    const pending = createConnection({ directory: f.directory, meter, log: vi.fn() })
      .dialRaw(MACHINE.environmentId, 'desk', { signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(f.dials).toEqual([]);
  });

  it('remembers the relay route until forgetRoutes', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    const connection = createConnection({ directory: f.directory, meter });
    await connection.dialRaw(MACHINE.environmentId, 'desk');
    await connection.dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials.map((d) => d.relay)).toEqual([false, true, true]);
    connection.forgetRoutes();
    expect(f.dialer.close).toHaveBeenCalled();
    await connection.dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials.map((d) => d.relay)).toEqual([false, true, true, false, true]);
  });
});

describe('relay metering', () => {
  it('reports relayed bytes after 60 s and the remainder on close', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    await createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk');
    const raw = f.raws[0]!;
    raw.bytesIn = 4_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([4_000]);
    raw.bytesOut = 250;
    raw.destroy();
    expect(sent).toEqual([4_000, 250]);
  });

  it('reports nothing for direct dials', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'ok' });
    await createConnection({ directory: f.directory, meter }).dialRaw(MACHINE.environmentId, 'desk');
    f.raws[0]!.bytesIn = 9_000;
    await vi.advanceTimersByTimeAsync(60_000);
    f.raws[0]!.destroy();
    expect(sent).toEqual([]);
  });
});

describe('openLink', () => {
  it.each<[ChannelOpenErrorCode, string, string]>([
    ['unknown-peer', 'removed', 'This phone was removed from desk. Pair again.'],
    ['pairing-refused', 'pairing-refused', 'This pairing code expired or was already used. Create a new one on desk.'],
    ['identity-refused', 'identity', 'desk did not prove the identity in the pairing code. Pair again from its Settings.'],
    ['unsupported', 'outdated', `Update Overdeck on desk to use the app (pan ${MIN_PAN_VERSION} or later).`],
    ['timeout', 'other', 'Could not open a secure channel to desk.'],
  ])('maps ChannelOpenError %s to %s and closes the raw channel', async (code, kind, text) => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const open = vi.fn(async () => {
      throw new ChannelOpenError(code, 'refused');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open });
    const error = await rejection(connection.openLink(MACHINE));
    expect(error.kind).toBe(kind);
    expect(error.message).toBe(text);
    expect(f.raws[0]!.destroyed).toBe(true);
  });

  it('opens a link channel with the machine record keys and pinned machine key', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    const open = vi.fn(async () => ({ stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } }));
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never });
    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);
    const [, options, label] = open.mock.calls[0] as unknown as [unknown, { mode: string; remoteKeyHex: string; localKey: { publicKey: Uint8Array; secretKey: Uint8Array } }, string];
    expect(options.mode).toBe('link');
    expect(options.remoteKeyHex).toBe(MACHINE.machineKeyHex);
    expect(options.localKey.publicKey).toEqual(new Uint8Array(32).fill(0xcd));
    expect(options.localKey.secretKey).toEqual(new Uint8Array(32).fill(0xef));
    expect(label).toBe('desk');
  });

  // PAN-5100 WI-9a
  it('calls onLinkOpened with the direct route once the secure open resolves', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const open = vi.fn(async () => ({ stream: {}, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } }));
    const onLinkOpened = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, onLinkOpened });

    await connection.openLink(MACHINE);

    expect(onLinkOpened).toHaveBeenCalledTimes(1);
    expect(onLinkOpened).toHaveBeenCalledWith(MACHINE.environmentId, 'direct');
  });

  it('calls onLinkOpened with the relay route after a relay fallback', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    const open = vi.fn(async () => ({ stream: {}, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } }));
    const onLinkOpened = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, onLinkOpened, log: vi.fn() });

    await connection.openLink(MACHINE);

    expect(onLinkOpened).toHaveBeenCalledWith(MACHINE.environmentId, 'relay');
  });

  it('never calls onLinkOpened when the secure open fails', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const open = vi.fn(async () => { throw new ChannelOpenError('timeout', 'refused'); });
    const onLinkOpened = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, onLinkOpened, log: vi.fn() });

    await rejection(connection.openLink(MACHINE));

    expect(onLinkOpened).not.toHaveBeenCalled();
  });

  it('still returns the stream from openLink when onLinkOpened throws', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    const open = vi.fn(async () => ({ stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } }));
    const onLinkOpened = vi.fn(() => { throw new Error('telemetry blew up'); });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, onLinkOpened });

    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);
  });
});

describe('identityDetailOf (PAN-6220 FR-7)', () => {
  it('identityDetailOf maps a 20-byte message-2 failure to short, 48 to decrypt, 60 to long, responder-closed and ok to none', () => {
    const msg2 = (messageBytes: number) => new ChannelOpenError('identity-refused', 'bad message 2', { messageBytes, recvError: 'x' });
    expect(identityDetailOf(msg2(20))).toBe('short');
    expect(identityDetailOf(msg2(48))).toBe('decrypt');
    expect(identityDetailOf(msg2(60))).toBe('long');
    expect(identityDetailOf(new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE }))).toBe('none');
    expect(identityDetailOf(new ChannelOpenError('timeout', 'slow'))).toBe('none');
    expect(identityDetailOf(new Error('not a channel error'))).toBe('none');
    expect(identityDetailOf(undefined)).toBe('none');
  });
});

describe('openLink retry on a responder-closed open (PAN-6156 D-3, FR-9)', () => {
  it('a responder-closed open retries once on a new peer connection and resolves; no identity error is published', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
      return { stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn() });

    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);

    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(2);
    expect(f.dialer.evict).toHaveBeenCalledTimes(1);
    expect(f.dialer.evict).toHaveBeenCalledWith(f.raws[0], 'responder closed');
  });

  it('two responder-closed opens in a row reject with the channel-failed text, never the identity text', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const open = vi.fn(async () => {
      throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    const error = await rejection(connection.openLink(MACHINE));

    expect(error.kind).toBe('other');
    expect(error.message).toBe('Could not open a secure channel to desk.');
    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(2);
  });

  it('channelError maps identity-refused with cause responder-closed to kind other', () => {
    const error = channelError(new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE }), 'desk');
    expect(error.kind).toBe('other');
    expect(error.message).toBe('Could not open a secure channel to desk.');
  });

  it('a first attempt over the relay that closes retries over the relay', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
      return { stream: {}, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn() });

    await connection.openLink(MACHINE);

    // First attempt: direct fails, falls back to relay. Retry: the remembered route is relay, so no direct dial.
    expect(f.dials.map((d) => d.relay)).toEqual([false, true, true]);
  });

  it('a message-2 failure retries once on a new peer connection and resolves; no identity error (PAN-6220 FR-8)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw msg2Failure(20);
      return { stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const log = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log });

    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);

    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(2);
    expect(f.dialer.evict).toHaveBeenCalledTimes(1);
    expect(f.dialer.evict).toHaveBeenCalledWith(f.raws[0], 'message 2 failed');
    const lines = log.mock.calls.map(([line]) => line as string);
    expect(lines).toContain('link desk: message 2 failed (20 bytes) (closed session unknown); retrying once on a new connection');
  });

  it('two message-2 failures reject with kind identity and the identity text (PAN-6220 FR-8)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const open = vi.fn(async () => {
      throw msg2Failure(48);
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    const error = await rejection(connection.openLink(MACHINE));

    expect(error.kind).toBe('identity');
    expect(error.message).toBe('desk did not prove the identity in the pairing code. Pair again from its Settings.');
    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(LINK_OPEN_ATTEMPTS);
  });

  it('a message-2 failure then a responder-closed rejects with the channel-failed text (PAN-6220 FR-8)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw msg2Failure(20);
      throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    const error = await rejection(connection.openLink(MACHINE));

    expect(error.kind).toBe('other');
    expect(error.message).toBe('Could not open a secure channel to desk.');
    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(2);
  });

  it('an aborted signal after a message-2 failure does not retry (PAN-6220 FR-8)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const controller = new AbortController();
    const open = vi.fn(async () => {
      controller.abort();
      throw msg2Failure(20);
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    await rejection(connection.openLink(MACHINE, { signal: controller.signal }));

    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(1);
  });

  it('two concurrent openLink calls on one peer connection: the first gets a message-2 failure and evicts, the sibling then rejects unreachable; both retry and resolve (PAN-6220)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    // Raws 0 and 1 share the first peer connection; every later dial is on a new one.
    f.dialer.sessionOf = vi.fn((raw: RtcDuplexWeb) => (f.raws.indexOf(raw as unknown as FakeRaw) < 2 ? 'sess-1-aaaaaaaa' : 'sess-2-bbbbbbbb'));
    let rejectSibling: ((error: unknown) => void) | null = null;
    let siblingStarted!: () => void;
    const siblingPending = new Promise<void>((resolve) => {
      siblingStarted = resolve;
    });
    f.dialer.evict = vi.fn((raw: RtcDuplexWeb) => {
      if (f.dialer.sessionOf(raw) === 'sess-1-aaaaaaaa') rejectSibling?.(new ChannelOpenError('unreachable', 'peer connection closed'));
    });
    const open = vi.fn(async (raw: RtcDuplexWeb) => {
      const index = f.raws.indexOf(raw as unknown as FakeRaw);
      if (index === 0) {
        await siblingPending;
        throw msg2Failure(20);
      }
      if (index === 1) {
        return new Promise((_resolve, reject) => {
          rejectSibling = reject;
          siblingStarted();
        });
      }
      return { stream: { index }, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn() });

    const [a, b] = await Promise.allSettled([connection.openLink(MACHINE), connection.openLink(MACHINE)]);

    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('fulfilled');
    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(4);
    expect(f.dialer.evict).toHaveBeenCalledTimes(1);
    expect(f.dialer.evict).toHaveBeenCalledWith(f.raws[0], 'message 2 failed');
  });

  it('a timeout that evicts its own peer connection is reported at once, not retried (PAN-6220 D-5)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    f.dialer.sessionOf = vi.fn(() => 'sess-1-aaaaaaaa');
    const open = vi.fn(async () => {
      throw new ChannelOpenError('timeout', 'no reply');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    await rejection(connection.openLink(MACHINE));

    expect(f.dialer.dialMachine).toHaveBeenCalledTimes(1);
  });

  it('a responder-closed rejection then a timeout rejects with the channel-failed text', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
      throw new ChannelOpenError('timeout', 'no reply');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log: vi.fn() });

    const error = await rejection(connection.openLink(MACHINE));

    expect(error.kind).toBe('other');
    expect(error.message).toBe('Could not open a secure channel to desk.');
  });
});

describe('openLink channel-open telemetry and session logging (PAN-6156 FR-1, FR-2)', () => {
  it('onChannelOpen receives first/responder_closed then retry/ok for a retried open', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new ChannelOpenError('identity-refused', 'closed', { cause: RESPONDER_CLOSED_CAUSE });
      return { stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const onChannelOpen = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn(), onChannelOpen });

    await connection.openLink(MACHINE);

    expect(onChannelOpen).toHaveBeenNthCalledWith(1, MACHINE.environmentId, { result: 'responder_closed', route: 'direct', attempt: 'first', identityDetail: 'none' });
    expect(onChannelOpen).toHaveBeenNthCalledWith(2, MACHINE.environmentId, { result: 'ok', route: 'direct', attempt: 'retry', identityDetail: 'none' });
  });

  it('onChannelOpen reports first=identity then retry=ok (PAN-6220 FR-8)', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw msg2Failure(20);
      return { stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } };
    });
    const onChannelOpen = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn(), onChannelOpen });

    await connection.openLink(MACHINE);

    expect(onChannelOpen).toHaveBeenNthCalledWith(1, MACHINE.environmentId, { result: 'identity', route: 'direct', attempt: 'first', identityDetail: 'short' });
    expect(onChannelOpen).toHaveBeenNthCalledWith(2, MACHINE.environmentId, { result: 'ok', route: 'direct', attempt: 'retry', identityDetail: 'none' });
  });

  it('the secure-open failure log names the session id', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    f.dialer.sessionOf = vi.fn(() => 'abcdef0123456789abcdef0123456789');
    const log = vi.fn();
    const open = vi.fn(async () => {
      throw new ChannelOpenError('timeout', 'no reply');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log });

    await rejection(connection.openLink(MACHINE));

    const lines = log.mock.calls.map(([line]) => line as string);
    expect(lines.some((line) => line.includes('session abcdef01'))).toBe(true);
  });

  it('a report function that throws does not reject openLink and does not stop later reports', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const stream = { marker: 'plaintext' };
    const open = vi.fn(async () => ({ stream, channel: { mode: 'link', remoteKeyHex: MACHINE.machineKeyHex, pairingId: null } }));
    const onChannelOpen = vi.fn(() => {
      throw new Error('telemetry blew up');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open as never, log: vi.fn(), onChannelOpen });

    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);
    await expect(connection.openLink(MACHINE)).resolves.toBe(stream);

    expect(onChannelOpen).toHaveBeenCalledTimes(2);
  });
});

describe('failure logging (PAN-5018 FR-1)', () => {
  it('logs the direct and relay failures with their messages', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'fail' });
    const log = vi.fn();
    const connection = createConnection({ directory: f.directory, meter, log });
    const error = await rejection(connection.openLink(MACHINE));
    expect(error.message).toBe('Could not reach desk directly or through the relay.');
    const lines = log.mock.calls.map(([line]) => line as string);
    expect(lines).toEqual(['link desk: direct dial failed: direct dial failed', 'link desk: relay dial failed: relay dial failed']);
  });

  it('logs the ChannelOpenError code when the secure open fails', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const log = vi.fn();
    const open = vi.fn(async () => {
      throw new ChannelOpenError('timeout', 'no handshake reply');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log });
    await rejection(connection.openLink(MACHINE));
    expect(log).toHaveBeenCalledWith('link desk: secure open failed over direct session unknown (timeout): no handshake reply');
  });

  it("a failed secure open on a raw with streamId 3 logs 'session … stream 3 (…)' (PAN-6220 FR-9)", async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    f.dialer.sessionOf = vi.fn(() => 'abcdef0123456789abcdef0123456789');
    const dial = f.dialer.dialMachine;
    f.dialer.dialMachine = vi.fn(async (...args: Parameters<MachineDialer['dialMachine']>) => Object.assign(await dial(...args), { streamId: 3 }));
    const log = vi.fn();
    const open = vi.fn(async () => {
      throw new ChannelOpenError('timeout', 'no handshake reply');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log });
    await rejection(connection.openLink(MACHINE));
    expect(log).toHaveBeenCalledWith('link desk: secure open failed over direct session abcdef01 stream 3 (timeout): no handshake reply');
  });

  it('names the relay route when the secure open over the relay fails', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    const log = vi.fn();
    const open = vi.fn(async () => {
      throw new ChannelOpenError('protocol', 'bad frame');
    });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: open, log });
    await rejection(connection.openLink(MACHINE));
    expect(log).toHaveBeenLastCalledWith('link desk: secure open failed over relay session unknown (protocol): bad frame');
  });
});

describe('debug error codes and eviction (PAN-5018 FR-2, FR-3)', () => {
  const failingOpen = (code: ChannelOpenErrorCode) =>
    vi.fn(async () => {
      throw new ChannelOpenError(code, 'refused');
    });

  it('appends the code to the text when showErrorCodes is on', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: failingOpen('timeout'), log: vi.fn(), showErrorCodes: true });
    const error = await rejection(connection.openLink(MACHINE));
    expect(error.message).toBe('Could not open a secure channel to desk. (timeout)');
  });

  it('keeps the text unchanged when showErrorCodes is off', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: failingOpen('timeout'), log: vi.fn(), showErrorCodes: false });
    const error = await rejection(connection.openLink(MACHINE));
    expect(error.message).toBe('Could not open a secure channel to desk.');
  });

  it('closes the peer connection under the channel after a handshake timeout', async () => {
    const f = fakeDirectory({ relayAllowed: true, direct: 'fail', relay: 'ok' });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: failingOpen('timeout'), log: vi.fn() });
    await rejection(connection.openLink(MACHINE));
    expect(f.dialer.evict).toHaveBeenCalledWith(f.raws[0], 'secure open timeout');
    expect(f.dialer.close).not.toHaveBeenCalled();
    expect(f.dials.map((d) => d.relay)).toEqual([false, true]);
    await connection.dialRaw(MACHINE.environmentId, 'desk');
    expect(f.dials.map((d) => d.relay)).toEqual([false, true, false, true]);
  });

  it('closes the peer connections after a protocol failure while pairing', async () => {
    const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
    const connection = createConnection({ directory: f.directory, meter, openSecureChannel: failingOpen('protocol'), log: vi.fn() });
    const localKey = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) };
    await rejection(connection.openPairing(MACHINE.environmentId, 'desk', 'odp_test', localKey));
    expect(f.dialer.evict).toHaveBeenCalledWith(f.raws[0], 'secure open protocol');
  });

  // identity-refused is not here: a link message-2 failure evicts and retries on a new connection (PAN-6220 FR-8).
  it.each<ChannelOpenErrorCode>(['unknown-peer', 'pairing-refused', 'unsupported', 'busy'])(
    'keeps the peer connection after %s',
    async (code) => {
      const f = fakeDirectory({ relayAllowed: false, direct: 'ok' });
      const connection = createConnection({ directory: f.directory, meter, openSecureChannel: failingOpen(code), log: vi.fn() });
      await rejection(connection.openLink(MACHINE));
      expect(f.dialer.evict).not.toHaveBeenCalled();
      expect(f.dialer.close).not.toHaveBeenCalled();
    },
  );
});

/** A data channel that opens on the next microtask. */
class OpeningChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  constructor() {
    super();
    queueMicrotask(() => {
      this.readyState = 'open';
      this.dispatchEvent(new Event('open'));
    });
  }
  send(): void {}
  close(): void {
    this.readyState = 'closed';
  }
}

class StubPeerConnection extends EventTarget {
  static instances: StubPeerConnection[] = [];
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  closed = false;
  constructor() {
    super();
    StubPeerConnection.instances.push(this);
  }
  createDataChannel(): OpeningChannel {
    return new OpeningChannel();
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0' };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }
  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

describe('eviction against the real dialer (PAN-5046 FR-3)', () => {
  it('a timeout on a raw channel from a replaced connection does not close the current one', async () => {
    StubPeerConnection.instances = [];
    const signaling = { send: () => true, on: () => () => {}, iceServers: async () => [] } as unknown as ClientSignaling;
    const dialer = createMachineDialer(signaling, { RTCPeerConnection: StubPeerConnection as unknown as typeof RTCPeerConnection, log: () => {} });
    const client = { state: 'online', relayAllowed: false, onStateChange: () => () => {} } as unknown as DirectoryWebClient;
    let failStale: (error: Error) => void = () => {};
    const open = vi.fn((raw: RtcDuplexWeb): Promise<SecureChannel> => {
      // Closing a connection ends its raw channels with an error.
      raw.on('error', () => {});
      if (open.mock.calls.length === 1) return new Promise((_resolve, reject) => (failStale = reject));
      return Promise.resolve({ stream: raw, channel: {} } as unknown as SecureChannel);
    });
    const connection = createConnection({ directory: { client, dialer, relayStopped: () => false }, meter, openSecureChannel: open, log: vi.fn() });

    const stale = rejection(connection.openLink(MACHINE));
    await vi.advanceTimersByTimeAsync(0);
    // Resume closes the first connection while its handshake is still running.
    connection.forgetRoutes();
    await connection.openLink(MACHINE);
    const [replaced, current] = StubPeerConnection.instances;
    expect(replaced!.closed).toBe(true);

    failStale(new ChannelOpenError('timeout', 'no handshake reply'));
    await stale;
    expect(current!.closed).toBe(false);
    dialer.close();
  });
});
