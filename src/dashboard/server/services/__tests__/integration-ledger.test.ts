import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delegationKey, type DelegationCommand, type DelegationDecodeResult } from '@overdeck/contracts';
import { IntegrationLedgerStore, RECORDED_REQUESTS_MAX, type RecordedRequest } from '../integration-ledger.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function command(eventId = 'evt-1', deliveryId = '11111111-1111-4111-8111-111111111111'): DelegationCommand {
  return {
    v: 1,
    provider: 'linear',
    installationId: 'ws-1',
    event: { id: eventId, deliveryId, receivedAt: NOW },
    actorId: 'u-actor',
    project: null,
    subject: { tracker: 'linear', ref: 'ENG-1', url: null },
    sessionId: 'sess-1',
    replyTo: { kind: 'linear-agent-session', sessionId: 'sess-1' },
    action: 'start',
  };
}

function accepted(eventId?: string, deliveryId?: string): DelegationDecodeResult {
  return { ok: true, command: command(eventId, deliveryId), disposition: 'run' };
}

function recorded(i: number): RecordedRequest {
  return {
    at: NOW + i,
    deliveryId: `d-${i}`,
    provider: 'linear',
    installationId: 'ws-1',
    action: 'start',
    disposition: 'dashboard',
    actorId: 'u-actor',
    subject: { tracker: 'linear', ref: `ENG-${i}`, url: null },
  };
}

describe('IntegrationLedgerStore', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6146-ledger-'));
    path = join(dir, 'integrations', 'delegation-ledger.json');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('a second store on the same path sees an applied key, so a repeat is a duplicate with zero effects', async () => {
    const first = new IntegrationLedgerStore(() => path);
    expect(await first.apply(accepted(), NOW)).toHaveLength(1);

    const second = new IntegrationLedgerStore(() => path);
    expect(await second.apply(accepted('evt-1', '22222222-2222-4222-8222-222222222222'), NOW + 1)).toEqual([]);
    const audit = (await second.snapshot()).ledger.audit;
    expect(audit.map((entry) => entry.outcome)).toEqual(['run', 'duplicate']);
    expect(audit[1]?.deliveryId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('release then the same result yields one effect again and the audit holds two run entries', async () => {
    const store = new IntegrationLedgerStore(() => path);
    expect(await store.apply(accepted(), NOW)).toHaveLength(1);
    await store.release(delegationKey(command()));
    expect(await store.apply(accepted(), NOW + 1)).toHaveLength(1);

    const persisted = await new IntegrationLedgerStore(() => path).snapshot();
    const runs = persisted.ledger.audit.filter((entry) => entry.key === delegationKey(command()) && entry.outcome === 'run');
    expect(runs).toHaveLength(2);
  });

  it('moves a corrupt file aside and starts empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mkdir(join(dir, 'integrations'), { recursive: true });
    await writeFile(path, '{ not json');
    const store = new IntegrationLedgerStore(() => path);
    expect(await store.snapshot()).toEqual({ v: 1, ledger: { seen: {}, audit: [] }, intakeAudit: [], requests: [] });
    const names = await readdir(join(dir, 'integrations'));
    expect(names.some((name) => /^delegation-ledger\.json\.corrupt-\d+$/.test(name))).toBe(true);
    expect(await readFile(join(dir, 'integrations', names.find((name) => name.includes('.corrupt-'))!), 'utf8')).toBe('{ not json');
  });

  it('keeps the newest 100 recorded requests and writes the file with mode 0600', async () => {
    const store = new IntegrationLedgerStore(() => path);
    for (let i = 0; i <= RECORDED_REQUESTS_MAX; i += 1) await store.record(recorded(i));
    const persisted = await new IntegrationLedgerStore(() => path).snapshot();
    expect(persisted.requests).toHaveLength(RECORDED_REQUESTS_MAX);
    expect(persisted.requests[0]?.deliveryId).toBe('d-1');
    expect(persisted.requests.at(-1)?.deliveryId).toBe(`d-${RECORDED_REQUESTS_MAX}`);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('drops intake rejections older than 48 h', async () => {
    const store = new IntegrationLedgerStore(() => path);
    await store.reject({ at: NOW, deliveryId: 'd-old', code: 'stale' });
    await store.reject({ at: NOW + 49 * 3_600_000, deliveryId: 'd-new', code: 'unopenable' });
    expect((await store.snapshot()).intakeAudit.map((entry) => entry.deliveryId)).toEqual(['d-new']);
  });

  it('a failed write rejects apply and leaves the key unclaimed, so the next apply returns one effect', async () => {
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'a file where the ledger directory should be');
    const blockedPath = join(blocker, 'delegation-ledger.json');
    const store = new IntegrationLedgerStore(() => blockedPath);
    await expect(store.apply(accepted(), NOW)).rejects.toThrow();

    await rm(blocker);
    expect(await store.apply(accepted(), NOW + 1)).toHaveLength(1);
    expect((await stat(blockedPath)).isFile()).toBe(true);
  });
});
