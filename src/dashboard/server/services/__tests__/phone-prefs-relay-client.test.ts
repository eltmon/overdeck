/** PAN-5022 WI-10: the machine consumes prefs-event frames in order and acknowledges final outcomes. */
import { describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, MachineToDirectoryFrame } from '@overdeck/contracts';

import type { RelayOutcome } from '../../../../lib/push/phone-prefs-relay.js';

const applyRelayedPrefs = vi.hoisted(() => vi.fn<(frame: { clientId: string; box: string }) => Promise<RelayOutcome>>());
vi.mock('../../../../lib/push/phone-prefs-relay.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/push/phone-prefs-relay.js')>()),
  applyRelayedPrefs,
}));

const { PhonePrefsRelayClient } = await import('../phone-prefs-relay-client.js');

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
type PrefsEvent = Extract<DirectoryToMachineFrame, { type: 'prefs-event' }>;
const event = (n: number): PrefsEvent => ({ type: 'prefs-event', id: n.toString(16).padStart(32, '0'), clientId: CLIENT_ID, box: 'AAAA' });

function harness() {
  const sent: MachineToDirectoryFrame[] = [];
  let handler: ((frame: PrefsEvent) => void) | null = null;
  const client = new PhonePrefsRelayClient(
    {
      send: (frame) => {
        sent.push(frame);
        return true;
      },
      on: (type, h) => {
        expect(type).toBe('prefs-event');
        handler = h as (frame: PrefsEvent) => void;
        return () => {
          handler = null;
        };
      },
    },
    {} as never,
  );
  client.start();
  return { client, sent, deliver: (frame: PrefsEvent) => handler?.(frame), subscribed: () => handler !== null };
}

describe('PhonePrefsRelayClient (PAN-5022 D-11)', () => {
  it.each<[string, RelayOutcome]>([
    ['stored', { kind: 'stored' }],
    ['stale', { kind: 'stale' }],
    ['rejected', { kind: 'rejected', reason: 'unknown_sender' }],
  ])('sends one prefs-ack with the frame id and clientId when the outcome is %s', async (_name, outcome) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    applyRelayedPrefs.mockResolvedValueOnce(outcome);
    const { client, sent, deliver } = harness();
    deliver(event(1));
    await client.idle();
    expect(sent).toEqual([{ type: 'prefs-ack', id: event(1).id, clientId: CLIENT_ID }]);
    warn.mockRestore();
  });

  it('sends no frame when the outcome is failed, and logs only the reason and clientId', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    applyRelayedPrefs.mockResolvedValueOnce({ kind: 'failed', reason: 'disk full' });
    const { client, sent, deliver } = harness();
    deliver(event(1));
    await client.idle();
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(CLIENT_ID);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('AAAA');
    warn.mockRestore();
  });

  it('handles two events in arrival order', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    applyRelayedPrefs
      .mockImplementationOnce(async (frame) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push(`done ${(frame as PrefsEvent).id}`);
        return { kind: 'stored' };
      })
      .mockImplementationOnce(async (frame) => {
        order.push(`done ${(frame as PrefsEvent).id}`);
        return { kind: 'stored' };
      });
    const { client, sent, deliver } = harness();
    deliver(event(1));
    deliver(event(2));
    await Promise.resolve();
    release();
    await client.idle();
    expect(order).toEqual([`done ${event(1).id}`, `done ${event(2).id}`]);
    expect(sent.map((f) => (f as { id: string }).id)).toEqual([event(1).id, event(2).id]);
  });

  it('unsubscribes on stop', () => {
    const { client, subscribed } = harness();
    expect(subscribed()).toBe(true);
    client.stop();
    expect(subscribed()).toBe(false);
  });
});
