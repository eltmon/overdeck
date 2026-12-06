// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PreviewFrameWindow.test.ts @ c60c07ab2a1
// PAN-6038: frame flow control. The upstream link simulation is kept (its clock is injected,
// so no timers are involved); the first block states the window rules directly.
import { describe, expect, it } from 'vitest';

import { makePreviewFrameWindow } from '../frame-window.js';

describe('makePreviewFrameWindow rules', () => {
  // A probe and a frame acked `latency` and `latency + transfer` ms after `at`.
  const roundTrip = (window: ReturnType<typeof makePreviewFrameWindow>, at: number, latency: number, transfer: number) => {
    window.sent(at, true);
    window.sent(at, false);
    expect(window.acked(at + latency)).toBe('probe');
    expect(window.acked(at + latency + transfer)).toBe('frame');
  };

  const framesAllowed = (window: ReturnType<typeof makePreviewFrameWindow>, now: number) => {
    let count = 0;
    while (window.canSend(now) && count < 20) {
      window.sent(now, false);
      count += 1;
    }
    return count;
  };

  it('keeps one frame in flight before any fast round trip is measured', () => {
    const window = makePreviewFrameWindow();
    expect(window.idle()).toBe(true);
    expect(window.canSend(0)).toBe(true);
    window.sent(0, false);
    expect(window.idle()).toBe(false);
    expect(window.canSend(1)).toBe(false);
    expect(window.fast()).toBe(false);
  });

  it('stays at one frame after a single fast round trip', () => {
    const window = makePreviewFrameWindow();
    roundTrip(window, 0, 50, 5);
    expect(window.fast()).toBe(false);
    expect(framesAllowed(window, 60)).toBe(1);
  });

  it('allows up to six frames after two consecutive fast round trips', () => {
    const window = makePreviewFrameWindow();
    roundTrip(window, 0, 50, 5);
    roundTrip(window, 100, 50, 5);
    expect(window.fast()).toBe(true);
    expect(framesAllowed(window, 200)).toBe(6);
  });

  it('returns to one frame after slow round trips beyond 33 ms plus latency', () => {
    const window = makePreviewFrameWindow();
    roundTrip(window, 0, 50, 5);
    roundTrip(window, 100, 50, 5);
    expect(window.fast()).toBe(true);
    // Frames whose transfer takes 40 ms beyond the 50 ms latency.
    window.sent(200, false);
    expect(window.acked(290)).toBe('frame');
    expect(window.fast()).toBe(true);
    window.sent(300, false);
    expect(window.acked(390)).toBe('frame');
    expect(window.fast()).toBe(false);
    expect(framesAllowed(window, 400)).toBe(1);
  });

  it('forgets a fast measurement after 2000 ms without acks', () => {
    const window = makePreviewFrameWindow();
    roundTrip(window, 0, 50, 5);
    roundTrip(window, 100, 50, 5);
    expect(window.fast()).toBe(true);
    window.sent(200, false);
    expect(window.canSend(2_200)).toBe(false);
    expect(window.fast()).toBe(false);
  });

  it('returns undefined for an ack with nothing in flight', () => {
    expect(makePreviewFrameWindow().acked(0)).toBeUndefined();
  });
});

const FRAME_INTERVAL_MS = 33;

interface Link {
  readonly latencyMs: number;
  readonly transferMs: number;
  /** Every nth ack arrives this much later. */
  readonly lateAck?: { readonly every: number; readonly ms: number };
}

// Offers a frame every 33 ms to a link that takes `transferMs` to carry each one and
// `latencyMs` to return its ack, the way the stream route does: send when the window allows,
// with an empty probe ahead on an idle link, otherwise keep only the newest frame.
const makeLink = (link: Link) => {
  const window = makePreviewFrameWindow();
  const acks: Array<{ readonly at: number; readonly image: boolean }> = [];
  let linkFreeAt = 0;
  let waiting = false;
  let now = 0;
  let sent = 0;
  let acked = 0;
  const write = (probe: boolean) => {
    window.sent(now, probe);
    linkFreeAt = Math.max(linkFreeAt, now) + (probe ? 0 : link.transferMs);
    acked += 1;
    const late = link.lateAck && acked % link.lateAck.every === 0 ? link.lateAck.ms : 0;
    acks.push({
      at: Math.max(acks.at(-1)?.at ?? 0, linkFreeAt + link.latencyMs + late),
      image: !probe,
    });
  };
  const send = () => {
    sent += 1;
    if (window.idle()) write(true);
    write(false);
  };
  const deliverAcks = () => {
    while (acks.length > 0 && acks[0]!.at <= now) {
      acks.shift();
      window.acked(now);
    }
  };
  return {
    // `replyBacklog` is the most images a reply written at any moment would have waited
    // behind; one frame at a time, as before pipelining, makes it 1.
    stream: (ms: number) => {
      const until = now + ms;
      const sentBefore = sent;
      let mostInFlight = 0;
      let replyBacklog = 0;
      for (; now < until; now += 1) {
        deliverAcks();
        if (now % FRAME_INTERVAL_MS === 0) waiting = true;
        if (waiting && window.canSend(now)) {
          waiting = false;
          send();
        }
        mostInFlight = Math.max(mostInFlight, acks.filter((ack) => ack.image).length);
        const serializedAt = linkFreeAt;
        replyBacklog = Math.max(
          replyBacklog,
          serializedAt > now ? Math.ceil((serializedAt - now) / link.transferMs) : 0,
        );
      }
      return { sent: sent - sentBefore, mostInFlight, replyBacklog };
    },
    idle: (ms: number) => {
      waiting = false;
      const until = now + ms;
      for (; now < until || now % FRAME_INTERVAL_MS !== 0; now += 1) deliverAcks();
    },
    change: (next: Link) => {
      link = next;
    },
  };
};

it('a fast link with a long round trip carries every frame instead of one per round trip', () => {
  const link = makeLink({ latencyMs: 200, transferMs: 2 });
  link.stream(1_000);
  // One frame per 202 ms round trip would be 50 frames; the page offers 303.
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it('a slow link carries one frame per round trip, as it did before', () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320 });
  const streamed = link.stream(180_000);
  expect(streamed.mostInFlight).toBe(1);
  expect(streamed.replyBacklog).toBe(1);
  // One every 330 ms round trip from the first millisecond.
  expect(streamed.sent).toBe(546);
  link.idle(10_000);
  expect(link.stream(60_000).mostInFlight).toBe(1);
});

it('a link too slow for every frame gets one at a time, however long its round trip', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 40 });
  expect(link.stream(60_000).mostInFlight).toBe(1);
});

it('a link that gets slower goes back to one frame at a time once its acks say so', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.change({ latencyMs: 80, transferMs: 320 });
  // Frames already sent queue; their late acks end it.
  link.stream(3_000);
  expect(link.stream(120_000).mostInFlight).toBe(1);
});

it('a stalled fast link drains and stays at one frame in flight on a slow link', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.change({ latencyMs: 2_300, transferMs: 500 });
  link.stream(8_000);
  const streamed = link.stream(20_000);
  expect(streamed.mostInFlight).toBe(1);
  expect(streamed.sent).toBeGreaterThan(0);
});

it('a link that gets faster carries every frame again', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 320 });
  link.stream(10_000);
  link.change({ latencyMs: 80, transferMs: 2 });
  link.stream(3_000);
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it('an idle link is measured again before it carries more than one image', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.idle(10_000);
  link.change({ latencyMs: 10, transferMs: 320 });
  // Six frames are offered before the first ack returns after 330 ms.
  expect(link.stream(6 * FRAME_INTERVAL_MS).mostInFlight).toBe(1);
  expect(link.stream(60_000).mostInFlight).toBe(1);
});

it('late acks cost a jittery link a few frames, not its window', () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2, lateAck: { every: 30, ms: 60 } });
  let sent = 0;
  for (let cycle = 0; cycle < 12; cycle += 1) {
    sent += link.stream(5_000).sent;
    link.idle(5_000);
  }
  // 12 bursts of 152 frames are offered; one frame per round trip would be 61 each.
  expect(sent).toBeGreaterThan(12 * 152 * 0.9);
});

it('an empty message acked only with its image does not make a slow link fast', () => {
  const window = makePreviewFrameWindow();
  // A busy viewer answers both at 330 ms, so the frame seems to take no time beyond latency.
  window.sent(0, true);
  window.sent(0, false);
  window.acked(330);
  window.acked(330);
  window.sent(330, true);
  window.sent(330, false);
  expect(window.canSend(363)).toBe(false);
});
