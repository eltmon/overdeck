/**
 * PAN-6146 WI-6: integration events sealed with the Worker's `sealTo` are opened, checked against
 * the install, decoded, claimed in a real ledger file and handed to a counting handler. The installs
 * cache is the real `IntegrationInstalls` on a fake directory that answers `integration-list`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DelegationCapabilities,
  DelegationCommand,
  DelegationEffect,
  DirectoryToMachineFrame,
  IntegrationEventEnvelope,
  IntegrationInstallView,
  MachineToDirectoryFrame,
} from '@overdeck/contracts';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { OPEN_GATE } from '../../../../../tests/helpers/passed.js';
import { testGate } from '../../../../../tests/helpers/test-approval-gate.js';
import { sealTo } from '../../../../../services/connect/src/seal.ts';
import type { MachineKeyPair } from '../../../../lib/anywhere/machine-key.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { networkCall } from '../../../../lib/network/network-call.js';
import type { ApprovalGate, ApprovedMessage, Passed } from '../approval-gate.js';
import { intakeDoor, IntegrationIntake, STALE_AFTER_MS } from '../factory-intake.js';
import { type HandlerDoor, IntegrationHandlerRegistry, type IntegrationHandler, type IntegrationHandlerOutcome } from '../integration-handlers.js';
import { IntegrationInstalls } from '../integration-installs.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import type { IntegrationDirectoryPort } from '../integration-requests.js';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;
const keys: MachineKeyPair = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
sodium.crypto_box_seed_keypair(keys.publicKey, keys.secretKey, Buffer.alloc(32, 23));

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 3_600_000;
const THIS_MACHINE = 'env-this-machine';
const INSTALLER = { id: 'u-installer', name: 'Ingrid Installer' };
const ALLOWED = { id: 'u-allowed', name: 'Alice Allowedname' };
const LATE = { id: 'u-late', name: 'Larry Latecomer' };
const BODY_SECRET = 'Confidential issue title text';

type AnyHandler = (frame: DirectoryToMachineFrame) => void;

class FakeDirectory implements IntegrationDirectoryPort {
  readonly sent: MachineToDirectoryFrame[] = [];
  readonly handlers = new Map<string, Set<AnyHandler>>();
  accountInstalls: IntegrationInstallView[] = [];

  isOnline(): boolean {
    return true;
  }

  send(frame: MachineToDirectoryFrame): boolean {
    this.sent.push(frame);
    if (frame.type === 'integration-list') {
      const installs = this.accountInstalls;
      queueMicrotask(() => this.emit({ type: 'integration-installs', requestId: frame.requestId, installs }));
    }
    return true;
  }

  on<T extends DirectoryToMachineFrame['type']>(type: T, handler: (frame: Extract<DirectoryToMachineFrame, { type: T }>) => void): () => void {
    const set = this.handlers.get(type) ?? new Set<AnyHandler>();
    this.handlers.set(type, set);
    set.add(handler as AnyHandler);
    return () => {
      set.delete(handler as AnyHandler);
    };
  }

  emit(frame: DirectoryToMachineFrame): void {
    for (const handler of [...(this.handlers.get(frame.type) ?? [])]) handler(frame);
  }

  count(type: MachineToDirectoryFrame['type']): number {
    return this.sent.filter((frame) => frame.type === type).length;
  }

  answers(): Array<{ type: string; eventId: string; retryAfterSeconds?: number }> {
    return this.sent
      .filter((frame) => frame.type === 'integration-ack' || frame.type === 'integration-nack')
      .map((frame) => ({ ...(frame as { type: string; eventId: string; retryAfterSeconds?: number }) }));
  }
}

function view(workspaceId: string, environmentId: string, allowlist = [ALLOWED]): IntegrationInstallView {
  return {
    provider: 'linear',
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    environmentId,
    status: 'active',
    installedAt: NOW - 10 * HOUR,
    installer: INSTALLER,
    allowlist,
  };
}

interface EventOptions {
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly actor?: { id: string; name: string };
  readonly deliveryId?: string;
  readonly receivedAt?: number;
}

function createdEnvelope(options: EventOptions = {}): IntegrationEventEnvelope {
  const workspaceId = options.workspaceId ?? 'ws-1';
  const sessionId = options.sessionId ?? 'sess-1';
  const actor = options.actor ?? ALLOWED;
  const body = {
    action: 'created',
    type: 'AgentSessionEvent',
    organizationId: workspaceId,
    agentSession: {
      id: sessionId,
      creatorId: actor.id,
      creator: { id: actor.id, name: actor.name },
      issue: { identifier: 'ENG-42', title: BODY_SECRET, url: 'https://linear.app/acme/issue/ENG-42' },
    },
  };
  return {
    v: 1,
    eventId: options.deliveryId ?? randomUUID(),
    provider: 'linear',
    workspaceId,
    receivedAt: options.receivedAt ?? NOW - 1000,
    kind: 'created',
    sessionId,
    actorId: actor.id,
    body: JSON.stringify(body),
  };
}

function promptedEnvelope(sessionId: string, activityId: string, actor = ALLOWED): IntegrationEventEnvelope {
  const body = {
    action: 'prompted',
    type: 'AgentSessionEvent',
    organizationId: 'ws-1',
    agentSession: { id: sessionId, creatorId: actor.id },
    agentActivity: { id: activityId, userId: actor.id, content: { type: 'prompt', body: BODY_SECRET } },
  };
  return {
    v: 1,
    eventId: randomUUID(),
    provider: 'linear',
    workspaceId: 'ws-1',
    receivedAt: NOW - 1000,
    kind: 'prompted',
    sessionId,
    actorId: actor.id,
    body: JSON.stringify(body),
  };
}

function frameOf(envelope: IntegrationEventEnvelope): Extract<DirectoryToMachineFrame, { type: 'integration-event' }> {
  return {
    type: 'integration-event',
    eventId: envelope.eventId,
    provider: envelope.provider,
    workspaceId: envelope.workspaceId,
    receivedAt: envelope.receivedAt,
    sealed: Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify(envelope)))).toString('base64'),
  };
}

function expectNoPrivateText(lines: readonly string[]): void {
  const text = lines.join('\n');
  for (const secret of [BODY_SECRET, ALLOWED.name, LATE.name, INSTALLER.name, 'agentSession']) expect(text).not.toContain(secret);
}

class CountingHandler implements IntegrationHandler {
  provider: IntegrationHandler['provider'] = 'linear';
  calls = 0;
  readonly actions: string[] = [];
  readonly outcomes: IntegrationHandlerOutcome[] = [];

  constructor(private readonly capabilities: DelegationCapabilities | null = { start: true }) {}

  install(): { capabilities?: DelegationCapabilities } | Promise<{ capabilities?: DelegationCapabilities }> {
    return this.capabilities === null ? {} : { capabilities: this.capabilities };
  }

  async handle(effect: Extract<DelegationEffect, { kind: 'run' }>): Promise<IntegrationHandlerOutcome> {
    this.calls += 1;
    this.actions.push(effect.command.action);
    return this.outcomes.shift() ?? { kind: 'done' };
  }

  waits?: IntegrationHandler['waits'];

  readonly told: string[] = [];
  door: HandlerDoor = {
    written: vi.fn(async (command: DelegationCommand) => ({
      noModel: command.action === 'start' && command.text === 'help', target: { issueId: 'ENG-42', conversation: null, projectKey: null, projects: [] },
      place: { key: 'C1', label: '#dev' }, threadKey: command.sessionId ?? '', text: 'fix it',
    })),
    tell: async (_command: DelegationCommand, text: string): Promise<void> => {
      this.told.push(text);
    },
    current: async () => 'same' as const,
    approved: vi.fn(async (_command: DelegationCommand, _as: ApprovedMessage, _passed: Passed) => ({ ok: true as const })),
  };
}

describe('factory intake', () => {
  let dir: string;
  let directory: FakeDirectory;
  let installs: IntegrationInstalls;
  let registry: IntegrationHandlerRegistry;
  let ledger: IntegrationLedgerStore;
  let intake: IntegrationIntake;
  let logs: string[];
  let gate: Pick<ApprovalGate, 'admit' | 'register'>;

  function startIntake(ledgerPath = join(dir, 'integrations', 'delegation-ledger.json')): void {
    ledger = new IntegrationLedgerStore(() => ledgerPath);
    intake = new IntegrationIntake(directory, {
      keyPair: async () => keys,
      environmentId: async () => THIS_MACHINE,
      installs,
      ledger,
      handlers: registry,
      tokens: null,
      gate,
      now: () => NOW,
      log: (line) => logs.push(line),
    });
    intake.start();
  }

  async function deliver(envelope: IntegrationEventEnvelope): Promise<void> {
    directory.emit(frameOf(envelope));
    await intake.idle();
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6146-intake-'));
    directory = new FakeDirectory();
    directory.accountInstalls = [view('ws-1', THIS_MACHINE), view('ws-2', 'env-other-machine')];
    installs = new IntegrationInstalls(directory);
    installs.start();
    registry = new IntegrationHandlerRegistry();
    logs = [];
    gate = OPEN_GATE;
    startIntake();
  });
  afterEach(async () => {
    intake.stop();
    installs.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('runs the handler of a request as work of its source, also in low-data mode (PAN-7796)', async () => {
    const seen: unknown[] = [];
    class ReadingHandler extends CountingHandler {
      override async handle(effect: Extract<DelegationEffect, { kind: 'run' }>): Promise<IntegrationHandlerOutcome> {
        seen.push([currentGitHubEvent()?.kind, currentGitHubEvent()?.subject], await networkCall({ host: 'api.linear.app' }, async () => 'read'));
        return super.handle(effect);
      }
    }
    registry.register(new ReadingHandler());
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    try {
      await deliver(createdEnvelope());
    } finally {
      resetDataModeForTests();
    }
    expect(seen).toEqual([['issue-write', 'a request from linear'], 'read']);
  });

  it('intake applies the configured behavior', async () => {
    const handler = new CountingHandler();
    registry.register(handler);

    // One provider event: delivered, re-sent after a lost ack (same delivery id), then retried by the
    // Worker with a new delivery id. The handler runs once; all three are acked.
    const first = createdEnvelope({ sessionId: 'sess-once' });
    await deliver(first);
    await deliver(first);
    const retried = createdEnvelope({ sessionId: 'sess-once' });
    await deliver(retried);
    expect(handler.calls).toBe(1);
    expect(directory.answers()).toEqual([
      { type: 'integration-ack', eventId: first.eventId },
      { type: 'integration-ack', eventId: first.eventId },
      { type: 'integration-ack', eventId: retried.eventId },
    ]);

    // An install that targets another machine: acked, never handled.
    const elsewhere = createdEnvelope({ workspaceId: 'ws-2', sessionId: 'sess-elsewhere' });
    await deliver(elsewhere);
    expect(handler.calls).toBe(1);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: elsewhere.eventId });
    expect((await ledger.snapshot()).intakeAudit.map((entry) => entry.code)).toContain('wrong_machine');

    // An actor in neither the cached nor the fresh allowlist: acked, audited actor_not_allowed.
    const stranger = createdEnvelope({ sessionId: 'sess-stranger', actor: { id: 'u-stranger', name: 'Sam Stranger' } });
    await deliver(stranger);
    expect(handler.calls).toBe(1);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: stranger.eventId });
    const strangerAudit = (await ledger.snapshot()).ledger.audit.find((entry) => entry.deliveryId === stranger.eventId);
    expect(strangerAudit).toMatchObject({ outcome: 'rejected', code: 'actor_not_allowed' });

    // An actor added on another machine (no integration-changed for allowlist edits): the cached list
    // lacks them, one fresh integration-list finds them, and the handler runs once.
    directory.accountInstalls = [view('ws-1', THIS_MACHINE, [ALLOWED, LATE]), view('ws-2', 'env-other-machine')];
    const listsBefore = directory.count('integration-list');
    const late = createdEnvelope({ sessionId: 'sess-late', actor: LATE });
    await deliver(late);
    expect(handler.calls).toBe(2);
    expect(directory.count('integration-list')).toBe(listsBefore + 1);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: late.eventId });

    // An event received 25 hours ago is stale: acked, never handled.
    const stale = createdEnvelope({ sessionId: 'sess-stale', receivedAt: NOW - 25 * HOUR });
    expect(NOW - (NOW - 25 * HOUR)).toBeGreaterThan(STALE_AFTER_MS);
    await deliver(stale);
    expect(handler.calls).toBe(2);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: stale.eventId });
    expect((await ledger.snapshot()).intakeAudit.map((entry) => entry.code)).toContain('stale');

    // Logs carry ids and outcome codes only.
    expect(logs.length).toBeGreaterThanOrEqual(7);
    expectNoPrivateText(logs);
    expect(logs.join('\n')).not.toContain('Sam Stranger');
    for (const line of logs) expect(line).toMatch(/^\[integrations\] linear [0-9a-f-]{36} [a-z_ ()-]+$/);
  });

  it('intake preserves state on refusal or retry', async () => {
    // A handler answering retry: nack clamped to 60–3600 s, the redelivery runs again, and after done
    // the ledger audit holds two run entries for the key.
    const handler = new CountingHandler();
    handler.outcomes.push({ kind: 'retry', retryAfterSeconds: 5 });
    const unregister = registry.register(handler);
    const retried = createdEnvelope({ sessionId: 'sess-retry' });
    await deliver(retried);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-nack', eventId: retried.eventId, retryAfterSeconds: 60 });
    await deliver(retried);
    expect(handler.calls).toBe(2);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: retried.eventId });
    const runs = (await ledger.snapshot()).ledger.audit.filter((entry) => entry.deliveryId === retried.eventId && entry.outcome === 'run');
    expect(runs).toHaveLength(2);

    handler.outcomes.push({ kind: 'retry', retryAfterSeconds: 99_999 });
    const long = createdEnvelope({ sessionId: 'sess-long-retry' });
    await deliver(long);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-nack', eventId: long.eventId, retryAfterSeconds: 3600 });
    unregister();

    // Control: no handler registered. The request is recorded once as 'dashboard' and acked; its
    // redelivery records nothing more.
    const unhandled = createdEnvelope({ sessionId: 'sess-unhandled' });
    await deliver(unhandled);
    await deliver(unhandled);
    let requests = (await ledger.snapshot()).requests.filter((request) => request.deliveryId === unhandled.eventId);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ disposition: 'dashboard', action: 'start', actorId: ALLOWED.id, subject: { tracker: 'linear', ref: 'ENG-42' } });
    expect(directory.answers().slice(-2)).toEqual([
      { type: 'integration-ack', eventId: unhandled.eventId },
      { type: 'integration-ack', eventId: unhandled.eventId },
    ]);

    // A handler whose install() grants no capability: recorded as 'dashboard', never called.
    const optedOut = new CountingHandler(null);
    registry.register(optedOut);
    const notOptedIn = createdEnvelope({ sessionId: 'sess-not-opted-in' });
    await deliver(notOptedIn);
    await deliver(notOptedIn);
    expect(optedOut.calls).toBe(0);
    requests = (await ledger.snapshot()).requests.filter((request) => request.deliveryId === notOptedIn.eventId);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.disposition).toBe('dashboard');
    expect(directory.answers().slice(-2)).toEqual([
      { type: 'integration-ack', eventId: notOptedIn.eventId },
      { type: 'integration-ack', eventId: notOptedIn.eventId },
    ]);
  });

  it('calls the recorded hook once per stored dashboard effect, and acks when it throws (PAN-6601 D-4)', async () => {
    class RecordedHandler extends CountingHandler {
      readonly heard: string[] = [];
      recorded(effect: Extract<DelegationEffect, { kind: 'dashboard' }>): void {
        this.heard.push(effect.command.event.deliveryId);
        throw new Error(BODY_SECRET);
      }
    }
    const handler = new RecordedHandler({ steer: true });
    registry.register(handler);
    const created = createdEnvelope({ sessionId: 'sess-recorded' });
    await deliver(created);
    await deliver(created);
    expect(handler.heard).toEqual([created.eventId]);
    expect(handler.calls).toBe(0);
    expect(directory.answers()).toEqual([
      { type: 'integration-ack', eventId: created.eventId },
      { type: 'integration-ack', eventId: created.eventId },
    ]);
    const requests = (await ledger.snapshot()).requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ deliveryId: created.eventId, disposition: 'dashboard', action: 'start' });

    // A `run` effect never reaches the hook.
    await deliver(promptedEnvelope('sess-recorded', 'act-1'));
    expect(handler.calls).toBe(1);
    expect(handler.heard).toHaveLength(1);
    expectNoPrivateText(logs);
  });

  it('runs a prompted event as one steer command, deduped by its activity id', async () => {
    const handler = new CountingHandler({ start: true, steer: true });
    registry.register(handler);
    const prompt = promptedEnvelope('sess-prompted', 'act-1');
    await deliver(prompt);
    await deliver(prompt);
    await deliver(promptedEnvelope('sess-prompted', 'act-2'));
    expect(handler.actions).toEqual(['steer', 'steer']);
    expect(directory.answers().map((answer) => answer.type)).toEqual(['integration-ack', 'integration-ack', 'integration-ack']);
    expectNoPrivateText(logs);
  });

  it('an async install() supplies the capabilities', async () => {
    // PAN-6147 D-16: install() may answer through a Promise; the intake awaits it before deciding.
    class AsyncInstallHandler extends CountingHandler {
      override install(): Promise<{ capabilities?: DelegationCapabilities }> {
        return Promise.resolve({ capabilities: { start: true } });
      }
    }
    const handler = new AsyncInstallHandler(null);
    registry.register(handler);
    const created = createdEnvelope({ sessionId: 'sess-async-install' });
    await deliver(created);
    await deliver(created);
    expect(handler.calls).toBe(1);
    expect(handler.actions).toEqual(['start']);
    expect(directory.answers()).toEqual([
      { type: 'integration-ack', eventId: created.eventId },
      { type: 'integration-ack', eventId: created.eventId },
    ]);
    const runs = (await ledger.snapshot()).ledger.audit.filter((entry) => entry.deliveryId === created.eventId && entry.outcome === 'run');
    expect(runs).toHaveLength(1);
  });

  it('nacks 300 and leaves the key unclaimed when the ledger write fails', async () => {
    intake.stop();
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'a file where the ledger directory should be');
    startIntake(join(blocker, 'delegation-ledger.json'));
    const handler = new CountingHandler();
    registry.register(handler);

    const event = createdEnvelope({ sessionId: 'sess-ledger-fails' });
    await deliver(event);
    expect(handler.calls).toBe(0);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-nack', eventId: event.eventId, retryAfterSeconds: 300 });

    await rm(blocker);
    await deliver(event);
    expect(handler.calls).toBe(1);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: event.eventId });
    expectNoPrivateText(logs);
  });

  it('acks an unopenable box and nacks 60 when the installs list cannot be read', async () => {
    const garbage = { ...frameOf(createdEnvelope()), sealed: Buffer.from('x'.repeat(80)).toString('base64') };
    directory.emit(garbage);
    await intake.idle();
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId: garbage.eventId });
    expect((await ledger.snapshot()).intakeAudit.map((entry) => entry.code)).toContain('unopenable');

    intake.stop();
    intake = new IntegrationIntake(directory, {
      keyPair: async () => keys,
      environmentId: async () => THIS_MACHINE,
      installs: { get: async () => Promise.reject(new Error('offline')) },
      ledger,
      handlers: registry,
      tokens: null,
      gate,
      now: () => NOW,
      log: (line) => logs.push(line),
    });
    intake.start();
    const offline = createdEnvelope({ sessionId: 'sess-offline' });
    await deliver(offline);
    expect(directory.answers().at(-1)).toEqual({ type: 'integration-nack', eventId: offline.eventId, retryAfterSeconds: 60 });
    expectNoPrivateText(logs);
  });

  describe('the approval gate (PAN-7881)', () => {
    const OWNER = { id: 'U0OWNER', name: 'Ingrid Installer' };
    const MIA = { id: 'U0MIA', name: 'Alice Allowedname' };
    let db: OverdeckTestDb;
    let approval: ReturnType<typeof testGate>;
    let handler: CountingHandler;
    let written: ReturnType<typeof vi.fn<HandlerDoor['written']>>;
    let approved: ReturnType<typeof vi.fn<HandlerDoor['approved']>>;

    const install = (allowlist: (typeof MIA)[]): IntegrationInstallView => ({ ...view('T1', THIS_MACHINE, allowlist), provider: 'slack', installer: OWNER });

    beforeEach(() => {
      db = setupOverdeckTestDb();
      approval = testGate(() => NOW);
      gate = approval.gate;
      directory.accountInstalls = [install([MIA]), view('ws-1', THIS_MACHINE)];
      handler = new CountingHandler({ start: true, steer: true });
      handler.provider = 'slack';
      ({ written, approved } = handler.door as unknown as { written: typeof written; approved: typeof approved });
      registry.register(handler);
      intake.stop();
      startIntake();
    });
    afterEach(() => teardownOverdeckTestDb(db));

    /** A direct message; the same `ts` is the same Slack event. */
    async function said(ts: string, person = MIA, text = BODY_SECRET): Promise<string> {
      const eventId = randomUUID();
      const event = { type: 'message', channel_type: 'im', user: person.id, channel: 'D1', ts, text };
      const envelope = { v: 2, eventId, provider: 'slack', installationId: 'T1', receivedAt: NOW - 1000, actorId: person.id, body: JSON.stringify({ type: 'event_callback', team_id: 'T1', event }) };
      directory.emit({
        type: 'integration-event', eventId, provider: 'slack', workspaceId: 'T1', receivedAt: NOW - 1000,
        sealed: Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify(envelope)))).toString('base64'),
      });
      await intake.idle();
      await approval.gate.idle();
      return eventId;
    }
    const answer = (): string | undefined => directory.answers().at(-1)?.type;

    it('keeps the message of an allowed person, acks it once and for all, and runs it when the owner approves it', async () => {
      const eventId = await said('1700000000.000100');
      expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId });
      await said('1700000000.000100');
      expect(answer()).toBe('integration-ack');
      expect(handler.calls).toBe(0);
      expect(await approval.entries()).toEqual([expect.objectContaining({ service: 'slack', writerId: MIA.id, writerName: MIA.name, text: 'fix it' })]);
      expect(handler.told).toEqual([`Your message waits for ${OWNER.name}'s approval. No model has read it.`]);

      expect((await approval.approve({ text: 'fix it well' })).status).toBe(200);
      const [command, as, passed] = approved.mock.calls[0]!;
      expect(command).toMatchObject({ action: 'start', actorId: MIA.id });
      expect(as).toMatchObject({ text: 'fix it well', writer: MIA });
      expect(passed).toEqual({ by: 'approval', entryId: 'm-1' });
      expect(logs.join('\n')).not.toMatch(new RegExp(`${BODY_SECRET}|${MIA.name}`));
    });

    it('tells the handler once of a message that waits, and acks it also when the hook throws (PAN-8485)', async () => {
      const waits = vi.fn((_command: DelegationCommand) => { throw new Error(BODY_SECRET); });
      handler.waits = waits;
      const eventId = await said('1700000000.000100');
      expect(directory.answers().at(-1)).toEqual({ type: 'integration-ack', eventId });
      await said('1700000000.000100');
      await said('1700000001.000100', OWNER);
      await said('1700000002.000100', MIA, 'help');
      expect(waits.mock.calls).toEqual([[expect.objectContaining({ actorId: MIA.id, event: expect.objectContaining({ id: 'msg:D1:1700000000.000100' }) })]]);
      expect(await approval.entries()).toHaveLength(1);
      expect(logs.join('\n')).toContain('waits_hook_failed');
      expectNoPrivateText(logs);
    });

    it('does not tell it of a message that the gate refused (PAN-8485)', async () => {
      const waits = vi.fn();
      handler.waits = waits;
      gate = { admit: async () => ({ refused: 'list_full' }), register: () => () => undefined };
      intake.stop();
      startIntake();
      await said('1700000000.000100');
      expect(answer()).toBe('integration-ack');
      expect(waits).not.toHaveBeenCalled();
      expect(handler.calls).toBe(0);
    });

    it('gives the gate a status line only when the handler has one (PAN-8249)', async () => {
      expect(intakeDoor('linear', handler.door, {} as never)).not.toHaveProperty('status');
      const status = vi.fn(async () => undefined);
      handler.door = { ...handler.door, status };
      intake.stop();
      startIntake();
      await said('1700000000.000100');
      await approval.approve();
      expect(status.mock.calls).toEqual([
        [expect.objectContaining({ actorId: MIA.id }), 'waits', `Your message waits for ${OWNER.name}'s approval. No model has read it.`],
        [expect.objectContaining({ actorId: MIA.id }), 'approved', `${OWNER.name} approved your message. Overdeck works on it now.`],
      ]);
      expect(handler.told).toEqual([]);
    });

    it('runs the message of the person who connected the service, and one that no model reads, at once', async () => {
      await said('1700000000.000100', OWNER);
      expect(written).not.toHaveBeenCalled();
      await said('1700000001.000100', MIA, 'help');
      expect(handler.calls).toBe(2);
      expect(await approval.entries()).toEqual([]);
    });

    it('sends nothing for a writer who was taken off the list meanwhile', async () => {
      await said('1700000000.000100');
      directory.accountInstalls = [install([])];
      expect(await approval.approve()).toMatchObject({ status: 409, body: { code: 'writer-removed' } });
      expect(approved).not.toHaveBeenCalled();
    });

    it('lets the event come again when the message cannot be read', async () => {
      written.mockRejectedValueOnce(new Error('the service did not answer'));
      await said('1700000000.000100');
      expect(answer()).toBe('integration-nack');
      await said('1700000000.000100');
      expect(answer()).toBe('integration-ack');
      expect(await approval.entries()).toHaveLength(1);
    });
  });
});
