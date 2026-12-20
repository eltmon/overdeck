import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BRIDGE_CALL_TIMEOUT_MS, BRIDGE_REPLACED_CLOSE_CODE, parseBridgeRequest, type BridgeRequest } from '../bridge-protocol.js';
import { BridgeRegistry, chooseBridge } from '../bridge-registry.js';

// PAN-6047 WI-19 (§5.9, D-18): the bridge registry and the bridge rule.

afterEach(() => vi.useRealTimers());

class FakeSocket extends EventEmitter {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  send(text: string) {
    this.sent.push(text);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.emit('close');
  }
}

const request = (id: string): BridgeRequest => ({
  v: 1,
  id,
  method: 'POST',
  path: '/api/browser/agent/act',
  query: '',
  body: { action: 'click' },
  caller: { agentId: 'conv-abc', conversation: 'abc', issueId: 'PAN-1', label: 'Fix login' },
  uploads: [],
});

describe('BridgeRegistry', () => {
  it('answers a call with the frame of the same id', async () => {
    const registry = new BridgeRegistry();
    const socket = new FakeSocket();
    registry.register('env-home', socket);
    const answer = registry.call('env-home', request('r-1'));
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({ id: 'r-1', path: '/api/browser/agent/act' });
    socket.emit('message', Buffer.from(JSON.stringify({ v: 1, id: 'r-1', status: 200, body: { ok: true } })), false);
    expect(await answer).toEqual({ status: 200, body: { ok: true } });
  });

  it('answers 504 browser_bridge_timeout after 70 s and 503 browser_bridge_lost when the bridge closes', async () => {
    vi.useFakeTimers();
    const registry = new BridgeRegistry();
    const socket = new FakeSocket();
    registry.register('env-home', socket);
    const slow = registry.call('env-home', request('r-1'));
    await vi.advanceTimersByTimeAsync(BRIDGE_CALL_TIMEOUT_MS);
    expect(await slow).toMatchObject({ status: 504, body: { error: 'browser_bridge_timeout' } });
    const pending = registry.call('env-home', request('r-2'));
    socket.close();
    expect(await pending).toMatchObject({ status: 503, body: { error: 'browser_bridge_lost' } });
    expect(registry.has('env-home')).toBe(false);
  });

  it('replaces a bridge from the same home and closes the old one with 4409', () => {
    const registry = new BridgeRegistry();
    const first = new FakeSocket();
    const second = new FakeSocket();
    registry.register('env-home', first);
    registry.register('env-home', second);
    expect(first.closed?.code).toBe(BRIDGE_REPLACED_CLOSE_CODE);
    expect(registry.environments()).toEqual(['env-home']);
  });

  it('parses request frames', () => {
    expect(parseBridgeRequest(JSON.stringify(request('r-1')))).toMatchObject({ id: 'r-1', caller: { conversation: 'abc' } });
    expect(parseBridgeRequest('{"v":1}')).toBeNull();
  });
});

describe('chooseBridge (D-18)', () => {
  const agent = { kind: 'agent', agentId: 'conv-abc', agentKind: 'conversation', scopes: [{ kind: 'conversation', name: 'abc' }] } as const;
  const deps = (environments: string[], startedBy: string | null, publicLinkOnly = false) => ({
    environments: () => environments,
    startedBy: () => startedBy,
    publicLinkOnly: () => publicLinkOnly,
  });

  it("sends a conversation home when its provenance is that home's bridge", () => {
    expect(chooseBridge(agent, deps(['env-home'], 'env-home'))).toBe('env-home');
    expect(chooseBridge(agent, deps(['env-other'], 'env-home'))).toBeNull();
  });

  it('on a Fly machine sends a no-provenance call down the one bridge, and runs locally with two', () => {
    expect(chooseBridge(agent, deps(['env-home'], null, true))).toBe('env-home');
    expect(chooseBridge(agent, deps(['env-home', 'env-laptop'], null, true))).toBeNull();
    expect(chooseBridge(agent, deps(['env-home'], null, false))).toBeNull();
  });

  it('asks for the provenance of the stored name, conv-flywheel included (PAN-6885)', () => {
    const asked: string[] = [];
    const recording = { ...deps(['env-home'], null), startedBy: (name: string) => (asked.push(name), 'env-home') };
    const flywheel = { ...agent, agentId: 'conv-flywheel', scopes: [{ kind: 'conversation', name: 'conv-flywheel' }] } as const;
    expect(chooseBridge(flywheel, recording)).toBe('env-home');
    expect(chooseBridge(agent, recording)).toBe('env-home');
    expect(asked).toEqual(['conv-flywheel', 'abc']);
  });

  it('never sends the operator', () => {
    expect(chooseBridge({ kind: 'operator' }, deps(['env-home'], 'env-home', true))).toBeNull();
  });
});
