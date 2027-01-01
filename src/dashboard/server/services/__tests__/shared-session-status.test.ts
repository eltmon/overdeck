/**
 * PAN-7885: a prompt from the viewer page to the real gate and back. The viewer's reader, the hub, the door, the gate
 * and its records are real; only the two ends of the WebRTC connection are fakes that hand each other the frames.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoomSnapshot, ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

vi.mock('../approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));
vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<object>()),
  getConversationByName: () => ({ title: 'Fix the login' }),
}));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { approvalGate: gate } = await import('../approval-gate.js');
const { guestPromptGate, sharedSessionDoor } = await import('../shared-session-door.js');
const { PeerHub } = await import('../../sharing/peer-hub.js');
const { WebRtcViewer } = await import('../../../frontend/src/components/chat/sharing/webrtc-viewer.js');
type PromptStatus = import('../../../frontend/src/components/chat/sharing/webrtc-viewer.js').PromptStatus;

const CODE = 'BCDFGHJK';
const PAGE = { kind: 'root-session' } as never;
const scope = { kind: 'conversation' as const, conversationId: 'otter' };
const room = (connected = true): RoomSnapshot => ({
  shortCode: CODE, scope, dataOwner: { githubId: 1, login: 'ed', avatarUrl: 'https://a/1' }, controllerGithubId: 1, hostConnected: true, blocked: [],
  participants: [{ githubId: 7, login: 'mia', avatarUrl: 'https://a/7', state: 'admitted', contributor: true, connected }],
});
const settle = async () => { for (let n = 0; n < 5; n++) await new Promise<void>((resolve) => setImmediate(resolve)); };

const emitter = <T>() => {
  const listeners: Array<(value: T) => void> = [];
  return { subscribe: (listener: (value: T) => void) => void listeners.push(listener), emit: (value: T) => { for (const listener of listeners) listener(value); } };
};

/** Two ends of one data channel. */
function channelPair(label: string) {
  const host = {
    label, readyState: 'connecting', bufferedAmount: 0, onMessage: emitter<string>(), stateChanged: emitter<string>(), bufferedAmountLow: emitter<void>(),
    send: (data: string) => { for (const listener of messages) listener({ data }); }, close: () => undefined,
  };
  const messages: Array<(event: { data: string }) => void> = [];
  const viewer = {
    label, readyState: 'open', close: () => undefined, send: (data: string) => host.onMessage.emit(data),
    addEventListener: (type: string, listener: (event: { data: string }) => void) => { if (type === 'message') messages.push(listener); },
  };
  return { host, viewer };
}

const oldHome = process.env.OVERDECK_HOME;
let home: string;
let hub: InstanceType<typeof PeerHub>;
let delivered: string[];
/** The status that the conversation answers a delivery with. */
let answers: number[];
let seen: PromptStatus[];
let pairs: Array<ReturnType<typeof channelPair>>;
let unregister: () => void;

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7885-status-'));
  process.env.OVERDECK_HOME = home;
  delivered = [];
  answers = [];
  hub = newHub();
  unregister = gate.register(sharedSessionDoor(() => hub));
});

afterEach(async () => {
  await gate.idle();
  hub.close();
  unregister();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

function newHub() {
  return new PeerHub({ shortCode: CODE, scope, sendFrame: () => true }, {
    createPeerConnection: () => {
      pairs = [];
      return {
        createDataChannel: (label: string) => {
          const pair = channelPair(label);
          pairs.push(pair);
          return pair.host;
        },
        createOffer: async () => ({ type: 'offer', sdp: 'offer' }), setLocalDescription: async () => undefined, setRemoteDescription: async () => undefined,
        addIceCandidate: async () => undefined, localDescription: { sdp: 'offer' }, onIceCandidate: emitter(), connectionStateChange: emitter(), close: async () => undefined,
      } as never;
    },
    bridge: { attach: async () => () => undefined, expectAuthor: () => () => undefined, close: () => undefined },
    gate: guestPromptGate(CODE, 'otter'),
    queue: { deliver: async (text) => { delivered.push(text); return { status: answers.shift() ?? 200, body: {} }; }, activity: async () => ({ working: false, lastMessageId: null }), now: () => Date.now() },
    terminal: { attach: async () => () => undefined, close: () => undefined },
    streamLabel: async () => 'Fix the login', now: () => Date.now(),
  });
}

/** A viewer page that opens the share: the offer of the hub, then the hello on both sides. */
async function openPage() {
  seen = [];
  hub.admit(7);
  hub.onSnapshot(room());
  await settle();
  hub.onIceServers([]);
  await settle();
  let dataChannel: (event: { channel: unknown }) => void = () => undefined;
  class Peer {
    connectionState = 'connected';
    addEventListener(type: string, listener: never) { if (type === 'datachannel') dataChannel = listener; }
    async setRemoteDescription() {}
    async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
    async setLocalDescription() {}
    async addIceCandidate() {}
    close() {}
  }
  const viewer = new WebRtcViewer({ RTCPeerConnection: Peer as never, sendSignal: async () => undefined, fetchIceServers: async () => [] }, {
    onMessages: () => undefined, onPresence: () => undefined, onPhase: () => undefined, onNotice: () => undefined, onTerminal: () => undefined,
    onPromptStatus: (status) => seen.push(status),
  });
  viewer.onSignal({ sdp: { type: 'offer', sdp: 'offer' } });
  await settle();
  for (const { viewer: channel } of pairs) dataChannel({ channel });
  for (const { host } of pairs) {
    host.readyState = 'open';
    host.stateChanged.emit('open');
  }
  await settle();
  return viewer;
}

it('a held prompt arrives in the viewer as waiting, and after the yes the same prompt as approved', async () => {
  const viewer = await openPage();
  expect(viewer.submit('c1', 'Run the tests')).toBe(true);
  await settle();
  const waits = { clientId: 'c1', state: 'waits', text: "Your message waits for ed's approval. No model has read it.", excerpt: 'Run the tests' };
  expect(seen).toEqual([waits]);
  expect(delivered).toEqual([]);

  // A restart of the host: a new hub, which knows nothing, and a new connection.
  hub.close();
  hub = newHub();
  await openPage();
  expect(seen).toEqual([waits]);

  const [entry] = ((await gate.list(PAGE)).body as ToApproveFeed).entries;
  expect((await gate.approve(PAGE, entry?.id ?? '', { revision: entry?.revision })).status).toBe(200);
  await gate.idle();
  const approved = { ...waits, state: 'approved', text: 'Ed approved your message. Overdeck works on it now.' };
  expect(seen).toEqual([waits, approved]);
  await eventually(() => expect(delivered).toEqual(['Run the tests']));

  hub.onSnapshot(room(false));
  await openPage();
  expect(seen).toEqual([approved]);
});

const NOT_TAKEN = 'The prompt was not delivered, because the conversation did not take it.';

/** By its text: two prompts of one millisecond have no order in the list. */
const approve = async (text: string) => {
  const entry = ((await gate.list(PAGE)).body as ToApproveFeed).entries.find((candidate) => candidate.text === text);
  expect((await gate.approve(PAGE, entry?.id ?? '', { revision: entry?.revision })).status).toBe(200);
  await gate.idle();
};

it('a contributor who was away reads after the reconnect that the prompt was not delivered (PAN-8439)', async () => {
  const viewer = await openPage();
  viewer.submit('c1', 'Run the tests');
  await settle();
  viewer.submit('c2', 'Then lint');
  await settle();
  hub.onSnapshot(room(false));
  answers = [400];
  await approve('Run the tests');
  await approve('Then lint');
  await eventually(() => expect(delivered).toEqual(['Run the tests', 'Then lint']));

  await openPage();
  expect(seen).toEqual([{ clientId: 'c1', state: 'ended', text: NOT_TAKEN, excerpt: 'Run the tests' }]);
});

it('a connected controller reads that the approved prompt was not delivered (PAN-8439)', async () => {
  const viewer = await openPage();
  hub.appoint(7);
  hub.onSnapshot({ ...room(), controllerGithubId: 7 });
  expect(viewer.controllerSend('c1', 'Run the tests')).toBe(true);
  await settle();
  seen.length = 0;
  answers = [500];
  await approve('Run the tests');
  await eventually(() => expect(seen.map(({ state }) => state)).toEqual(['approved', 'ended']));
  expect(seen.at(-1)).toEqual({ clientId: 'c1', state: 'ended', text: 'The prompt may not have reached the agent, because its delivery broke off.', excerpt: 'Run the tests' });
});
