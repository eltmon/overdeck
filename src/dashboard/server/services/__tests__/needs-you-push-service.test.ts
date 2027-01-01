import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { phoneIssueSheetPath } from '@overdeck/contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const preview = vi.hoisted(() => ({ on: false }));
vi.mock('../agent-enrichment-service.js', () => ({ pollEnrichmentNow: vi.fn() }));
vi.mock('../needs-you-feed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../needs-you-feed.js')>()),
  invalidateConversationsPendingInputShared: vi.fn(),
}));
vi.mock('../../../../lib/config-yaml.js', async () => {
  const { defaultPushConfig } = await import('../../../../lib/config-yaml/push-config.js');
  return { loadConfigSync: () => ({ config: { push: { ...defaultPushConfig(), includePreview: preview.on } } }) };
});

const { pollEnrichmentNow } = await import('../agent-enrichment-service.js');
const { invalidateConversationsPendingInputShared } = await import('../needs-you-feed.js');
const {
  getPushHistoryView,
  pushToApprove,
  startNeedsYouPushService,
  stopNeedsYouPushService,
  wakeNeedsYouPush,
} = await import('../needs-you-push-service.js');

import type { MachineToDirectoryFrame, ToApproveEntry } from '@overdeck/contracts';
import type { MachineKeyPair } from '../../../../lib/anywhere/machine-key.js';
import { openSealed } from '../../../../lib/anywhere/sealed-box.js';
import { claimAgentQuestion, endAgentQuestion, insertAgentQuestion, insertCodexQuestion, markAgentQuestionReceived } from '../../../../lib/overdeck/agent-question-records.js';
import { archiveConversation, createConversation } from '../../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createNativePushProvider, type PushDirectoryPort } from '../../../../lib/push/native-provider.js';
import { noteOperatorAnswer, resetOperatorAnswers } from '../../../../lib/push/operator-answers.js';
import { createPushHistory, getPushHistory, type PushHistory } from '../../../../lib/push/push-history.js';
import type { NeedsYouNotification, PushProvider } from '../../../../lib/push/types.js';
import type { StoredEvent } from '../../event-store.js';

type Subscriber = (event: StoredEvent) => void;

function fakeStore() {
  const subscribers: Subscriber[] = [];
  const unsubscribe = vi.fn();
  return {
    subscribers,
    unsubscribe,
    store: {
      subscribe: (fn: Subscriber) => {
        subscribers.push(fn);
        return unsubscribe;
      },
    },
    emit(event: { type: string; timestamp?: string; payload: unknown; sequence?: number }) {
      for (const fn of subscribers) fn({ sequence: 1, timestamp: new Date().toISOString(), ...event } as unknown as StoredEvent);
    },
  };
}

function fakeProvider(hasTargets: boolean): PushProvider & { sent: NeedsYouNotification[] } {
  const sent: NeedsYouNotification[] = [];
  return {
    name: 'fake',
    sent,
    hasTargets: async () => hasTargets,
    send: async (n) => {
      sent.push(n);
      return [{ target: 'fake:1', ok: true }];
    },
  };
}

function feedWithQuestion() {
  return vi.fn(async () => ({
    body: [{
      name: 'my-conv',
      title: 'My conversation',
      pendingAskUserQuestion: { toolUseId: 'toolu_feed', askedAt: new Date().toISOString(), questions: [{ question: 'Q?' }] },
    }],
  }));
}

const sodium = createRequire(import.meta.url)('sodium-native') as {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
};

function seededKeyPair(fill: number): MachineKeyPair {
  const publicKey = Buffer.alloc(32);
  const secretKey = Buffer.alloc(32);
  sodium.crypto_box_seed_keypair(publicKey, secretKey, Buffer.alloc(32, fill));
  return { publicKey, secretKey };
}

// The service awaits the history load before its first scan; load the shared
// singleton (temp OVERDECK_HOME) up front so fake-timer scans never wait on file I/O.
beforeAll(async () => {
  await getPushHistory().ready();
});

describe('needs-you push service (PAN-2354)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(pollEnrichmentNow).mockClear();
  });

  afterEach(() => {
    stopNeedsYouPushService();
    vi.useRealTimers();
  });

  it('never reads the conversation feed without push targets', async () => {
    const feed = feedWithQuestion();
    startNeedsYouPushService({ readConversationFeed: feed, store: fakeStore().store, providers: [fakeProvider(false)] });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(feed).not.toHaveBeenCalled();
  });

  it('sends a fresh conversation question within one 5 s scan', async () => {
    const provider = fakeProvider(true);
    startNeedsYouPushService({ readConversationFeed: feedWithQuestion(), store: fakeStore().store, providers: [provider] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]).toMatchObject({ kind: 'question', tag: 'auq:toolu_feed', url: '/m?subject=my-conv' });
  });

  it('sends after a 500 ms wake, well before the 5 s interval', async () => {
    const provider = fakeProvider(true);
    startNeedsYouPushService({ readConversationFeed: feedWithQuestion(), store: fakeStore().store, providers: [provider] });
    wakeNeedsYouPush('auq');
    await vi.advanceTimersByTimeAsync(499);
    expect(provider.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.sent).toHaveLength(1);
    expect(pollEnrichmentNow).toHaveBeenCalledTimes(1);
  });

  it('drops the shared conversation read before a wake scan (PAN-6440)', async () => {
    const feed = feedWithQuestion();
    startNeedsYouPushService({ readConversationFeed: feed, store: fakeStore().store, providers: [fakeProvider(true)] });
    vi.mocked(invalidateConversationsPendingInputShared).mockClear();
    feed.mockClear();
    wakeNeedsYouPush('auq');
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidateConversationsPendingInputShared).toHaveBeenCalledTimes(1);
    expect(feed).toHaveBeenCalled();
    expect(vi.mocked(invalidateConversationsPendingInputShared).mock.invocationCallOrder[0]!)
      .toBeLessThan(feed.mock.invocationCallOrder[0]!);
  });

  it('wakes on a waiting conversation.permission_changed event', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({ readConversationFeed: feedWithQuestion(), store: events.store, providers: [provider] });
    events.emit({ type: 'conversation.permission_changed', payload: { conversationName: 'my-conv', waiting: true } });
    await vi.advanceTimersByTimeAsync(500);
    expect(provider.sent).toHaveLength(1);
  });

  it('sends a failed notification for a pipeline.journal merge.failed event', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({ readConversationFeed: vi.fn(async () => ({ body: [] })), store: events.store, providers: [provider] });
    events.emit({
      type: 'pipeline.journal',
      payload: { issueId: 'PAN-7', entry: { type: 'merge.failed', issueId: 'PAN-7', at: '2026-11-01T00:00:00.000Z' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent).toEqual([expect.objectContaining({
      kind: 'failed',
      body: 'Merge failed.',
      // PAN-5219: issue edges now open the phone issue sheet, not /m.
      url: phoneIssueSheetPath('PAN-7', { kind: 'merge.failed', at: '2026-11-01T00:00:00.000Z' }),
    })]);
  });

  it('sends a merge.failed title with the issue title, keeping it out of the public title (PAN-6118)', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({
      readConversationFeed: vi.fn(async () => ({ body: [] })),
      store: events.store,
      providers: [provider],
      issueTitle: () => 'Browser stream protocol',
    });
    events.emit({
      type: 'pipeline.journal',
      payload: { issueId: 'PAN-7', entry: { type: 'merge.failed', issueId: 'PAN-7', at: '2026-11-01T00:00:00.000Z' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]!.title).toContain('Browser stream protocol');
    expect(provider.sent[0]!.publicTitle).not.toContain('Browser stream protocol');
  });

  // PAN-5074: a planning agent stopped by finalize must not push "stopped responding".
  it('sends no failed push for agent.heartbeat_dead when the stop was recorded before it', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    const stopRecordedBefore = vi.fn((agentId: string) => agentId === 'planning-pan-9');
    startNeedsYouPushService({ readConversationFeed: vi.fn(async () => ({ body: [] })), store: events.store, providers: [provider], stopRecordedBefore });
    events.emit({ type: 'agent.heartbeat_dead', sequence: 42, payload: { agentId: 'planning-pan-9', issueId: 'PAN-9' } });
    events.emit({ type: 'agent.heartbeat_dead', sequence: 43, payload: { agentId: 'agent-pan-9', issueId: 'PAN-9' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopRecordedBefore).toHaveBeenCalledWith('planning-pan-9', 42);
    expect(stopRecordedBefore).toHaveBeenCalledWith('agent-pan-9', 43);
    expect(provider.sent).toEqual([expect.objectContaining({ kind: 'failed', body: 'The agent stopped responding.', tag: expect.stringContaining('dead:agent-pan-9:') })]);
  });

  it('sends a question from an agent.enrichment_changed event', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({ readConversationFeed: vi.fn(async () => ({ body: [] })), store: events.store, providers: [provider] });
    events.emit({
      type: 'agent.enrichment_changed',
      payload: { agentId: 'agent-pan-8', issueId: 'PAN-8', pendingAskUserQuestion: { toolUseId: 'toolu_a', askedAt: new Date().toISOString(), questions: [] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent).toEqual([expect.objectContaining({ kind: 'question', url: '/m?subject=agent-pan-8' })]);
  });

  it('stops: unsubscribes and reads the feed no more', async () => {
    const feed = feedWithQuestion();
    const events = fakeStore();
    startNeedsYouPushService({ readConversationFeed: feed, store: events.store, providers: [fakeProvider(true)] });
    await vi.advanceTimersByTimeAsync(5_000);
    const calls = feed.mock.calls.length;
    stopNeedsYouPushService();
    expect(events.unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(feed.mock.calls.length).toBe(calls);
  });

  it('seals one push frame per phone for a needs-you event (PAN-4843 AC-9)', async () => {
    const phones = [
      { clientId: 'aaaaaaaa-0000-4000-8000-000000000001', keys: seededKeyPair(0x11) },
      { clientId: 'bbbbbbbb-0000-4000-8000-000000000002', keys: seededKeyPair(0x22) },
    ];
    const frames: Array<Extract<MachineToDirectoryFrame, { type: 'push' }>> = [];
    const handlers = new Set<Parameters<PushDirectoryPort['on']>[1]>();
    const port: PushDirectoryPort = {
      isOnline: () => true,
      on: (_type, handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      send: (frame) => {
        if (frame.type !== 'push') return true;
        frames.push(frame);
        for (const handler of [...handlers]) handler({ type: 'push-result', requestId: frame.requestId, ok: true });
        return true;
      },
    };
    const provider = createNativePushProvider({
      directory: () => port,
      listPhones: () => phones.map(({ clientId, keys }) => ({ clientId, pushKey: keys.publicKey.toString('hex') })),
      environmentId: async () => 'env-1',
      readPreferences: async () => new Map(),
    });
    const events = fakeStore();
    startNeedsYouPushService({ readConversationFeed: vi.fn(async () => ({ body: [] })), store: events.store, providers: [provider] });
    events.emit({
      type: 'agent.enrichment_changed',
      payload: { agentId: 'agent-pan-9', issueId: 'PAN-9', pendingAskUserQuestion: { toolUseId: 'toolu_n', askedAt: new Date().toISOString(), questions: [] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(frames.map((frame) => frame.to)).toEqual(phones.map((phone) => phone.clientId));
    frames.forEach((frame, index) => {
      const opened = openSealed(Buffer.from(frame.sealed, 'base64'), (phones[index] as (typeof phones)[number]).keys);
      expect(JSON.parse(opened?.toString('utf8') ?? 'null')).toMatchObject({ v: 1, machine: 'env-1', kind: 'question' });
    });
  });
});

describe('needs-you push service pause (PAN-6264)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(pollEnrichmentNow).mockClear();
  });

  afterEach(() => {
    stopNeedsYouPushService();
    vi.useRealTimers();
  });

  it('sends nothing for a new question or a finished edge while isPaused is true', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({
      readConversationFeed: vi.fn(async () => ({ body: [] })),
      store: events.store,
      providers: [provider],
      isPaused: () => true,
    });
    events.emit({
      type: 'agent.enrichment_changed',
      payload: { agentId: 'agent-pan-8', issueId: 'PAN-8', pendingAskUserQuestion: { toolUseId: 'toolu_a', askedAt: new Date().toISOString(), questions: [] } },
    });
    events.emit({
      type: 'pipeline.journal',
      payload: { issueId: 'PAN-7', entry: { type: 'verification.started', issueId: 'PAN-7', at: '2026-11-01T00:00:00.000Z' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent).toHaveLength(0);
  });

  it('sends as usual with a fresh service whose isPaused is false', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({
      readConversationFeed: vi.fn(async () => ({ body: [] })),
      store: events.store,
      providers: [provider],
      isPaused: () => false,
    });
    events.emit({
      type: 'agent.enrichment_changed',
      payload: { agentId: 'agent-pan-8', issueId: 'PAN-8', pendingAskUserQuestion: { toolUseId: 'toolu_a', askedAt: new Date().toISOString(), questions: [] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent).toHaveLength(1);
  });
});

describe('needs-you push service history (PAN-5111)', () => {
  const START = Date.parse('2026-11-10T12:00:00.000Z');
  let dir: string;
  let history: PushHistory;

  function question(askedAt: string) {
    return { name: 'my-conv', title: 'My conversation', pendingAskUserQuestion: { toolUseId: 'toolu_h', askedAt, questions: [{ question: 'Q?' }] } };
  }

  function mutableFeed(initial: unknown[]) {
    const feed = { rows: initial, read: vi.fn(async () => ({ body: feed.rows })) };
    return feed;
  }

  function switchableProvider(): PushProvider & { sent: NeedsYouNotification[]; targets: boolean } {
    const provider = {
      name: 'fake',
      sent: [] as NeedsYouNotification[],
      targets: true,
      hasTargets: async () => provider.targets,
      send: async (n: NeedsYouNotification) => {
        provider.sent.push(n);
        return [{ target: 'fake:1', ok: true as const }];
      },
    };
    return provider;
  }

  async function freshHistory(): Promise<PushHistory> {
    const h = createPushHistory({ dir });
    await h.ready();
    return h;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    resetOperatorAnswers();
    dir = await mkdtemp(join(tmpdir(), 'push-service-history-'));
    history = await freshHistory();
  });

  afterEach(async () => {
    stopNeedsYouPushService();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  it('shows a delivered question open, then answered-or-withdrawn once it leaves and the service is warm', async () => {
    const feed = mutableFeed([question(new Date(START).toISOString())]);
    startNeedsYouPushService({ readConversationFeed: feed.read, store: fakeStore().store, providers: [switchableProvider()], history });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await getPushHistoryView()).map((e) => [e.key, e.subject, e.state])).toEqual([['auq:toolu_h', 'conv:my-conv', 'open']]);

    feed.rows = [];
    await vi.advanceTimersByTimeAsync(60_000);
    const [entry] = await getPushHistoryView();
    expect(entry!.resolution?.outcome).toBe('resolved-without-answer');
    expect(entry!.state).toBe('resolved-without-answer');
  });

  it('shows answered when the operator answered through Overdeck before the question left', async () => {
    const feed = mutableFeed([question(new Date(START).toISOString())]);
    startNeedsYouPushService({ readConversationFeed: feed.read, store: fakeStore().store, providers: [switchableProvider()], history });
    await vi.advanceTimersByTimeAsync(5_000);
    noteOperatorAnswer('auq:toolu_h');
    feed.rows = [];
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual(['answered']);
  });

  it('keeps recording departures without a push target, and pushes nothing new', async () => {
    const provider = switchableProvider();
    const feed = mutableFeed([question(new Date(START).toISOString())]);
    startNeedsYouPushService({ readConversationFeed: feed.read, store: fakeStore().store, providers: [provider], history });
    await vi.advanceTimersByTimeAsync(5_000);

    provider.targets = false;
    feed.rows = [{ name: 'my-conv', title: 'My conversation', pendingAskUserQuestion: { toolUseId: 'toolu_new', askedAt: new Date().toISOString(), questions: [] } }];
    await vi.advanceTimersByTimeAsync(20_000);

    expect(provider.sent.map((n) => n.tag)).toEqual(['auq:toolu_h']);
    const entries = await history.recent();
    expect(entries.map((e) => [e.key, e.resolution?.outcome ?? null])).toEqual([['auq:toolu_h', 'resolved-without-answer']]);
  });

  it('keeps a tracked question when the feed read fails (PAN-6440)', async () => {
    const feed = mutableFeed([question(new Date(START).toISOString())]);
    const read = vi.fn(async (): Promise<{ body: unknown; status?: number }> => ({ body: feed.rows }));
    startNeedsYouPushService({ readConversationFeed: read, store: fakeStore().store, providers: [switchableProvider()], history });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual(['open']);

    read.mockImplementation(async () => ({ body: [], status: 500 }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual(['open']);
  });

  it('re-adopts an open entry after a restart instead of calling it withdrawn', async () => {
    const askedAt = new Date(START).toISOString();
    const feed = mutableFeed([question(askedAt)]);
    startNeedsYouPushService({ readConversationFeed: feed.read, store: fakeStore().store, providers: [switchableProvider()], history });
    await vi.advanceTimersByTimeAsync(5_000);
    await history.flush();
    const [pushed] = await history.recent();
    stopNeedsYouPushService();

    // Restart well after the question was asked, so the still-pending item is primed.
    await vi.advanceTimersByTimeAsync(120_000);
    const restarted = await freshHistory();
    const provider = switchableProvider();
    startNeedsYouPushService({ readConversationFeed: feed.read, store: fakeStore().store, providers: [provider], history: restarted });
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual([null]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual(['open']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await getPushHistoryView()).map((e) => e.state)).toEqual(['open']);
    expect(provider.sent).toHaveLength(0);

    feed.rows = [];
    await vi.advanceTimersByTimeAsync(20_000);
    const [entry] = await restarted.recent();
    expect(entry!.id).toBe(pushed!.id);
    expect(entry!.resolution?.outcome).toBe('resolved-without-answer');
  });
});

describe('a question from Codex\'s own tool (PAN-8359)', () => {
  const NOW = Date.parse('2026-12-31T10:00:00.000Z');
  let dir: string;
  let oldHome: string | undefined;
  let history: PushHistory;
  let provider: ReturnType<typeof fakeProvider>;
  let feed: () => Promise<{ body: unknown; status?: number }>;

  const ID = 'q-0c0de001';
  const asker = { askerKind: 'conversation', askerId: 'colors', issueId: null, recommended: 0 } as const;
  const ask = (id = ID, title = 'Which color?') => insertCodexQuestion({ ...asker, id, title, options: ['Red', 'Blue'], createdAtMs: Date.now() });
  const states = async () => (await getPushHistoryView()).map((entry) => entry.state);

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetOperatorAnswers();
    preview.on = true;
    dir = await mkdtemp(join(tmpdir(), 'push-codex-question-'));
    oldHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = dir;
    closeOverdeckDatabase();
    createConversation({ name: 'colors', tmuxSession: 'conv-colors', cwd: '/w', title: 'Colors of the page' });
    history = createPushHistory({ dir });
    await history.ready();
    provider = fakeProvider(true);
    feed = async () => ({ body: [] });
    startNeedsYouPushService({ readConversationFeed: () => feed(), store: fakeStore().store, providers: [provider], history });
  });
  afterEach(async () => {
    stopNeedsYouPushService();
    preview.on = false;
    vi.useRealTimers();
    closeOverdeckDatabase();
    if (oldHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  });

  it('notifies once, with its title, and opens its card', async () => {
    ask();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(provider.sent).toEqual([expect.objectContaining({
      kind: 'question', category: 'question', tag: `auq:${ID}`, title: 'Question · Colors of the page', body: 'Which color?', url: `/m?subject=${ID}`,
    })]);
    expect(await states()).toEqual(['open']);
  });

  it('says nothing about a question from pan ask', async () => {
    insertAgentQuestion({ ...asker, id: ID, title: 'Mine?', context: 'c', choices: [], recommended: null, careful: false, link: null, allowFreeAnswer: true, createdAtMs: NOW });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(provider.sent).toEqual([]);
  });

  it('records an answer as answered, also when starting the conversation again takes a minute', async () => {
    ask();
    await vi.advanceTimersByTimeAsync(5_000);
    claimAgentQuestion(ID, 'Blue', Date.now());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await states()).toEqual(['open']);
    noteOperatorAnswer(`auq:${ID}`);
    markAgentQuestionReceived(ID, Date.now());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await states()).toEqual(['answered']);
    expect(provider.sent).toHaveLength(1);
  });

  it('records a dismissed one as resolved without an answer', async () => {
    ask();
    await vi.advanceTimersByTimeAsync(5_000);
    endAgentQuestion(ID, 'dismissed', Date.now());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await states()).toEqual(['resolved-without-answer']);
  });

  it.each([
    ['answers with an error', async () => ({ body: [], status: 500 })],
    ['fails', async () => { throw new Error('no feed'); }],
  ])('still notifies when the conversation feed %s', async (_name, broken) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    feed = broken;
    ask();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.sent).toHaveLength(1);
    vi.mocked(console.warn).mockRestore();
  });

  it('stays quiet while its conversation is archived', async () => {
    archiveConversation('colors');
    ask();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.sent).toEqual([]);
  });
});

describe('the notification of "To approve" (PAN-7881)', () => {
  const NOW = Date.parse('2026-12-29T10:00:00.000Z');
  let dir: string;
  let history: PushHistory;
  let provider: ReturnType<typeof fakeProvider>;

  const waiting = (over: Partial<ToApproveEntry> = {}): ToApproveEntry => ({
    id: 'm-1', kind: 'message', service: 'google-chat', status: 'waiting', revision: 2, writerId: 'users/2', writerName: 'Mia', placeLabel: 'Launch room', text: 'fix the login page',
    quoted: null, thread: null, files: 0, repeats: 1, arrivedAt: new Date(NOW).toISOString(), answerFirst: false, answers: null, lastError: null,
    target: { issueId: 'OPS-7', conversation: null, projectKey: null, projects: [], issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null },
    ...over,
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetOperatorAnswers();
    preview.on = false;
    dir = await mkdtemp(join(tmpdir(), 'push-to-approve-'));
    history = createPushHistory({ dir });
    await history.ready();
    provider = fakeProvider(true);
    startNeedsYouPushService({ readConversationFeed: async () => ({ body: [] }), store: fakeStore().store, providers: [provider], history });
  });
  afterEach(async () => {
    stopNeedsYouPushService();
    preview.on = false;
    vi.useRealTimers();
    await history.flush(); // a write that is still queued makes the folder again while it is removed
    await rm(dir, { recursive: true, force: true });
  });

  it('comes once per entry, names nobody, and opens the entry', async () => {
    pushToApprove([waiting()]);
    pushToApprove([waiting({ revision: 3, repeats: 2 })]);
    expect(provider.sent).toEqual([expect.objectContaining({
      kind: 'approval', category: 'permission', title: 'Approval · a message', publicTitle: 'Approval · a message', body: 'A message waits for your approval.',
      url: '/m?tab=to-approve&entry=m-1', approve: 'read',
    })]);
    pushToApprove([waiting(), waiting({ id: 'm-2', kind: 'answer' })]);
    expect(provider.sent.map(({ title }) => title)).toEqual(['Approval · a message', 'Approval · an answer']);
  });

  it('can be approved in place only when it shows everything that is approved', () => {
    preview.on = true;
    const thread = { messages: [{ user: 'Tom', text: 'before', fromBot: false }], more: false };
    const target = { ...waiting().target, projects: [{ key: 'a', name: 'A' }] };
    pushToApprove([
      waiting(), waiting({ id: 'long', text: 'x'.repeat(141) }), waiting({ id: 'quote', quoted: 'q' }), waiting({ id: 'thread', thread }), waiting({ id: 'project', target }), waiting({ id: 'files', files: 1 }),
    ]);
    expect(provider.sent[0]).toMatchObject({ body: 'Mia, Google Chat, Launch room: fix the login page', approve: { id: 'm-1', revision: 2 } });
    expect(provider.sent.slice(1).map(({ approve }) => approve)).toEqual(['read', 'read', 'read', 'read', 'read']);
  });

  it('is answered in the history when the owner decided on another device, without a text or a name', async () => {
    preview.on = true;
    pushToApprove([waiting()]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await getPushHistoryView())[0]).toMatchObject({ key: 'msg:m-1', subject: 'to-approve', state: 'open' });
    noteOperatorAnswer('msg:m-1');
    pushToApprove([]);
    await vi.advanceTimersByTimeAsync(11_000);
    const view = await getPushHistoryView();
    expect(view[0]!.state).toBe('answered');
    expect(JSON.stringify(view)).not.toMatch(/Mia|login page|Launch room/);
  });

  it('gives the phone app and ntfy no button', async () => {
    preview.on = true;
    pushToApprove([waiting()]);
    const { buildPhonePushPayload } = await import('../../../../lib/push/native-provider.js');
    expect(buildPhonePushPayload(provider.sent[0]!, 'machine-1')).toEqual({
      v: 1, machine: 'machine-1', kind: 'approval', title: 'Approval · a message', body: 'Mia, Google Chat, Launch room: fix the login page',
      url: '/m?tab=to-approve&entry=m-1', tag: 'msg:m-1', issueId: null, ts: new Date(NOW).toISOString(),
    });
  });

  it('names the time of a countdown on the phone and in ntfy, without a button, and tells of a try that failed (PAN-8246)', async () => {
    const counting = { rule: { id: 'p-1', seconds: 30 }, countdown: { endsAt: new Date(NOW + 30_000).toISOString(), seconds: 30 }, stopped: null } as const;
    pushToApprove([waiting()]);
    pushToApprove([waiting({ automatic: counting })]);
    expect(provider.sent.map(({ tag }) => tag)).toEqual(['msg:m-1', 'msg:m-1']);
    const { buildPhonePushPayload } = await import('../../../../lib/push/native-provider.js');
    expect(buildPhonePushPayload(provider.sent[1]!, 'machine-1')).toEqual({
      v: 1, machine: 'machine-1', kind: 'approval', title: 'Approval · a message', body: 'A message goes on in 30 seconds unless you stop it.',
      url: '/m?tab=to-approve&entry=m-1', tag: 'msg:m-1', issueId: null, ts: new Date(NOW).toISOString(),
    });
    // All that ntfy sends.
    expect(provider.sent[1]!.publicTitle).toBe('Approval · a message goes on in 30 seconds');

    pushToApprove([waiting({ status: 'sending', automatic: { ...counting, countdown: null } })]);
    const failed = waiting({ lastError: 'Not sent: the project is gone.', automatic: { ...counting, countdown: null, stopped: 'failed' } });
    pushToApprove([failed]);
    pushToApprove([failed]);
    expect(provider.sent.slice(2).map(({ body }) => body)).toEqual(['A message did not go on. It waits for your approval.']);
    pushToApprove([]);
    await vi.advanceTimersByTimeAsync(11_000);
    const view = await getPushHistoryView();
    expect(view).toHaveLength(3);
    expect(view.filter(({ state }) => state === 'answered')).toEqual([]);
    expect(JSON.stringify(view)).not.toMatch(/Mia|login page|Launch room|the project is gone/);
  });

  it('a countdown of an answer notifies again, and so does one that did not go out (PAN-8410)', () => {
    const rule = { id: 'o-1', seconds: 30 };
    const answer = { kind: 'answer', files: 1, outgoing: { person: { id: 'users/2', name: 'Mia' }, waits: null } } as const;
    const counting = { rule, countdown: { endsAt: new Date(NOW + 30_000).toISOString(), seconds: 30 }, stopped: null } as const;
    pushToApprove([waiting({ ...answer, automatic: { rule: null, countdown: null, stopped: null } })]);
    pushToApprove([waiting({ ...answer, automatic: counting })]);
    pushToApprove([waiting({ ...answer, automatic: counting })]);
    pushToApprove([waiting({ ...answer, lastError: 'Not sent: budget.csv changed.', automatic: { rule, countdown: null, stopped: 'failed' } })]);
    expect(provider.sent.map(({ tag, body }) => [tag, body])).toEqual([
      ['msg:m-1', 'An answer waits for your approval.'],
      ['msg:m-1', 'An answer goes out in 30 seconds unless you stop it.'],
      ['msg:m-1', 'An answer did not go out. It waits for your approval.'],
    ]);
  });
});

describe('needs-you push routing to a task owner (PAN-6520 D-7a)', () => {
  const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(pollEnrichmentNow).mockClear();
  });

  afterEach(() => {
    stopNeedsYouPushService();
    vi.useRealTimers();
  });

  function questionAndPlan(issueId: string) {
    const askedAt = new Date().toISOString();
    return {
      type: 'agent.enrichment_changed',
      payload: {
        agentId: `agent-${issueId.toLowerCase()}`,
        issueId,
        pendingAskUserQuestion: { toolUseId: `toolu_${issueId}`, askedAt, questions: [] },
        pendingProposedPlan: { toolUseId: `plan_${issueId}`, askedAt, plan: 'Do it' },
      },
    };
  }

  async function sentKinds(routedToTeammate?: (issueId: string) => boolean, issueId = 'PAN-1'): Promise<string[]> {
    const provider = fakeProvider(true);
    const events = fakeStore();
    startNeedsYouPushService({
      readConversationFeed: vi.fn(async () => ({ body: [] })),
      store: events.store,
      providers: [provider],
      isPaused: () => false,
      ...(routedToTeammate ? { routedToTeammate } : {}),
    });
    events.emit(questionAndPlan(issueId));
    await vi.advanceTimersByTimeAsync(0);
    return provider.sent.map((notification) => notification.kind).sort();
  }

  // AC push-routing.ac1
  it('observes the plan item and not the question item of a task routed to a teammate', async () => {
    expect(await sentKinds((issueId) => issueId === 'PAN-1', 'PAN-1')).toEqual(['approval']);
  });

  it('still pushes a Deft escalation on a teammate-owned task, and skips the routing read when no question is routable', async () => {
    const provider = fakeProvider(true);
    const events = fakeStore();
    const routed = vi.fn(() => true);
    startNeedsYouPushService({ readConversationFeed: vi.fn(async () => ({ body: [] })), store: events.store, providers: [provider], isPaused: () => false, routedToTeammate: routed });
    events.emit({
      type: 'agent.enrichment_changed',
      payload: { agentId: 'agent-pan-1', issueId: 'PAN-1', pendingAskUserQuestion: { toolUseId: 'deft-escalation:esc-1', askedAt: new Date().toISOString(), questions: [] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent.map((notification) => notification.kind)).toEqual(['question']);
    expect(routed).not.toHaveBeenCalled();
  });

  // AC push-routing.ac2
  it('observes both items of a task that is not routed', async () => {
    expect(await sentKinds((issueId) => issueId === 'PAN-1', 'PAN-2')).toEqual(['approval', 'question']);
  });

  // AC push-routing.ac3
  it('with the default routing and no shared project, both items are observed as on main', async () => {
    expect(await sentKinds(undefined, 'PAN-3')).toEqual(['approval', 'question']);
  });

  // AC push-routing.ac3
  it('isQuestionRoutedToTeammate answers false for an unknown or inactive owner and true only for an active one', async () => {
    const { isQuestionRoutedToTeammate } = await import('../factory-queue.js');
    let fresh = true;
    let records = [{ id: 'rec-a', memberUserId: USER_A, orgId: 'org-1' }];
    const deps = {
      issueProject: () => 'alpha',
      peekOwnership: () => ({ owner: { kind: 'member' as const, userId: USER_A }, revision: 1, updatedAt: 'now' }),
      agentState: () => null,
      liveMemberRecords: () => records,
      membership: () => ({ effectiveRole: () => (fresh ? { fresh: true as const, linked: true, role: 'editor' as const } : { fresh: false as const }) }),
    } as unknown as Parameters<typeof isQuestionRoutedToTeammate>[1];
    expect(isQuestionRoutedToTeammate('PAN-1', deps)).toBe(true);
    fresh = false;
    expect(isQuestionRoutedToTeammate('PAN-1', deps)).toBe(false);
    fresh = true;
    records = [];
    expect(isQuestionRoutedToTeammate('PAN-1', deps)).toBe(false);
  });
});
