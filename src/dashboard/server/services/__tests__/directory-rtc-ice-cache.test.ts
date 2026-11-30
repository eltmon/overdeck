/**
 * PAN-5701: a machine reuses one relay ICE answer for 50 minutes across its peer connections,
 * because the directory caps TURN credential mints per device. STUN-only answers and refusals are
 * not cached.
 */
import { describe, expect, it } from 'vitest';

import { directorySignalingPort, type DirectoryPort } from '../directory-rtc.js';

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
