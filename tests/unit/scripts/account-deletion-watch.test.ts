import { describe, expect, it, vi } from 'vitest';

import { alertFor, billingAlertFor, raiseAlert, readBilling, readDeletions } from '../../../scripts/ci/account-deletion-watch.mjs';

const answer = (status: number, body: unknown) => () => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

async function read(respond: () => Promise<Response>) {
  const fetchImpl = vi.fn(respond);
  const sleep = vi.fn(async (_ms: number) => {});
  return { state: await readDeletions(fetchImpl, sleep), tries: fetchImpl.mock.calls.length, waits: sleep.mock.calls.map((c) => c[0]) };
}

describe('account-deletion-watch (PAN-7698)', () => {
  it('reads the boolean on the first try', async () => {
    expect(await read(answer(200, { ok: true, overdue: false }))).toEqual({ state: 'ok', tries: 1, waits: [] });
    expect(await read(answer(200, { ok: true, overdue: true }))).toEqual({ state: 'overdue', tries: 1, waits: [] });
  });

  it('treats 404 as not deployed, without a retry and without an issue', async () => {
    expect(await read(answer(404, { error: 'not_found' }))).toEqual({ state: 'not-deployed', tries: 1, waits: [] });
    expect(alertFor('not-deployed')).toBeNull();
    expect(alertFor('ok')).toBeNull();
  });

  it('tries three times, ten seconds apart, before it reports unreadable', async () => {
    const failures = [
      () => Promise.reject(new Error('network')),
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      answer(500, { error: 'internal_error' }),
      answer(200, 'not json'),
      answer(200, { ok: true }),
      answer(200, { ok: true, overdue: 'yes' }),
    ];
    for (const respond of failures) {
      expect(await read(respond)).toEqual({ state: 'unreadable', tries: 3, waits: [10_000, 10_000] });
    }
  });

  it('uses the answer of a later try', async () => {
    const replies = [answer(503, {}), answer(200, { ok: true, overdue: false })];
    expect(await read(() => replies.shift()!())).toEqual({ state: 'ok', tries: 2, waits: [10_000] });
  });

  it('opens one of two fixed issues that hold nothing from the answer', async () => {
    const secret = 'u-1234-secret';
    const overdue = await read(answer(200, { ok: true, overdue: true, userId: secret }));
    const unreadable = await read(answer(500, secret));
    const alerts = [alertFor(overdue.state), alertFor(unreadable.state)];
    expect(alerts.map((a) => a?.title)).toEqual([
      'overdeck.ai: an account deletion is older than 24 hours',
      'overdeck.ai: account deletions cannot be checked',
    ]);
    for (const alert of alerts) {
      expect(alert?.body).toContain('Account deletions in progress');
      expect(JSON.stringify(alert)).not.toContain(secret);
    }
  });

  it('creates one issue for the repository owner, and nothing while an open issue has the title', () => {
    const alert = alertFor('overdue')!;
    const run = (open: Array<{ number: number; title: string }>) => {
      const gh = vi.fn((..._args: string[]) => JSON.stringify(open));
      raiseAlert(alert, 'eltmon/overdeck', gh);
      return gh.mock.calls.filter((args) => args[1] === 'create');
    };
    expect(run([{ number: 1, title: 'overdeck.ai: something else' }])).toEqual([
      ['issue', 'create', '--repo', 'eltmon/overdeck', '--title', alert.title, '--body', alert.body, '--assignee', 'eltmon'],
    ]);
    expect(run([{ number: 2, title: alert.title }])).toEqual([]);
  });
});

describe('the payment webhook check of the same watch (PAN-8156)', () => {
  const readState = (respond: () => Promise<Response>) => {
    const fetchImpl = vi.fn(respond);
    return readBilling(fetchImpl, async () => {}).then((state) => ({ state, urls: fetchImpl.mock.calls.map((c) => String((c as unknown[])[0])) }));
  };

  it('reads its own address and its own boolean', async () => {
    expect(await readState(answer(200, { ok: true, failing: true }))).toEqual({ state: 'failing', urls: ['https://account.overdeck.ai/healthz/billing'] });
    expect((await readState(answer(200, { ok: true, failing: false }))).state).toBe('ok');
    expect((await readState(answer(200, { ok: true, overdue: false }))).state).toBe('unreadable');
    expect((await readState(answer(404, {}))).state).toBe('not-deployed');
    expect(billingAlertFor('ok')).toBeNull();
    expect(billingAlertFor('not-deployed')).toBeNull();
  });

  it('opens one issue without an id, and no second one while it is open', async () => {
    const ids = { user: 'u-secret', subscription: 'sub_secret', checkout: 'ch_secret' };
    const { state } = await readState(answer(200, { ok: true, failing: true, ...ids }));
    const alert = billingAlertFor(state)!;
    expect(alert.title).toBe('overdeck.ai: payment webhooks from Creem are failing');
    for (const id of Object.values(ids)) expect(JSON.stringify(alert)).not.toContain(id);
    expect(alert.title).not.toBe(alertFor('overdue')?.title);
    expect(billingAlertFor('unreadable')?.title).not.toBe(alertFor('unreadable')?.title);

    const creates = (open: Array<{ number: number; title: string }>) => {
      const gh = vi.fn((..._args: string[]) => JSON.stringify(open));
      raiseAlert(alert, 'eltmon/overdeck', gh);
      return gh.mock.calls.filter((args) => args[1] === 'create').length;
    };
    expect(creates([])).toBe(1);
    expect(creates([{ number: 3, title: alert.title }])).toBe(0);
  });
});
