/**
 * The idle bytes of a machine link and of a phone channel (PAN-7186).
 *
 * Dashboard A links to dashboard B, which has 206 conversations, and a phone is
 * paired with A. Nothing happens but one new title on B every 10 s. For 30 s two
 * TCP proxies count what B sends to A and what A sends to the phone.
 *
 * The phone is its real channel client, repeating the reads of the Conversations
 * tab: the list every 15 s, and the needs-you feeds once. The event stream
 * (`/ws/rpc`) is not in the number. docs/TESTING.md has the numbers over time.
 *
 * Needs a built tree and tmux; both are preconditions that fail, never skip.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { type ChannelPool, createChannelPool, generateStaticKeyPair, type HttpResponse, requestOnChannel } from '@overdeck/anywhere-channel/web';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openChannel } from '../../../src/lib/anywhere/channel/open.js';
import { pollUntil, startPair, startProxy, type Machine, type Pair, type Proxy } from '../../helpers/anywhere/two-dashboards.js';

const ROWS = 206;
const READ_EVERY_MS = 15_000;
/** The first whole list was 265 KB before PAN-7186. */
const FIRST_LIST_MAX_BYTES = 64 * 1024;
const TITLE_EVERY_MS = 10_000;
const MAX_KB_PER_MINUTE = 200;
const LIST_MARK_HEADER = 'x-overdeck-list-mark';

interface Row {
  name: string;
  title?: string | null;
}

const decoder = new TextDecoder();
const json = <T,>(response: HttpResponse): T => JSON.parse(decoder.decode(response.body)) as T;
const rowName = (index: number): string => `idle-${String(index).padStart(3, '0')}`;

let pair: Pair;
let phoneProxy: Proxy | undefined;
let phone: ChannelPool | undefined;
let phoneToken = '';
let titleTimer: NodeJS.Timeout | undefined;
let titles = 0;

function withDb<T>(machine: Machine, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(machine.home, 'overdeck.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return run(db);
  } finally {
    db.close();
  }
}

/** Ended rows: an active one without a session reads as "starting". */
function seedRows(machine: Machine, environmentId: string): void {
  withDb(machine, (db) => {
    const row = db.prepare(`INSERT INTO conversations (id, name, cwd, harness, title, created_at, tmux_session, status, origin, vault_owner_label, environment_id, ended_at)
      VALUES (?, ?, ?, 'claude-code', ?, ?, ?, 'ended', 'local', NULL, ?, ?)`);
    const file = db.prepare("INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, 'claude-code', ?, ?)");
    db.exec('BEGIN');
    for (let index = 0; index < ROWS; index++) {
      const id = randomUUID();
      const at = Date.now() - index * 60_000;
      row.run(id, rowName(index), machine.home, `Idle conversation ${index}`, at, `conv-${rowName(index)}`, environmentId, at);
      file.run(id, randomUUID(), at);
    }
    db.exec('COMMIT');
  });
}

function changeOneTitle(machine: Machine): void {
  titles += 1;
  withDb(machine, (db) => db.prepare('UPDATE conversations SET title = ? WHERE name = ?').run(`New title ${titles}`, rowName(titles)));
}

async function phoneGet(path: string, headers: Record<string, string> = {}): Promise<HttpResponse> {
  const response = await phone!.request({ method: 'GET', path, headers: { Authorization: `Bearer ${phoneToken}`, ...headers } });
  expect(response.status, path).toBe(200);
  return response;
}

async function phoneList(mark: string): Promise<{ mark: string; response: HttpResponse }> {
  const response = await phoneGet('/api/conversations', { [LIST_MARK_HEADER]: mark });
  const next = response.headers.find(([name]) => name === LIST_MARK_HEADER)?.[1];
  expect(next).toBeTruthy();
  return { mark: next!, response };
}

describe('Idle bytes of a link and of a phone channel (PAN-7186)', () => {
  beforeAll(async () => {
    pair = await startPair();
  }, 120_000);

  afterAll(async () => {
    clearInterval(titleTimer);
    phone?.close();
    await phoneProxy?.close();
    await pair?.stop();
  }, 30_000);

  it(`links two dashboards with ${ROWS} rows`, async () => {
    const pairing = await pair.cliJson<{ url: string }>('b', ['pair', '--url', `http://127.0.0.1:${pair.proxy.port}`, '--json']);
    await pair.cliJson('a', ['machines', 'link', pairing.url, '--allow-loopback', '--json']);
    const listB = await pair.cliJson<{ self: { environmentId: string } }>('b', ['machines', 'list', '--json']);
    seedRows(pair.b, listB.self.environmentId);
    await pollUntil(`A lists ${ROWS} linked rows`, 60_000, async () => {
      const listed = await pair.api('a', 'GET', '/api/conversations');
      const linked = Array.isArray(listed.json) ? (listed.json as Row[]).filter((row) => row.name.startsWith('@')).length : 0;
      return linked === ROWS ? { ok: true, value: true } : { ok: false, detail: `${linked} linked rows` };
    });
  }, 120_000);

  it('pairs a phone with A', async () => {
    phoneProxy = await startProxy(pair.a.port);
    const url = `tcp://127.0.0.1:${phoneProxy.port}` as const;
    const key = generateStaticKeyPair();
    const localKey = { publicKey: Buffer.from(key.publicKey), secretKey: Buffer.from(key.secretKey) };
    const { credential } = await pair.cliJson<{ credential: string }>('a', ['pair', '--json']);
    const pairingChannel = await openChannel(url, { mode: 'pairing', localKey, pairingCode: credential });
    try {
      const { response } = await requestOnChannel(pairingChannel, {
        method: 'POST',
        path: '/api/phones/exchange',
        headers: { 'Content-Type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ v: 1, clientId: randomUUID(), label: 'Idle phone', pushKeyHex: 'a'.repeat(64) })),
      });
      expect(response.status, decoder.decode(response.body)).toBe(200);
      const answer = json<{ token: string; descriptor: { machineKey: string } }>(response);
      phoneToken = answer.token;
      phone = createChannelPool({ dial: () => openChannel(url, { mode: 'link', localKey, remoteKeyHex: answer.descriptor.machineKey }) });
    } finally {
      pairingChannel.destroy();
    }
  }, 60_000);

  it('counts what both download in 30 s', async () => {
    const beforeFirst = phoneProxy!.fromB.bytes;
    let { mark, response } = await phoneList('new');
    expect(phoneProxy!.fromB.bytes - beforeFirst).toBeLessThan(FIRST_LIST_MAX_BYTES);
    expect(json<Row[]>(response).filter((row) => row.name.startsWith('@'))).toHaveLength(ROWS);
    titleTimer = setInterval(() => changeOneTitle(pair.b), TITLE_EVERY_MS);
    await sleep(3_000);

    const start = { at: Date.now(), link: pair.proxy.fromB.bytes, phone: phoneProxy!.fromB.bytes };
    await phoneGet('/api/needs-you/feeds');
    const seen: Row[] = [];
    for (let read = 0; read < 2; read++) {
      await sleep(READ_EVERY_MS);
      ({ mark, response } = await phoneList(mark));
      seen.push(...json<{ changed: Row[] }>(response).changed);
    }
    const minutes = (Date.now() - start.at) / 60_000;
    const link = (pair.proxy.fromB.bytes - start.link) / 1024 / minutes;
    const phoneRate = (phoneProxy!.fromB.bytes - start.phone) / 1024 / minutes;
    console.log(`link ${Math.round(link)} KB/min\nphone ${Math.round(phoneRate)} KB/min`);

    expect(link).toBeGreaterThan(0);
    expect(link).toBeLessThan(MAX_KB_PER_MINUTE);
    expect(phoneRate).toBeGreaterThan(0);
    expect(phoneRate).toBeLessThan(MAX_KB_PER_MINUTE);
    clearInterval(titleTimer);
    expect(seen.some((row) => row.title?.startsWith('New title'))).toBe(true);
    await pollUntil(`A shows "New title ${titles}"`, 30_000, async () => {
      const listed = await pair.api('a', 'GET', '/api/conversations');
      return { ok: (listed.json as Row[]).some((row) => row.title === `New title ${titles}`), value: true };
    });
  }, 120_000);
});
