/**
 * Production PeerHub dependencies for a Shared Sessions timelapse share (PRD PAN-6708 WI-22).
 *
 * A timelapse share is read-only (D14), so the conversation bridge, the submit queue and the
 * terminal are inert: the bridge attaches nothing, the gate and the queue refuse every prompt, the queue
 * reports an idle agent, and the terminal answers `terminal_not_found`. The timelapse source is a
 * `TimelapseBridge` on the share's target id, and the stream label is `Timelapse · <name>` (D22),
 * or the target id when the name cannot be found.
 */
import { parseTimelapseTargetId } from '@overdeck/contracts';
import { RTCPeerConnection } from 'werift';

import type { HubPeerConnection, PeerHubDeps } from './peer-hub.js';
import { productionTimelapseBridgeDeps, TimelapseBridge, type TimelapseBridgeDeps } from './timelapse-bridge.js';

const noop = (): void => undefined;

export function productionTimelapsePeerHubDeps(
  targetId: string,
  bridgeDeps: TimelapseBridgeDeps = productionTimelapseBridgeDeps(),
): PeerHubDeps {
  return {
    createPeerConnection: (config) => new RTCPeerConnection(config) as unknown as HubPeerConnection,
    bridge: { attach: async () => noop, expectAuthor: () => noop, close: noop },
    queue: {
      deliver: async () => {
        throw new Error('timelapse shares take no prompts');
      },
      activity: async () => ({ working: false, lastMessageId: null }),
      now: () => Date.now(),
    },
    terminal: {
      attach: async (sink) => {
        sink.send({ kind: 'unavailable', reason: 'terminal_not_found' });
        return noop;
      },
      close: noop,
    },
    gate: { admit: async () => 'refused', statuses: () => [] },
    timelapse: new TimelapseBridge(targetId, bridgeDeps),
    streamLabel: async () => {
      const target = parseTimelapseTargetId(targetId);
      if (!target) return targetId;
      return bridgeDeps.title(target).catch(() => targetId);
    },
    now: () => Date.now(),
  };
}
