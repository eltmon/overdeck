import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEBHOOK_MAX_BODY_BYTES } from '../../../../services/account/src/billing/webhook.ts';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { billingEnv, postWebhook } from './helpers/billing.ts';
import { call, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

/**
 * The events Creem's test mode sent on 2026-12-30 (PAN-8156), recorded through a second webhook. Ids, e-mail addresses
 * and names are masked; the shape, the states, the dates and our test product ids are Creem's own.
 * File name: `<subscription>-<order of arrival>-<event type>.json`.
 */
const FIXTURES = join(__dirname, '../../../fixtures/creem');
const PRODUCTS = {
  anywhere_monthly: 'prod_6cFANZraDl7SbmM1YNIqP6',
  anywhere_monthly_relay: 'prod_3yupOPlIXtuajyRm28aAIs',
  anywhere_annual: 'prod_5uPU3owr4Mjf5uF9OQNuc1',
  anywhere_annual_relay: 'prod_5Z0CKe7vxkh8BcWsnKgJlt',
  founding_annual: 'prod_gvnQshl9t9b7wyw9IQCln',
  founding_annual_relay: 'prod_41J8O4yikapxjnBIzM0VQa',
};
/** Shortly after the last recorded event. */
const NOW = Date.UTC(2026, 11, 30, 22);
const ENV_A = '11111111-2222-4333-8444-555555555555';

interface Recorded {
  file: string;
  body: string;
  event: { created_at: number; object: { metadata?: { overdeck_user_id?: string }; subscription?: { metadata?: { overdeck_user_id?: string } } } };
}

function recorded(name: string): Recorded[] {
  return readdirSync(FIXTURES)
    .filter((file) => file.startsWith(`${name}-`))
    .sort()
    .map((file) => {
      const body = readFileSync(join(FIXTURES, file), 'utf8');
      return { file, body, event: JSON.parse(body) as Recorded['event'] };
    });
}

/** Sends the events in this order and answers what the account then has. */
async function planAfter(events: readonly Recorded[]) {
  const env = makeEnv(billingEnv({ CREEM_PRODUCTS: JSON.stringify(PRODUCTS) }));
  const deps = makeDeps({ now: NOW });
  const rc = makeRc({ env, deps });
  const { object } = events[0]!.event;
  const userId = (object.metadata ?? object.subscription?.metadata)?.overdeck_user_id;
  if (userId === undefined) throw new Error(`no account id in ${events[0]!.file}`);
  await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind(userId, 100, 'buyer', NOW).run();
  await addGrant(rc, 100, 'buyer', {}, 'admin-add');
  await env.DB.prepare("UPDATE grants SET entitlement = 'free' WHERE github_id = 100").run();

  for (const { file, body } of events) {
    expect((await postWebhook(env, deps, body)).status, file).toBe(200);
  }

  const device = await mintDevice(rc, userId, 'linux-x64', ENV_A);
  const me = (await (await call('GET', '/v1/me', { env, deps, headers: { Authorization: `Bearer ${device.token}` } })).json()) as {
    entitlement: { plan: string; relay: boolean };
  };
  const rows = (await env.DB.prepare('SELECT product_key, status, paid_through, founding FROM subscriptions').all()).results;
  return { plan: me.entitlement.plan, relay: me.entitlement.relay, rows };
}

const STORIES = [
  { name: 'monthly-relay', events: 2, relay: true, row: { product_key: 'anywhere_monthly_relay', status: 'active', founding: 0 } },
  { name: 'relay-removed', events: 5, relay: false, row: { product_key: 'anywhere_annual', status: 'scheduled_cancel', founding: 0 } },
  { name: 'relay-added', events: 7, relay: true, row: { product_key: 'anywhere_annual_relay', status: 'canceled', founding: 0 } },
  { name: 'founding-cancelled', events: 3, relay: false, row: { product_key: 'founding_annual', status: 'canceled', founding: 1 } },
];

describe("events recorded in Creem's test mode (PAN-8156)", () => {
  it('every recorded event belongs to one of the stories and is far below the size limit', () => {
    expect(readdirSync(FIXTURES)).toHaveLength(STORIES.reduce((sum, story) => sum + story.events, 0));
    for (const { name } of STORIES) for (const { file, body } of recorded(name)) expect(Buffer.byteLength(body), file).toBeLessThan(WEBHOOK_MAX_BODY_BYTES / 8);
  });

  it.each(STORIES)('$name: once, twice and in reverse order end with the same plan', async ({ name, events: count, relay, row }) => {
    const events = recorded(name);
    expect(events).toHaveLength(count);
    // The files are in the order of arrival.
    expect(events.map(({ event }) => event.created_at)).toEqual(events.map(({ event }) => event.created_at).sort((a, b) => a - b));

    const once = await planAfter(events);
    expect(once).toEqual({ plan: 'anywhere', relay, rows: [expect.objectContaining(row)] });
    expect(await planAfter(events.flatMap((event) => [event, event]))).toEqual(once);
    expect(await planAfter([...events].reverse())).toEqual(once);
  });
});
