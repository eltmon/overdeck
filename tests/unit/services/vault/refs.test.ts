/** The ref store of the hosted vault: batches, parts, conflicts, limits and pulls (PAN-4297 WI-1). */
import { describe, expect, it } from 'vitest';
import type { RefBatchPart } from '../../../../services/vault/src/refs.ts';
import { BATCH_TTL_MS, PULL_PAGE_MAX_BYTES, PULL_PAGE_MAX_REFS } from '../../../../src/lib/vault/store/hosted-wire.ts';
import { FREE, MIB, bytes, callerOf, sha256, testHost } from './helpers.ts';

const name = (n: number) => `r/${n.toString(16).padStart(40, '0')}`;
const write = (n: number, text: string, before: string | null = null) => ({ name: name(n), expected: before === null ? null : sha256(bytes(before)), value: bytes(text) });

function setup() {
  const { storage, deps, host } = testHost();
  const pull = async (since: number, vault: string | null) => {
    const page = await host.pullRefs(callerOf(), since, vault);
    if (page.status !== 'ok') throw new Error(page.status);
    return page;
  };
  const send = (part: Partial<RefBatchPart> & Pick<RefBatchPart, 'ops'>, caller = callerOf()) => host.batchRefs(caller, { batchId: 'batch-1', part: 0, commit: true, ...part });
  const values = async (): Promise<Record<string, string>> => {
    const all: Record<string, string> = {};
    let since = 0;
    for (;;) {
      const page = await pull(since, storage.db.prepare('SELECT vault_id FROM vault_meta').get()?.['vault_id'] as string);
      for (const ref of page.refs) all[ref.name] = Buffer.from(ref.value).toString();
      if (!page.more) return all;
      since = page.refs.at(-1)!.seq;
    }
  };
  const staged = () => storage.db.prepare('SELECT COUNT(*) AS n FROM vault_ref_parts').get()!['n'];
  return { storage, deps, host, pull, send, values, staged };
}

describe('a batch in one part', () => {
  it('writes every ref, each with its own sequence number', async () => {
    const t = setup();
    expect(await t.send({ ops: [write(1, 'a'), write(2, 'b')] })).toEqual({ status: 'committed', prevSeq: 0, seq: 2 });
    expect(await t.send({ ops: [write(1, 'a2', 'a')] })).toEqual({ status: 'committed', prevSeq: 2, seq: 3 });
    expect(await t.values()).toEqual({ [name(1)]: 'a2', [name(2)]: 'b' });
  });

  it('writes nothing when one expected version is wrong', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'a')] });
    expect(await t.send({ ops: [write(2, 'b'), write(1, 'x', 'not a')] })).toEqual({ status: 'conflict' });
    expect(await t.send({ ops: [write(2, 'b'), write(1, 'x')] }), 'null means the ref must not exist').toEqual({ status: 'conflict' });
    expect(await t.values()).toEqual({ [name(1)]: 'a' });
  });

  it('checks an op without a value and leaves its ref alone', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'header')] });
    const assert = { name: name(1), expected: sha256(bytes('header')) };
    expect(await t.send({ ops: [write(2, 'b'), assert] })).toEqual({ status: 'committed', prevSeq: 1, seq: 2 });
    expect(await t.send({ ops: [write(3, 'c'), { ...assert, expected: sha256(bytes('other')) }] })).toEqual({ status: 'conflict' });
    expect(await t.values()).toEqual({ [name(1)]: 'header', [name(2)]: 'b' });
  });

  it('refuses the same name twice', async () => {
    const t = setup();
    expect(await t.send({ ops: [write(1, 'a'), write(1, 'b')] })).toEqual({ status: 'duplicate' });
    expect(await t.values()).toEqual({});
  });
});

describe('a batch in several parts', () => {
  it('changes all refs together when the last part commits', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'old')] });
    expect(await t.send({ ops: [write(1, 'new', 'old')], commit: false })).toEqual({ status: 'staged' });
    expect(await t.send({ ops: [write(2, 'b')], part: 1, commit: false })).toEqual({ status: 'staged' });
    expect(await t.values()).toEqual({ [name(1)]: 'old' });
    const assert = { name: name(4), expected: null };
    const committed = await t.send({ ops: [write(3, 'c'), assert], part: 2 });
    expect(await t.values()).toEqual({ [name(1)]: 'new', [name(2)]: 'b', [name(3)]: 'c' });
    expect(t.staged()).toBe(0);
    const pulled = await t.pull(0, null);
    expect(committed, 'seq is the number of the newest ref, so a device that pulled is up to date').toEqual({ status: 'committed', prevSeq: 1, seq: pulled.refs.at(-1)!.seq });
    expect(new Set(pulled.refs.map((ref) => ref.seq)).size).toBe(3);
  });

  it('writes nothing and drops the parts when one expected version is wrong', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'old')] });
    await t.send({ ops: [write(1, 'new', 'someone else wrote this')], commit: false });
    expect(await t.send({ ops: [write(2, 'b')], part: 1 })).toEqual({ status: 'conflict' });
    expect(await t.values()).toEqual({ [name(1)]: 'old' });
    expect(t.staged()).toBe(0);
  });

  it('refuses a name that an earlier part has', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'a')], commit: false });
    expect(await t.send({ ops: [write(1, 'b')], part: 1 })).toEqual({ status: 'duplicate' });
    expect(await t.values()).toEqual({});
    expect(t.staged()).toBe(0);
  });

  it('never commits the rest of a batch whose first part has expired', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'a')], commit: false });
    expect(t.storage.alarmAt).toBe(t.deps.now() + BATCH_TTL_MS);
    t.deps.advance(BATCH_TTL_MS);
    expect(await t.send({ ops: [write(2, 'b')], part: 1 })).toEqual({ status: 'expired' });
    expect(await t.values()).toEqual({});
  });

  it('the alarm removes only the parts that have expired, and wakes again for the others', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'a')], commit: false });
    t.deps.advance(BATCH_TTL_MS / 2);
    const second = t.deps.now();
    await t.send({ ops: [write(2, 'b')], commit: false, batchId: 'batch-2' });
    t.deps.advance(BATCH_TTL_MS / 2);
    t.storage.alarmAt = null;
    await t.host.alarm();
    expect(t.storage.alarmAt).toBe(second + BATCH_TTL_MS);
    expect(await t.send({ ops: [write(3, 'c')], part: 1, batchId: 'batch-2' })).toMatchObject({ status: 'committed' });
    expect(await t.values()).toEqual({ [name(2)]: 'b', [name(3)]: 'c' });
  });
});

describe('the ref allowance', () => {
  const small = callerOf({ entitlement: { ...FREE, storageBytesCap: 1 } });
  const big = (n: number, size = MIB, before: Uint8Array | null = null) => ({ name: name(n), expected: before && sha256(before), value: new Uint8Array(size).fill(n) });

  it('refuses refs above 64 MiB, and still lets a full vault rewrite its refs', async () => {
    const t = setup();
    for (let n = 0; n < 64; n++) expect(await t.send({ ops: [big(n)] }, small)).toMatchObject({ status: 'committed' });
    expect(await t.send({ ops: [big(64, 1)] }, small)).toEqual({ status: 'ref_limit' });
    const rewritten = big(1, MIB, new Uint8Array(MIB).fill(1));
    expect(await t.send({ ops: [rewritten] }, small)).toMatchObject({ status: 'committed' });
  });

  it('grows with the storage of the plan', async () => {
    const t = setup();
    for (let n = 0; n < 64; n++) await t.send({ ops: [big(n)] }, small);
    expect(await t.send({ ops: [big(64)] }, callerOf({ entitlement: { ...FREE, storageBytesCap: 65 * 64 * MIB } }))).toMatchObject({ status: 'committed' });
  });

  it('counts the staged parts of all batches together and drops the refused batch', async () => {
    const t = setup();
    for (let n = 0; n < 63; n++) expect(await t.send({ ops: [big(n)], part: n, commit: false }, small)).toEqual({ status: 'staged' });
    expect(await t.send({ ops: [big(1)], batchId: 'batch-2', commit: false }, small)).toEqual({ status: 'staged' });
    expect(await t.send({ ops: [big(2, 1)], batchId: 'batch-2', part: 1, commit: false }, small)).toEqual({ status: 'ref_limit' });
    expect(await t.send({ ops: [big(100)], part: 63 }, small)).toMatchObject({ status: 'committed' });
  });
});

describe('a key rotation above the allowance', () => {
  const small = callerOf();
  const paid = callerOf({ entitlement: { ...FREE, storageBytesCap: 100 * 1024 * MIB } });
  const value = (fill: number, size = MIB) => new Uint8Array(size).fill(fill);
  const header = (fill: number, expected: Uint8Array | null) => ({ name: 'h/header', expected: expected && sha256(expected), value: value(fill, 200) });
  /** A vault from a paid plan: 70 MiB of refs, above the 64 MiB of the free one. */
  async function downgraded() {
    const t = setup();
    await t.send({ ops: [header(1, null)] }, paid);
    for (let n = 0; n < 70; n++) expect(await t.send({ ops: [{ name: name(n), expected: null, value: value(1) }] }, paid)).toMatchObject({ status: 'committed' });
    return t;
  }
  /** The batch of rotateVaultKey: every value under a new name, a marker of `size` bytes under the old one, then the header. */
  async function rotate(t: ReturnType<typeof setup>, size: number, last: RefBatchPart['ops']) {
    let part = 0;
    for (let n = 0; n < 70; n++) expect(await t.send({ ops: [{ name: name(1000 + n), expected: null, value: value(2) }], part: part++, commit: false }, small)).toEqual({ status: 'staged' });
    const markers = Array.from({ length: 70 }, (_, n) => ({ name: name(n), expected: sha256(value(1)), value: value(3, size) }));
    return t.send({ ops: [...markers, ...last], part }, small);
  }

  it('works after a downgrade', async () => {
    const t = await downgraded();
    expect(await rotate(t, 120, [header(2, value(1, 200))])).toMatchObject({ status: 'committed' });
  });

  it('may grow by its markers only, and no other batch may grow', async () => {
    const t = await downgraded();
    expect(await rotate(t, 1000, [header(2, value(1, 200))])).toEqual({ status: 'ref_limit' });
    expect(await rotate(t, 120, [])).toEqual({ status: 'ref_limit' });
    expect(await t.send({ ops: [write(5000, 'x'), { name: 'h/header', expected: sha256(value(1, 200)) }] }, small)).toEqual({ status: 'ref_limit' });
  });
});

describe('a batch that is not a rotation', () => {
  const small = callerOf();
  const header = (fill: number, expected: number | null) => ({ name: 'h/header', expected: expected === null ? null : sha256(new Uint8Array(200).fill(expected)), value: new Uint8Array(200).fill(fill) });

  it.each(['an unchanged header', 'a changed header'])('gets no bytes above the allowance for version checks and %s', async (kind) => {
    const t = setup();
    await t.send({ ops: [header(1, null)] }, small);
    for (let n = 0; n < 64; n++) {
      const value = new Uint8Array(n === 0 ? MIB - 200 : MIB).fill(1);
      expect(await t.send({ ops: [{ name: name(n), expected: null, value }] }, small)).toMatchObject({ status: 'committed' });
    }
    const counts = () => t.storage.db.prepare('SELECT refs, ref_bytes, (SELECT COUNT(*) FROM vault_refs) AS found, (SELECT MAX(seq) FROM vault_refs) AS seq FROM vault_meta').get();
    const before = counts();
    expect(before).toMatchObject({ refs: 65, ref_bytes: 64 * MIB });

    const writes = [header(kind === 'a changed header' ? 2 : 1, 1), write(5000, 'x')];
    const checks = Array.from({ length: 998 }, (_, n) => ({ name: name(10_000 + n), expected: null }));
    expect(await t.send({ ops: [...writes, ...checks] }, small)).toEqual({ status: 'ref_limit' });
    expect(await t.send({ ops: writes, commit: false }, small)).toEqual({ status: 'staged' });
    expect(await t.send({ ops: checks, part: 1 }, small)).toEqual({ status: 'ref_limit' });
    expect(counts()).toEqual(before);
    expect(t.staged()).toBe(0);
  });
});

describe('the number of live refs', () => {
  const MONTH_MS = 30 * 86_400_000;
  const free = callerOf();
  const paid = callerOf({ entitlement: { ...FREE, storageBytesCap: 100 * 1024 * MIB, vaultMaxMachines: null } });
  /** Of about the size of a small record; `round` is the number of rotations before. */
  const value = (n: number, round: number) => bytes(`${n} ${round} `.padEnd(120, '.'));
  const marker = (n: number) => bytes(`moved ${n}`.padEnd(93, '.'));
  const nameIn = (n: number, round: number) => name(round * 1_000_000 + n);
  const header = (round: number) => ({ name: 'h/header', expected: round === 0 ? null : sha256(value(0, round - 1)), value: value(0, round) });

  async function sendInParts(t: ReturnType<typeof setup>, ops: RefBatchPart['ops'], caller: typeof free) {
    let part = 0;
    for (; ops.length - part * 500 > 500; part++) {
      const staged = await t.send({ ops: ops.slice(part * 500, (part + 1) * 500), part, commit: false }, caller);
      if (staged.status !== 'staged') return staged;
    }
    return t.send({ ops: ops.slice(part * 500), part }, caller);
  }

  it.each([
    ['of the free plan', 16_666, free],
    ['of a paid plan, after a downgrade', 50_000, paid],
  ])('every vault at its limit can rotate its key: %s', { timeout: 60_000 }, async (_plan, limit, creator) => {
    const t = setup();
    const live = Array.from({ length: limit - 1 }, (_, i) => i + 1);
    const refs = () => t.storage.db.prepare('SELECT refs FROM vault_meta').get()!['refs'];
    const created = await sendInParts(t, [header(0), ...live.map((n) => ({ name: nameIn(n, 0), expected: null, value: value(n, 0) }))], creator);
    expect(created).toMatchObject({ status: 'committed' });
    expect(refs()).toBe(limit);

    for (const caller of [creator, free]) {
      expect(await t.send({ ops: [write(999_999, 'one more')] }, caller)).toEqual({ status: 'ref_limit' });
      expect(await t.send({ ops: [write(999_999, 'one more')], commit: false }, caller)).toEqual({ status: 'staged' });
      expect(await t.send({ ops: [write(999_998, 'and another')], part: 1 }, caller)).toEqual({ status: 'ref_limit' });
      const same = { name: nameIn(1, 0), expected: sha256(value(1, 0)), value: value(1, 0) };
      expect(await t.send({ ops: [same] }, caller), 'a rewrite passes').toMatchObject({ status: 'committed' });
    }

    for (const round of [1, 2]) {
      t.deps.advance(MONTH_MS);
      const rotated = await sendInParts(
        t,
        [
          ...live.map((n) => ({ name: nameIn(n, round), expected: null, value: value(n, round) })),
          ...live.map((n) => ({ name: nameIn(n, round - 1), expected: sha256(value(n, round - 1)), value: marker(n) })),
          header(round),
        ],
        free,
      );
      expect(rotated, `rotation ${round}`).toMatchObject({ status: 'committed' });
      expect(refs()).toBe(limit);
    }
  });
});

describe('a pull', () => {
  it('returns exactly the refs that changed since a sequence number', async () => {
    const t = setup();
    await t.send({ ops: [1, 2, 3, 4, 5].map((n) => write(n, `v${n}`)) });
    const first = await t.pull(0, null);
    expect(first).toMatchObject({ reset: true, more: false });
    expect(first.refs).toHaveLength(5);
    await t.send({ ops: [write(2, 'x', 'v2'), write(4, 'y', 'v4')] });
    await t.send({ ops: [write(6, 'z')] });
    const next = await t.pull(first.refs.at(-1)!.seq, first.vaultId);
    expect(next).toMatchObject({ vaultId: first.vaultId, reset: false, more: false });
    expect(next.refs.map((ref) => ref.name)).toEqual([name(2), name(4), name(6)]);
  });

  it('returns everything with reset when the vault id is not the current one', async () => {
    const t = setup();
    await t.send({ ops: [write(1, 'a'), write(2, 'b')] });
    const pulled = await t.pull(2, 'another-vault');
    expect(pulled.reset).toBe(true);
    expect(pulled.refs).toHaveLength(2);
  });

  it('of a vault that nobody wrote to has no vault id', async () => {
    const t = setup();
    expect(await t.pull(0, null)).toEqual({ status: 'ok', vaultId: null, reset: false, refs: [], more: false });
    expect(await t.pull(7, 'gone')).toMatchObject({ vaultId: null, reset: true, refs: [] });
    await t.send({ ops: [{ name: name(1), expected: null }] });
    expect((await t.pull(0, null)).vaultId, 'a check alone is no write').toBeNull();
  });

  it('ends a page at the number of refs and at the size', async () => {
    const t = setup();
    await t.send({ ops: Array.from({ length: PULL_PAGE_MAX_REFS }, (_, n) => write(n, 'v')) });
    await t.send({ ops: [write(5000, 'last')] });
    const page = await t.pull(0, null);
    expect(page.refs).toHaveLength(PULL_PAGE_MAX_REFS);
    expect(page.more).toBe(true);
    const rest = await t.pull(page.refs.at(-1)!.seq, page.vaultId);
    expect(rest.refs.map((ref) => ref.name)).toEqual([name(5000)]);
    expect(rest.more).toBe(false);

    const large = setup();
    const value = new Uint8Array(1.5 * MIB);
    for (let n = 0; n < 4; n++) await large.send({ ops: [{ name: name(n), expected: null, value }] });
    const limited = await large.pull(0, null);
    expect(limited.refs).toHaveLength(Math.floor(PULL_PAGE_MAX_BYTES / value.length));
    expect(limited.more).toBe(true);
  });
});
