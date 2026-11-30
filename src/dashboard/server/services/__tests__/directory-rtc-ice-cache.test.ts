/**
 * PAN-5701: a machine reuses one relay ICE answer for 50 minutes across its peer connections,
 * because the directory caps TURN credential mints per device. STUN-only answers and refusals are
 * not cached.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TURN_TTL_SECONDS } from '../../../../../services/connect/src/turn.js';
import { directorySignalingPort, RELAY_ICE_CACHE_MS, type DirectoryPort } from '../directory-rtc.js';

type Handler = (frame: Record<string, unknown>) => void;

function fakeDirectory(answer: (frame: { requestId: string; relay: boolean }) => Record<string, unknown>) {
  const handlers = new Map<string, Set<Handler>>();
  const sent: Array<{ relay: boolean }> = [];
  const directory = {
    send(frame: { type: string; requestId?: string; relay?: boolean }) {
      if (frame.type !== 'ice-servers') return true;
      sent.push({ relay: frame.relay ?? false });
      const reply = answer({ requestId: frame.requestId ?? '', relay: frame.relay ?? false });
      queueMicrotask(() => { for (const handler of handlers.get(String(reply['type'])) ?? []) handler(reply); });
      return true;
    },
    on(type: string, handler: Handler) {
      const set = handlers.get(type) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(type, set);
      return () => set.delete(handler);
    },
  } as unknown as DirectoryPort;
  return { directory, sent };
}

const TURN = [{ urls: ['turns:turn.example:443'], username: 'u', credential: 'c' }];

describe('relay ICE cache (PAN-5701)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('expires at least a minute before the directory TURN credentials do', () => {
    expect(RELAY_ICE_CACHE_MS).toBeLessThanOrEqual(TURN_TTL_SECONDS * 1000 - 60_000);
  });

  it('asks again once the cached answer is RELAY_ICE_CACHE_MS old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 30, 12));
    const { directory, sent } = fakeDirectory(({ requestId }) => ({ type: 'ice-servers', requestId, iceServers: TURN }));
    const port = directorySignalingPort(directory);
    await port.iceServers(true);
    vi.setSystemTime(Date.UTC(2026, 10, 30, 12) + RELAY_ICE_CACHE_MS - 1);
    await port.iceServers(true);
    expect(sent).toHaveLength(1);
    vi.setSystemTime(Date.UTC(2026, 10, 30, 12) + RELAY_ICE_CACHE_MS);
    await port.iceServers(true);
    expect(sent).toHaveLength(2);
  });

  it('asks the directory once for relay credentials across peer connections', async () => {
    const { directory, sent } = fakeDirectory(({ requestId }) => ({ type: 'ice-servers', requestId, iceServers: TURN }));
    const port = directorySignalingPort(directory);
    expect(await port.iceServers(true)).toEqual(TURN);
    expect(await port.iceServers(true)).toEqual(TURN);
    expect(sent.filter((frame) => frame.relay)).toHaveLength(1);
  });

  it('does not cache STUN-only answers', async () => {
    const { directory, sent } = fakeDirectory(({ requestId }) => ({ type: 'ice-servers', requestId, iceServers: [] }));
    const port = directorySignalingPort(directory);
    await port.iceServers(false);
    await port.iceServers(false);
    expect(sent).toHaveLength(2);
  });

  it('does not cache a refusal', async () => {
    const { directory, sent } = fakeDirectory(({ requestId }) => ({ type: 'error', requestId, code: 'turn_unavailable', message: 'no' }));
    const port = directorySignalingPort(directory);
    await expect(port.iceServers(true)).rejects.toThrow('no');
    await expect(port.iceServers(true)).rejects.toThrow('no');
    expect(sent).toHaveLength(2);
  });
});
