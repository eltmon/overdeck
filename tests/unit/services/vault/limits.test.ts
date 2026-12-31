/** Machine places and the request budget (PAN-4297 WI-2, D-8, D-9). */
import { describe, expect, it } from 'vitest';
import { BATCH_PART_MAX_OPS } from '../../../../src/lib/vault/store/hosted-wire.ts';
import { budgetBase, budgetCapacity, maxRefs, takeUnits, type BudgetState } from '../../../../services/vault/src/request-budget.ts';
import { FREE, MIB, NOW, b64, bytes, testWorker } from './helpers.ts';

const DAY = 86_400_000;
const objectPath = (n: number) => `/v1/objects/${n.toString(16).padStart(40, '0')}`;
const batch = (ops: unknown[], over = {}) => ({ batchId: '11111111-1111-4111-8111-111111111111', part: 0, commit: true, ops, ...over });
const refs = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ name: `r/${from + i}`, expected: null, value: b64('v') }));

describe('machine places', () => {
  const same = { userId: 'u-1' };
  function setup() {
    const t = testWorker();
    const tokens = [1, 2, 3].map((n) => t.addUser(n, same));
    let next = 0;
    const save = async (machine: number) => (await t.request('PUT', objectPath(++next), tokens[machine - 1]!, bytes('x'))).status;
    return { ...t, tokens, save };
  }

  it('a free vault takes saves from two machines and lets a third one read', async () => {
    const t = setup();
    expect([await t.save(1), await t.save(2)]).toEqual([201, 201]);
    const writes = [
      await t.request('PUT', objectPath(99), t.tokens[2]!, bytes('x')),
      await t.request('POST', '/v1/refs/batch', t.tokens[2]!, batch(refs(1, 1))),
      await t.request('PUT', '/v1/keywrap', t.tokens[2]!, bytes('k')),
      await t.request('DELETE', '/v1/keywrap', t.tokens[2]!),
    ];
    for (const res of writes) expect([res.status, await res.json()]).toEqual([403, { error: 'machine_limit', max: 2 }]);
    for (const path of ['/v1/vault', '/v1/refs', objectPath(1)]) expect((await t.request('GET', path, t.tokens[2]!)).status, path).toBe(200);
    expect((await t.request('PUT', objectPath(1), t.tokens[2]!, bytes('x'))).status, 'an object that is there needs no place').toBe(200);
    expect([await t.save(1), await t.save(2)]).toEqual([201, 201]);
  });

  it('a read never takes a place', async () => {
    const t = setup();
    await t.request('GET', '/v1/vault', t.tokens[0]!);
    await t.request('GET', '/v1/refs', t.tokens[0]!);
    await t.request('GET', '/v1/keywrap', t.tokens[0]!);
    expect([await t.save(2), await t.save(3)]).toEqual([201, 201]);
  });

  it('a place is free again once its device was removed on the account page', async () => {
    const t = setup();
    await t.save(1);
    await t.save(2);
    expect(await t.save(3)).toBe(403);
    t.removed.add('d-1');
    expect(await t.save(3)).toBe(201);
    expect(await (await t.request('GET', '/v1/vault', t.tokens[2]!)).json()).toMatchObject({ machines: { used: 2, max: 2, mayWrite: true } });
  });

  it('a machine that signs in again keeps its place under its new device', async () => {
    const t = setup();
    await t.save(1);
    await t.save(2);
    t.addUser(1, { ...same, deviceId: 'd-1-new', environmentId: 'env-1' });
    expect(await t.save(1)).toBe(201);
    t.removed.add('d-1');
    expect(await t.save(3), 'the old device is gone, the machine is not').toBe(403);
  });

  it('after a downgrade the oldest places count', async () => {
    const t = setup();
    const unlimited = { ...same, entitlement: { ...FREE, vaultMaxMachines: null } };
    for (const n of [1, 2, 3]) {
      t.addUser(n, unlimited);
      expect(await t.save(n)).toBe(201);
      t.deps.advance(1);
    }
    for (const n of [1, 2, 3]) t.addUser(n, same);
    expect([await t.save(1), await t.save(2), await t.save(3)]).toEqual([201, 201, 403]);
    t.removed.add('d-2');
    expect(await t.save(3)).toBe(201);
  });

  it('one save frees the places of all removed devices before its own', async () => {
    const t = setup();
    const save = (n: number) => t.request('PUT', objectPath(100 + n), t.addUser(n, { ...same, entitlement: { ...FREE, vaultMaxMachines: n < 7 ? null : 2 } }), bytes('x'));
    for (const n of [1, 2, 3, 4, 5]) {
      expect((await save(n)).status).toBe(201);
      t.deps.advance(1);
      t.removed.add(`d-${n}`);
    }
    expect((await save(7)).status).toBe(201);
  });

  it('devices without an environment are machines of their own', async () => {
    const t = setup();
    for (const n of [1, 2, 3]) t.addUser(n, { ...same, environmentId: '' });
    expect([await t.save(1), await t.save(2), await t.save(3)]).toEqual([201, 201, 403]);
  });
});

describe('the budget rule', () => {
  const fresh: BudgetState = { spent: 0, at: NOW, base: budgetBase(2) };

  it('holds 150,000 units, or 1,000,000 without a machine limit, and 3 more per object', () => {
    expect(budgetCapacity(budgetBase(2), 0, 0)).toBe(150_000);
    expect(budgetCapacity(budgetBase(null), 0, 0)).toBe(1_000_000);
    expect(budgetCapacity(budgetBase(2), 1000, 0)).toBe(153_000);
  });

  it('grows with the refs only after a downgrade', () => {
    expect([maxRefs(2), maxRefs(null)]).toEqual([16_666, 50_000]);
    expect(budgetCapacity(budgetBase(2), 0, maxRefs(2))).toBe(150_000);
    expect(budgetCapacity(budgetBase(2), 1000, maxRefs(2))).toBe(153_000);
    expect(budgetCapacity(budgetBase(null), 0, maxRefs(null))).toBe(1_000_000);
    expect(budgetCapacity(budgetBase(2), 0, maxRefs(null))).toBe(450_000);
  });

  it('refuses what does not fit and says when 100 units are back', () => {
    const full = takeUnits(fresh, budgetBase(2), 0, 0, NOW, 150_000);
    expect(full).toMatchObject({ ok: true, state: { spent: 150_000 } });
    if (!full.ok) return;
    const refused = takeUnits(full.state, budgetBase(2), 0, 0, NOW, 1);
    expect(refused).toEqual({ ok: false, retryAfterS: (30 * DAY) / 1000 / 1500 });
    expect(takeUnits(full.state, budgetBase(2), 0, 0, NOW + 1728_000, 100).ok).toBe(true);
    expect(takeUnits(full.state, budgetBase(2), 0, 0, NOW + 1727_000, 100).ok).toBe(false);
  });

  it('is full again after 30 days, and never more than full', () => {
    const state = { ...fresh, spent: 150_000 };
    expect(takeUnits(state, budgetBase(2), 0, 0, NOW + 30 * DAY, 150_000).ok).toBe(true);
    expect(takeUnits(state, budgetBase(2), 0, 0, NOW + 300 * DAY, 150_001).ok).toBe(false);
  });

  it('keeps the used share when the plan changes, so an ended plan does not lock its vault', () => {
    const half = { spent: 500_000, at: NOW, base: budgetBase(null) };
    expect(takeUnits(half, budgetBase(2), 0, 0, NOW, 0)).toMatchObject({ ok: true, state: { spent: 75_000, base: budgetBase(2) } });
  });
});

describe('the request budget', () => {
  function setup() {
    const t = testWorker();
    const token = t.addUser(1);
    const db = () => t.storages.get('u-1')!.db;
    const spent = () => db().prepare('SELECT budget_spent AS n FROM vault_meta').get()!['n'] as number;
    const leave = (units: number, objects = 0) => db().prepare('UPDATE vault_meta SET budget_spent = ?, objects = ?').run(150_000 + 3 * objects - units, objects);
    const get = (path = '/v1/vault') => t.request('GET', path, token);
    /** Units a request takes, measured without the prepaid block. */
    const cost = async (run: () => Promise<Response>) => {
      t.sleep();
      const before = spent();
      const res = await run();
      expect(res.status).toBeLessThan(300);
      return spent() - before;
    };
    return { ...t, token, db, spent, leave, get, cost };
  }

  it('ends a client that sends requests without end', async () => {
    const t = setup();
    await t.get();
    t.sleep();
    t.leave(20);
    let served = 0;
    let res = await t.get();
    while (res.status === 200) {
      served++;
      res = await t.get();
    }
    expect(served).toBe(20);
    expect([res.status, await res.json()]).toEqual([429, { error: 'request_budget' }]);
    expect(Number(res.headers.get('Retry-After'))).toBe(1728);
    t.deps.advance(1728_000);
    expect((await t.get()).status).toBe(200);
  });

  it('charges ahead, so a client that pauses until the object forgets pays for every pause', async () => {
    const t = setup();
    await t.get();
    t.leave(50);
    let served = 0;
    for (;;) {
      t.sleep();
      if ((await t.get()).status !== 200) break;
      served++;
    }
    expect(served).toBe(10);
  });

  it('writes one row for the four units of a sync cycle', async () => {
    const t = setup();
    await t.get();
    expect(await t.cost(async () => {
      await t.get('/v1/refs');
      return t.request('POST', '/v1/refs/batch', t.token, batch(refs(1, 1)));
    })).toBe(5);
  });

  it('charges each written ref, each staged op and each further MiB', async () => {
    const t = setup();
    await t.get();
    expect(await t.cost(() => t.request('POST', '/v1/refs/batch', t.token, batch(refs(0, BATCH_PART_MAX_OPS))))).toBe(1 + 2 * 1000);
    expect(await t.cost(() => t.request('POST', '/v1/refs/batch', t.token, batch(refs(5000, 100), { commit: false })))).toBe(1 + 2 * 100);
    expect(await t.cost(() => t.request('POST', '/v1/refs/batch', t.token, batch(refs(6000, 100), { part: 1 })))).toBe(1 + 2 * 100 + 2 * 200);
    const large = [1, 2, 3].map((n) => ({ name: `l/${n}`, expected: null, value: b64(new Uint8Array(MIB)) }));
    expect(await t.cost(() => t.request('POST', '/v1/refs/batch', t.token, batch(large)))).toBe(1 + 2 * 3 + 2);
    const { vault_id: vault, seq } = t.db().prepare('SELECT vault_id, (SELECT MAX(seq) FROM vault_refs) AS seq FROM vault_meta').get() as { vault_id: string; seq: number };
    const pull = () => t.get(`/v1/refs?since=${seq - 3}&vault=${vault}`);
    expect(await t.cost(async () => (await pull(), pull())), 'two pulls of 3 MiB are 6 units, so two blocks').toBe(10);
  });

  it('writes nothing for a batch that it cannot pay', async () => {
    const t = setup();
    await t.get();
    t.sleep();
    t.leave(100);
    expect((await t.request('POST', '/v1/refs/batch', t.token, batch(refs(1, 100)))).status).toBe(429);
    expect(t.db().prepare('SELECT COUNT(*) AS n FROM vault_refs').get()!['n']).toBe(0);
    expect((await t.get()).status, 'a cheap request still fits').toBe(200);
  });

  it('takes 10 units for an upload and gives 9 back when it commits', async () => {
    const t = setup();
    await t.get();
    const net = await t.cost(() => t.request('PUT', objectPath(1), t.token, bytes('x')));
    expect(net).toBe(1);
    t.files.beforePut = async () => {
      throw new Error('R2 is down');
    };
    t.sleep();
    const before = t.spent();
    expect((await t.request('PUT', objectPath(2), t.token, bytes('x'))).status).toBe(500);
    expect(t.spent() - before).toBe(10);
  });

  it('covers one GET of every object of a full free vault', async () => {
    const t = setup();
    await t.request('PUT', objectPath(1), t.token, bytes('x'));
    t.sleep();
    const objects = FREE.storageBytesCap / (8 * 1024);
    t.leave(150_000 + 3 * objects, objects);
    expect(budgetCapacity(budgetBase(2), objects, 0)).toBeGreaterThan(objects);
    expect((await t.get(objectPath(1))).status).toBe(200);
    expect(t.spent()).toBeLessThanOrEqual(5);
  });
});
