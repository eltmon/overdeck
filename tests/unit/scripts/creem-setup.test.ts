/** PAN-8156 WI-2: creem-setup against a fake Creem that keeps products and webhooks in memory. */
import { describe, expect, it } from 'vitest';
import { parseArgs, runCreemSetup, WEBHOOK_EVENTS, type Mode, type SetupOptions } from '../../../scripts/anywhere/creem-setup-lib.ts';
import { parseBillingConfig, PLAN_NOT_YET_TEXT, PLAN_TODAY_TEXT } from '../../../services/account/src/billing/catalog.ts';
import type { Env } from '../../../services/account/src/env.ts';

const TEST_KEY = 'creem_test_0123456789abcdef';
const LIVE_KEY = 'creem_0123456789abcdef';
const SECRET = 'whsec_very_secret_value';
const TEST_URL = 'https://account-test.overdeck.ai/webhooks/creem';

type Row = Record<string, unknown>;

/** `answer` replaces the fake's answer to a request when it returns one. */
function fakeCreem(mode: Mode = 'test', answer: (method: string, path: string) => Response | null = () => null) {
  const products: Row[] = [];
  const webhooks: Row[] = [];
  const requests: Array<{ method: string; url: string; headers: Headers; body: Row | null }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Row) : null;
    const headers = new Headers(init.headers);
    requests.push({ method, url: input, headers, body });
    const replaced = answer(method, url.pathname);
    if (replaced) return replaced;
    const creemMode = mode === 'live' ? 'prod' : 'test';
    if (method === 'GET' && url.pathname === '/v1/products/search') {
      return json({ items: products.filter((p) => p.external_id === url.searchParams.get('external_id')), pagination: { total_pages: 1 } });
    }
    if (method === 'POST' && url.pathname === '/v1/products') {
      if (products.some((p) => p.external_id === body?.external_id)) return json({ code: 'precondition_failed' }, 412);
      const created = { ...body, id: `prod_${products.length + 1}`, status: 'active', mode: creemMode };
      products.push(created);
      return json(created);
    }
    if (method === 'GET' && url.pathname === '/v1/webhooks') {
      // One webhook a page, so a run that reads only the first page does not see ours.
      const page = Number(url.searchParams.get('page_number'));
      return json({ items: webhooks.slice(page - 1, page), pagination: { total_pages: webhooks.length } });
    }
    if (method === 'POST' && url.pathname === '/v1/webhooks') {
      const created = { ...body, id: `wh_${webhooks.length + 1}`, status: 'enabled', mode: creemMode };
      webhooks.push(created);
      return json({ ...created, secret: SECRET });
    }
    if (method === 'GET' && /^\/v1\/webhooks\/[^/]+\/secret$/.test(url.pathname)) return json({ secret: SECRET });
    return json({ error: 'unrouted' }, 500);
  }) as typeof fetch;
  return { products, webhooks, requests, fetch: fetchFn, writes: () => requests.filter((r) => r.method !== 'GET') };
}

type FakeCreem = ReturnType<typeof fakeCreem>;

async function run(creem: FakeCreem, options: Partial<SetupOptions> = {}, apiKey: string | undefined = TEST_KEY, wrangler = { ok: true, output: '' }) {
  const lines: string[] = [];
  const stored: Array<{ secret: string; mode: Mode }> = [];
  const code = await runCreemSetup(
    { mode: 'test', check: false, daily: false, installSecret: false, ...options },
    { apiKey, fetch: creem.fetch, print: (line) => lines.push(line), putSecret: async (secret, mode) => { stored.push({ secret, mode }); return wrangler; } },
  );
  const output = lines.join('\n');
  expect(output).not.toContain(SECRET);
  if (apiKey) expect(output).not.toContain(apiKey);
  return { code, output, stored, values: lines.filter((l) => l.startsWith('CREEM_PRODUCTS=')).map((l) => l.slice('CREEM_PRODUCTS='.length)) };
}

const config = (products: string | undefined) =>
  parseBillingConfig({ CREEM_API_KEY: 'k', CREEM_WEBHOOK_SECRET: 's', CREEM_API_BASE: 'https://test-api.creem.io', CREEM_PRODUCTS: products } as Env);

describe('creem-setup (PAN-8156)', () => {
  it('creates six products and one webhook, and a second run writes nothing and prints the same value', async () => {
    const creem = fakeCreem();
    const first = await run(creem);
    expect(first.code).toBe(0);
    expect(creem.products).toHaveLength(6);
    expect(creem.webhooks).toEqual([expect.objectContaining({ url: TEST_URL, delivery_mode: 'http', events: WEBHOOK_EVENTS })]);
    expect(WEBHOOK_EVENTS).toHaveLength(11);
    expect(first.values).toHaveLength(1);
    expect(config(first.values[0])?.productIds.anywhere_monthly).toBe(creem.products[0]?.id);

    const writes = creem.writes().length;
    const second = await run(creem);
    expect(second.code).toBe(0);
    expect(second.values).toEqual(first.values);
    expect(creem.writes()).toHaveLength(writes);
  });

  it('sends the price, the tax and the two texts, creates only, and talks to the test API', async () => {
    const creem = fakeCreem();
    await run(creem);
    const relay = creem.writes().find((r) => r.body?.external_id === 'overdeck_founding_annual_relay');
    expect(relay?.body).toEqual({
      external_id: 'overdeck_founding_annual_relay', name: 'Anywhere with the relay, founding price', description: `${PLAN_TODAY_TEXT} ${PLAN_NOT_YET_TEXT}`,
      price: 9000, currency: 'USD', billing_type: 'recurring', billing_period: 'every-year', tax_mode: 'exclusive', tax_category: 'saas',
    });
    expect(relay?.headers.get('if-none-match')).toBe('*');
    expect(new Set(creem.requests.map((r) => new URL(r.url).origin))).toEqual(new Set(['https://test-api.creem.io']));
  });

  it.each([
    ['price', 999, 1000],
    ['currency', 'EUR', 'USD'],
    ['billing_type', 'onetime', 'recurring'],
    ['billing_period', 'every-year', 'every-month'],
    ['tax_mode', 'inclusive', 'exclusive'],
    ['tax_category', 'ebooks', 'saas'],
    ['status', 'archived', 'active'],
    ['mode', 'prod', 'test'],
  ])('refuses a product with another %s and writes nothing, although others are missing', async (field, found, expected) => {
    const creem = fakeCreem();
    await run(creem);
    creem.products.splice(1);
    creem.products[0]![field] = found;
    const writes = creem.writes().length;
    const result = await run(creem);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`overdeck_anywhere_monthly: ${field}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(found)}`);
    expect(result.values).toEqual([]);
    expect(creem.writes()).toHaveLength(writes);
  });

  it('mentions a changed description without refusing', async () => {
    const creem = fakeCreem();
    await run(creem);
    creem.products[0]!.description = 'An older text';
    const result = await run(creem);
    expect(result.code).toBe(0);
    expect(result.output).toContain('note      overdeck_anywhere_monthly: description: expected');
  });

  it.each([
    ['disabled', (w: Row) => { w.status = 'disabled'; }, 'status: expected "enabled", found "disabled"'],
    ['without an event', (w: Row) => { w.events = WEBHOOK_EVENTS.filter((e) => e !== 'subscription.paid'); }, 'events: missing subscription.paid'],
  ])('refuses a webhook that is %s, before it creates a product', async (_name, change, text) => {
    const creem = fakeCreem();
    await run(creem);
    // Ours is on the second page.
    creem.webhooks.unshift({ id: 'wh_other', url: 'https://elsewhere.example/hook', status: 'enabled', mode: 'test', events: [] });
    change(creem.webhooks[1]!);
    creem.products.splice(0);
    const writes = creem.writes().length;
    const result = await run(creem);
    expect(result.code).toBe(1);
    expect(result.output).toContain(text);
    expect(creem.writes()).toHaveLength(writes);
  });

  it('refuses two webhooks for the same address, because only one secret can be right', async () => {
    const creem = fakeCreem();
    await run(creem);
    creem.webhooks.push({ ...creem.webhooks[0], id: 'wh_copy' });
    const result = await run(creem);
    expect(result.code).toBe(1);
    expect(result.output).toContain('found 2');
  });

  it('--check writes nothing: exit 1 while something is missing, 0 when all is right', async () => {
    const creem = fakeCreem();
    expect((await run(creem, { check: true })).code).toBe(1);
    expect(creem.writes()).toEqual([]);
    await run(creem);
    const writes = creem.writes().length;
    const checked = await run(creem, { check: true });
    expect(checked.code).toBe(0);
    expect(checked.values).toHaveLength(1);
    expect(creem.writes()).toHaveLength(writes);
  });

  it('--daily adds the daily product and prints a second value in which it stands for the monthly plan', async () => {
    const creem = fakeCreem();
    const { values } = await run(creem, { daily: true });
    const daily = creem.products.find((p) => p.external_id === 'overdeck_test_daily');
    expect(daily).toMatchObject({ price: 1000, billing_period: 'every-day' });
    expect(values).toHaveLength(2);
    const [normal, forTheTest] = values.map((v) => config(v)?.productIds);
    expect(forTheTest).toEqual({ ...normal, anywhere_monthly: daily?.id });
    expect(Object.values(normal ?? {})).not.toContain(daily?.id);
  });

  it('--install-secret hands the secret to wrangler and hides it when wrangler repeats it', async () => {
    const creem = fakeCreem();
    const result = await run(creem, { installSecret: true });
    expect(result).toMatchObject({ code: 0, stored: [{ secret: SECRET, mode: 'test' }] });
    const failed = await run(creem, { installSecret: true }, TEST_KEY, { ok: false, output: `bad value ${SECRET}` });
    expect(failed.code).toBe(1);
    expect(failed.output).toContain('bad value [hidden]');
  });

  it('a refused key ends the run without a write, and Creem repeating the key does not print it', async () => {
    const creem = fakeCreem('test', () => new Response(`no such key ${TEST_KEY}`, { status: 401 }));
    const result = await run(creem);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Creem answered 401 no such key [hidden]');
    expect(creem.writes()).toEqual([]);
  });

  it('hides a key that stands where a long error text is cut', async () => {
    const creem = fakeCreem('test', () => new Response('x'.repeat(290) + TEST_KEY, { status: 500 }));
    expect((await run(creem)).output).not.toContain(TEST_KEY.slice(0, 8));
  });

  it.each([
    ['live', TEST_KEY],
    ['test', LIVE_KEY],
    ['test', undefined],
    ['live', '  '],
  ] as const)('--mode %s with the key %s sends no request', async (mode, apiKey) => {
    const creem = fakeCreem(mode);
    const lines: string[] = [];
    const code = await runCreemSetup(
      { mode, check: false, daily: false, installSecret: false },
      { apiKey, fetch: creem.fetch, print: (line) => lines.push(line), putSecret: async () => ({ ok: true, output: '' }) },
    );
    expect(code).toBe(1);
    expect(creem.requests).toEqual([]);
    expect(lines).toHaveLength(1);
  });

  it('--mode live uses the live API, the live address and the mode Creem calls prod', async () => {
    const creem = fakeCreem('live');
    expect((await run(creem, { mode: 'live' }, LIVE_KEY)).code).toBe(0);
    expect((await run(creem, { mode: 'live', check: true }, LIVE_KEY)).code).toBe(0);
    expect(creem.webhooks[0]?.url).toBe('https://account.overdeck.ai/webhooks/creem');
    expect(new Set(creem.requests.map((r) => new URL(r.url).origin))).toEqual(new Set(['https://api.creem.io']));
  });
});

describe('creem-setup arguments', () => {
  it('reads the known flags', () => {
    expect(parseArgs(['--mode', 'test', '--daily', '--install-secret'])).toEqual({ mode: 'test', check: false, daily: true, installSecret: true });
    expect(parseArgs(['--check', '--mode', 'live'])).toEqual({ mode: 'live', check: true, daily: false, installSecret: false });
  });

  it.each([
    [[]],
    [['--mode']],
    [['--mode', 'prod']],
    [['--mode', 'live', '--daily']],
    [['--mode', 'test', '--check', '--install-secret']],
    [['--mode', 'test', '--api-key', TEST_KEY]],
    [['--mode', 'test', '--secret', SECRET]],
    [['--mode', 'test', TEST_KEY]],
  ])('refuses %j', (argv) => {
    expect(parseArgs(argv)).toBeNull();
  });
});
