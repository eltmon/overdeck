/**
 * The logic of creem-setup.ts (PAN-8156 WI-2): find, compare and create Overdeck's products and webhook at Creem.
 *
 * It never changes a product. `POST /v1/products` with a known `external_id` is an update at Creem, and a new price
 * there is a new version of the product, so every create carries `If-None-Match: *`. Everything is read and compared
 * before the first write. Every line goes through `redact`, so neither the API key nor the webhook secret is printed.
 */
import { PLAN_NOT_YET_TEXT, PLAN_TODAY_TEXT, PRODUCT_KEYS, PRODUCTS, TAX_CATEGORY, TAX_MODE, type ProductKey } from '../../services/account/src/billing/catalog.ts';
import { SUBSCRIPTION_EVENTS } from '../../services/account/src/billing/subscriptions.ts';

export type Mode = 'test' | 'live';

export const USAGE = 'CREEM_API_KEY=... npx tsx scripts/anywhere/creem-setup.ts --mode test|live [--check] [--daily] [--install-secret]';

const TARGETS: Record<Mode, { api: string; webhookUrl: string; creemMode: string }> = {
  test: { api: 'https://test-api.creem.io', webhookUrl: 'https://account-test.overdeck.ai/webhooks/creem', creemMode: 'test' },
  live: { api: 'https://api.creem.io', webhookUrl: 'https://account.overdeck.ai/webhooks/creem', creemMode: 'prod' },
};
const TEST_KEY_PREFIX = 'creem_test_';
const TIMEOUT_MS = 20_000;
const ERROR_MAX = 300;

export const WEBHOOK_EVENTS: readonly string[] = ['checkout.completed', ...SUBSCRIPTION_EVENTS];
const DAILY = 'overdeck_test_daily';

export interface SetupOptions {
  mode: Mode;
  check: boolean;
  daily: boolean;
  installSecret: boolean;
}

export interface SetupDeps {
  apiKey: string | undefined;
  fetch: typeof fetch;
  print: (line: string) => void;
  /** Stores CREEM_WEBHOOK_SECRET in the account Worker; returns Wrangler's output. */
  putSecret: (secret: string, mode: Mode) => Promise<{ ok: boolean; output: string }>;
}

/** Null for anything but the known flags. The caller prints the usage and never the arguments. */
export function parseArgs(argv: readonly string[]): SetupOptions | null {
  const options = { check: false, daily: false, installSecret: false };
  let mode: Mode | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') {
      const value = argv[++i];
      if (value !== 'test' && value !== 'live') return null;
      mode = value;
    } else if (arg === '--check') options.check = true;
    else if (arg === '--daily') options.daily = true;
    else if (arg === '--install-secret') options.installSecret = true;
    else return null;
  }
  // The daily product exists only for the failed-renewal test, and a check writes nothing, so no secret either.
  if (mode === null || (options.daily && mode === 'live') || (options.check && options.installSecret)) return null;
  return { mode, ...options };
}

type Json = Record<string, unknown>;

interface ProductSpec {
  externalId: string;
  name: string;
  priceCents: number;
  period: 'every-day' | 'every-month' | 'every-year';
}

const DESCRIPTION = `${PLAN_TODAY_TEXT} ${PLAN_NOT_YET_TEXT}`;

function specOf(key: ProductKey): ProductSpec {
  const product = PRODUCTS[key];
  return { externalId: `overdeck_${key}`, name: product.label, priceCents: product.priceCents, period: product.interval === 'month' ? 'every-month' : 'every-year' };
}

const DAILY_SPEC: ProductSpec = { externalId: DAILY, name: 'Anywhere, daily (test only)', priceCents: 1000, period: 'every-day' };

/** The fields that decide what a buyer is charged, as sent on create. */
function chargeFields(spec: ProductSpec): Json {
  return { price: spec.priceCents, currency: 'USD', billing_type: 'recurring', billing_period: spec.period, tax_mode: TAX_MODE, tax_category: TAX_CATEGORY };
}

function differences(expected: Json, found: Json): string[] {
  return Object.entries(expected)
    .filter(([field, value]) => found[field] !== value)
    .map(([field, value]) => `${field}: expected ${JSON.stringify(value)}, found ${JSON.stringify(found[field]) ?? 'nothing'}`);
}

/** Ends the run with a message and exit code 1. */
class Stop extends Error {}

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idIn(value: Json, what: string): string {
  if (typeof value.id !== 'string' || value.id === '') throw new Stop(`Creem returned ${what} without an id`);
  return value.id;
}

/** Runs the setup and returns the exit code. */
export async function runCreemSetup(options: SetupOptions, deps: SetupDeps): Promise<0 | 1> {
  const target = TARGETS[options.mode];
  const secrets: string[] = [];
  const redact = (text: string): string => secrets.reduce((out, secret) => out.replaceAll(secret, '[hidden]'), text);
  const print = (line: string): void => deps.print(redact(line));

  const apiKey = (deps.apiKey ?? '').trim();
  if (apiKey === '') {
    print('CREEM_API_KEY is not set.');
    return 1;
  }
  secrets.push(apiKey);
  if (apiKey.startsWith(TEST_KEY_PREFIX) !== (options.mode === 'test')) {
    print(options.mode === 'live' ? '--mode live needs a live key, but CREEM_API_KEY is a test key.' : `--mode test needs a key that starts with ${TEST_KEY_PREFIX}.`);
    return 1;
  }

  const request = async (method: 'GET' | 'POST', path: string, body?: Json, headers: Record<string, string> = {}): Promise<Json> => {
    let status: number;
    let text: string;
    try {
      const res = await deps.fetch(`${target.api}${path}`, {
        method,
        headers: { 'x-api-key': apiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch (error) {
      throw new Stop(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Hide first, then cut: a cut inside the key would leave a part of it.
    if (status < 200 || status > 299) throw new Stop(`${method} ${path}: Creem answered ${status} ${redact(text).slice(0, ERROR_MAX)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isJson(parsed)) throw new Stop(`${method} ${path}: Creem answered with something that is not a JSON object`);
    return parsed;
  };

  const itemsOf = (page: Json, path: string): Json[] => {
    if (!Array.isArray(page.items)) throw new Stop(`GET ${path}: Creem answered without a list`);
    return page.items.filter(isJson);
  };

  const findProduct = async (spec: ProductSpec): Promise<Json | null> => {
    const path = `/v1/products/search?external_id=${encodeURIComponent(spec.externalId)}`;
    return itemsOf(await request('GET', path), path).find((item) => item.external_id === spec.externalId) ?? null;
  };

  const findWebhooks = async (): Promise<Json[]> => {
    const found: Json[] = [];
    for (let page = 1; ; page++) {
      const path = `/v1/webhooks?page_number=${page}&page_size=50`;
      const answer = await request('GET', path);
      found.push(...itemsOf(answer, path).filter((item) => item.url === target.webhookUrl));
      const total = isJson(answer.pagination) ? answer.pagination.total_pages : undefined;
      if (typeof total !== 'number') throw new Stop(`GET ${path}: Creem answered without a page count`);
      if (page >= total) return found;
    }
  };

  /** Read and compare everything. Returns null when something differs. */
  const readAll = async (specs: readonly ProductSpec[]): Promise<{ products: Map<string, string>; webhookId: string | null } | null> => {
    const products = new Map<string, string>();
    let refused = false;
    const refuse = (what: string, lines: readonly string[]): void => {
      refused = true;
      for (const line of lines) print(`DIFFERENT ${what}: ${line}`);
    };
    for (const spec of specs) {
      const found = await findProduct(spec);
      if (found === null) {
        print(`missing   ${spec.externalId}`);
        continue;
      }
      const lines = differences({ ...chargeFields(spec), status: 'active', mode: target.creemMode }, found);
      if (lines.length > 0) refuse(spec.externalId, lines);
      else print(`ok        ${spec.externalId}`);
      // Texts charge nobody, so they do not stop the run, but the buyer reads them on Creem's checkout.
      for (const line of differences({ name: spec.name, description: DESCRIPTION }, found)) print(`note      ${spec.externalId}: ${line}`);
      products.set(spec.externalId, idIn(found, spec.externalId));
    }

    const webhooks = await findWebhooks();
    const webhook = webhooks[0];
    if (webhook === undefined) print(`missing   webhook ${target.webhookUrl}`);
    else if (webhooks.length > 1) refuse('webhook', [`expected one for ${target.webhookUrl}, found ${webhooks.length}`]);
    else {
      const lines = differences({ status: 'enabled', mode: target.creemMode }, webhook);
      const events = Array.isArray(webhook.events) ? webhook.events : [];
      // An empty list means every event type at Creem.
      const lacking = events.length === 0 ? [] : WEBHOOK_EVENTS.filter((event) => !events.includes(event));
      if (lacking.length > 0) lines.push(`events: missing ${lacking.join(', ')}`);
      if (lines.length > 0) refuse('webhook', lines);
      else print('ok        webhook');
    }
    return refused ? null : { products, webhookId: webhook === undefined ? null : idIn(webhook, 'a webhook') };
  };

  try {
    const specs = [...PRODUCT_KEYS.map(specOf), ...(options.daily ? [DAILY_SPEC] : [])];
    const state = await readAll(specs);
    if (state === null) {
      print('Nothing was written. Correct this in the Creem dashboard, then run the script again.');
      return 1;
    }
    const { products } = state;
    let { webhookId } = state;

    if (options.check) {
      if (products.size < specs.length || webhookId === null) {
        print('Nothing was written. Run the script without --check to create what is missing.');
        return 1;
      }
    } else {
      for (const spec of specs) {
        if (products.has(spec.externalId)) continue;
        const created = await request(
          'POST',
          '/v1/products',
          { name: spec.name, description: DESCRIPTION, external_id: spec.externalId, ...chargeFields(spec) },
          { 'If-None-Match': '*' },
        );
        products.set(spec.externalId, idIn(created, spec.externalId));
        print(`created   ${spec.externalId}`);
      }
      if (webhookId === null) {
        const created = await request('POST', '/v1/webhooks', {
          url: target.webhookUrl,
          delivery_mode: 'http',
          name: `Overdeck account service (${options.mode})`,
          events: [...WEBHOOK_EVENTS],
        });
        webhookId = idIn(created, 'a webhook');
        print('created   webhook');
      }
    }

    if (options.installSecret && webhookId !== null) {
      const { secret } = await request('GET', `/v1/webhooks/${encodeURIComponent(webhookId)}/secret`);
      if (typeof secret !== 'string' || secret === '') throw new Stop('Creem returned no webhook secret');
      secrets.push(secret);
      const stored = await deps.putSecret(secret, options.mode);
      if (!stored.ok) throw new Stop(`wrangler could not store CREEM_WEBHOOK_SECRET: ${stored.output}`);
      print('stored    CREEM_WEBHOOK_SECRET');
    }

    const ids = Object.fromEntries(PRODUCT_KEYS.map((key) => [key, products.get(specOf(key).externalId)]));
    print(`CREEM_PRODUCTS=${JSON.stringify(ids)}`);
    if (options.daily) {
      print('Only for the failed-renewal case: the daily product stands for anywhere_monthly.');
      print(`CREEM_PRODUCTS=${JSON.stringify({ ...ids, anywhere_monthly: products.get(DAILY) })}`);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    print(`FAILED    ${error.message}`);
    return 1;
  }
}
