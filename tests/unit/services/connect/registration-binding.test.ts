/**
 * PAN-5700: a device token registers only the environment it was minted for.
 */
import { describe, expect, it } from 'vitest';
import { CONNECT_CLOSE_CODES, RELAY_MONTHLY_CAP_BYTES } from '../../../../packages/contracts/src/connect.ts';
import type { ClientToDirectoryFrame, MachineToDirectoryFrame } from '../../../../packages/contracts/src/connect.ts';
import { reduceClient } from '../../../../services/connect/src/client-state.ts';
import { EMPTY_DIRECTORY, reduce, registrationRefusal } from '../../../../services/connect/src/directory-state.ts';
import type { DirectoryState, ReduceContext, SocketIdentity } from '../../../../services/connect/src/directory-state.ts';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const env = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const cid = (n: number) => `00000000-0000-4000-9000-${n.toString(16).padStart(12, '0')}`;
const id = (deviceId: string, environmentId: string | null): SocketIdentity => ({ deviceId, environmentId, plan: 'tester', maxDevices: null });

function ctx(online: string[] = []): ReduceContext {
  return { now: NOW, online: new Set(online), stunUrls: [], relayCapBytes: RELAY_MONTHLY_CAP_BYTES, turnConfigured: false } as ReduceContext;
}

function helloFrame(n: number, keyByte = n): Extract<MachineToDirectoryFrame, { type: 'hello' }> {
  return {
    type: 'hello', protocol: 1, environmentId: env(n), label: `machine-${n}`,
    publicKeyHex: keyByte.toString(16).padStart(2, '0').repeat(32), serverVersion: '0.92.0', linkProtocol: 1, endpoints: [],
  };
}

function hello(state: DirectoryState, n: number, identity: SocketIdentity, keyByte = n, online: string[] = []) {
  return reduce(state, { kind: 'hello', registeredAs: null, identity, frame: helloFrame(n, keyByte), fingerprint: `fp-${n}` }, ctx(online));
}

function helloClient(state: DirectoryState, n: number, identity: SocketIdentity) {
  const frame: Extract<ClientToDirectoryFrame, { type: 'hello-client' }> = {
    type: 'hello-client', protocol: 1, clientId: cid(n), label: `phone-${n}`, publicKeyHex: 'ab'.repeat(32), appVersion: '1.0.0', platform: 'ios',
  };
  return reduceClient(state, { kind: 'hello-client', registeredAs: null, identity, frame }, ctx());
}

describe('machine hello is bound to the device environment (PAN-5700)', () => {
  it('registers a machine whose device token was minted for it', () => {
    const result = hello(EMPTY_DIRECTORY, 1, id('d-1', env(1)));
    expect(result.state.machines.map((m) => m.environmentId)).toEqual([env(1)]);
  });

  it("refuses another device's hello for an existing machine and leaves the row unchanged", () => {
    const registered = hello(EMPTY_DIRECTORY, 1, id('d-1', env(1))).state;
    const takeover = hello(registered, 1, id('d-2', env(2)), 0x99, [env(1)]);
    expect(takeover.state).toBe(registered);
    expect(takeover.effects).toContainEqual({ kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.unauthorized, reason: 'not this machine' });
    expect(takeover.effects.some((effect) => effect.kind === 'close' && effect.to !== 'self')).toBe(false);
    expect(takeover.effects.some((effect) => effect.kind === 'put-machine')).toBe(false);
  });

  it('refuses a hello for a machine the directory has not seen when the token belongs to another environment', () => {
    expect(hello(EMPTY_DIRECTORY, 3, id('d-2', env(2))).state.machines).toEqual([]);
  });

  it('lets the same machine re-hello with a new key, as after a key rotation', () => {
    const registered = hello(EMPTY_DIRECTORY, 1, id('d-1', env(1))).state;
    const again = hello(registered, 1, id('d-1', env(1)), 0x42, [env(1)]);
    expect(again.state.machines[0]?.publicKeyHex).toBe('42'.repeat(32));
  });

  it('registers as before PAN-5700 when the account Worker predates environment ids, so a re-signed-in device still connects', () => {
    const registered = hello(EMPTY_DIRECTORY, 1, id('d-1', null)).state;
    const resignedIn = hello(registered, 1, id('d-1-new', null), 0x42, [env(1)]);
    expect(resignedIn.state.machines.map((m) => m.publicKeyHex)).toEqual(['42'.repeat(32)]);
    expect(hello(EMPTY_DIRECTORY, 5, id('d-legacy', null)).state.machines.map((m) => m.environmentId)).toEqual([env(5)]);
  });
});

describe('phone and connector hello is bound to the device environment (PAN-5700)', () => {
  it("registers a phone whose token was minted for its client id and refuses another device's hello for it", () => {
    const registered = helloClient(EMPTY_DIRECTORY, 1, id('p-1', cid(1))).state;
    expect(registered.clients.map((c) => c.clientId)).toEqual([cid(1)]);
    const takeover = helloClient(registered, 1, id('p-2', cid(2)));
    expect(takeover.state).toBe(registered);
    expect(takeover.effects).toContainEqual({ kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.unauthorized, reason: 'not this client' });
  });
});

describe('registrationRefusal', () => {
  it('names the reason', () => {
    expect(registrationRefusal(id('d-1', env(1)), env(1))).toBeNull();
    expect(registrationRefusal(id('d-1', env(1)), env(2))).toBe('environment_mismatch');
    expect(registrationRefusal(id('d-1', null), env(1))).toBeNull();
    expect(registrationRefusal(id('d-1', ''), env(1))).toBe('unbound_device');
    expect(registrationRefusal({ deviceId: 'd-1', plan: 'tester', maxDevices: null } as unknown as SocketIdentity, env(1))).toBeNull();
  });
});

describe('fail closed only when the account Worker reports environments (PAN-5700 review)', () => {
  it("refuses a device the account Worker reports as unbound ('')", () => {
    const refused = reduce(EMPTY_DIRECTORY, { kind: 'hello', registeredAs: null, identity: id('d-unbound', ''), frame: helloFrame(5), fingerprint: 'fp' }, ctx());
    expect(refused.state.machines).toEqual([]);
    expect(refused.effects).toContainEqual({ kind: 'log', type: 'hello', environmentId: env(5), outcome: 'unbound_device' });
  });

  it('logs legacy_unbound when the account Worker predates the field (null), for machines and clients', () => {
    const legacy = reduce(EMPTY_DIRECTORY, { kind: 'hello', registeredAs: null, identity: id('d-legacy', null), frame: helloFrame(5), fingerprint: 'fp' }, ctx());
    expect(legacy.state.machines.map((m) => m.environmentId)).toEqual([env(5)]);
    expect(legacy.effects).toContainEqual({ kind: 'log', type: 'hello', environmentId: env(5), outcome: 'legacy_unbound' });
    const client = helloClient(EMPTY_DIRECTORY, 5, id('p-legacy', null));
    expect(client.state.clients.map((c) => c.clientId)).toEqual([cid(5)]);
    expect(client.effects).toContainEqual({ kind: 'log', type: 'hello-client', environmentId: null, outcome: 'legacy_unbound', clientId: cid(5) });
  });
});

describe('a connector registers under its own client id (PAN-5700 review)', () => {
  it('registers a node connector whose token was minted for its client id', () => {
    const frame: Extract<ClientToDirectoryFrame, { type: 'hello-client' }> = {
      type: 'hello-client', protocol: 1, clientId: cid(7), label: 'connector-7', publicKeyHex: 'cd'.repeat(32), appVersion: '0.92.0', platform: 'node',
    };
    const result = reduceClient(EMPTY_DIRECTORY, { kind: 'hello-client', registeredAs: null, identity: id('c-7', cid(7)), frame }, ctx());
    expect(result.state.clients.map((c) => c.clientId)).toEqual([cid(7)]);
  });
});
