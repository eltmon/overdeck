/**
 * PAN-8156 FR-1: the test deployment shares nothing with the live one. Wrangler inherits some keys into an
 * environment (`routes` among them) and silently leaves out others, so both mistakes are checked here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';

type Json = Record<string, unknown>;

const configOf = (service: 'account' | 'connect') =>
  parse(readFileSync(join(__dirname, `../../../../services/${service}/wrangler.jsonc`), 'utf8')) as Json;

/** Live values that must not stand in a test environment, from the live part itself. */
function liveNames(live: Json): string[] {
  const names = [String(live.name)];
  for (const route of (live.routes as Json[]) ?? []) names.push(String(route.pattern));
  for (const db of (live.d1_databases as Json[]) ?? []) names.push(String(db.database_id), String(db.database_name));
  for (const service of (live.services as Json[]) ?? []) names.push(String(service.service));
  for (const object of ((live.durable_objects as Json)?.bindings as Json[]) ?? []) if (object.script_name) names.push(String(object.script_name));
  for (const limit of (live.ratelimits as Json[]) ?? []) names.push(String(limit.namespace_id));
  for (const value of Object.values((live.vars as Json) ?? {})) if (URL.canParse(String(value)) && String(value).startsWith('https:')) names.push(new URL(String(value)).host);
  return names;
}

function bindingNames(config: Json): string[] {
  return [
    ...((config.d1_databases as Json[]) ?? []).map((b) => String(b.binding)),
    ...((config.services as Json[]) ?? []).map((b) => String(b.binding)),
    ...((((config.durable_objects as Json)?.bindings as Json[]) ?? []).map((b) => String(b.name))),
    ...((config.ratelimits as Json[]) ?? []).map((b) => String(b.name)),
  ];
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

/** Every host is a test host, or belongs to a service that knows no test and live. */
const SHARED_HOSTS = new Set(['stun.cloudflare.com']);

function problems(live: Json, test: Json | undefined): string[] {
  if (!test) return ['env.test is missing'];
  const found: string[] = [];
  if (!Array.isArray(test.routes) || test.routes.length === 0) found.push('env.test has no routes of its own');
  if (test.name === undefined) found.push('env.test has no name of its own');
  const values = strings(test);
  for (const name of liveNames(live)) {
    if (values.some((value) => value === name || (URL.canParse(value) && new URL(value).host === name))) found.push(`env.test names the live ${name}`);
  }
  for (const value of values) {
    if (/\.overdeck\.ai/.test(value) && !/-test\.overdeck\.ai/.test(value) && !SHARED_HOSTS.has(value)) found.push(`env.test names the host ${value}`);
  }
  for (const name of bindingNames(live)) if (!bindingNames(test).includes(name)) found.push(`env.test lacks the binding ${name}`);
  return found;
}

describe.each(['account', 'connect'] as const)('the test environment of the %s Worker (PAN-8156)', (service) => {
  const config = configOf(service);
  const { env, ...live } = config as Json & { env?: { test?: Json } };

  it('names nothing of the live deployment and has all its bindings', () => {
    expect(problems(live, env?.test)).toEqual([]);
  });

  it('the check notices each mistake', () => {
    const test = env!.test!;
    const without = (key: string) => Object.fromEntries(Object.entries(test).filter(([name]) => name !== key));
    expect(problems(live, undefined)).toEqual(['env.test is missing']);
    expect(problems(live, without('routes'))).toContain('env.test has no routes of its own');
    expect(problems(live, { ...test, routes: live.routes })).toContain(`env.test names the live ${service}.overdeck.ai`);
    expect(problems(live, { ...test, name: live.name })).toContain(`env.test names the live overdeck-${service}`);
    expect(problems(live, { ...test, vars: { X: 'https://share.overdeck.ai/x' } })).toContain('env.test names the host https://share.overdeck.ai/x');
    expect(problems(live, without('durable_objects'))).toContain('env.test lacks the binding DIRECTORY');
    if (service === 'account') {
      expect(problems(live, { ...test, d1_databases: live.d1_databases }).some((p) => p.startsWith('env.test names the live'))).toBe(true);
      expect(problems(live, { ...test, vars: live.vars })).toContain('env.test names the live api.creem.io');
    } else {
      expect(problems(live, { ...test, services: live.services })).toContain('env.test names the live overdeck-account');
      expect(problems(live, { ...test, ratelimits: live.ratelimits })).toContain('env.test names the live 1101');
      expect(problems(live, without('services'))).toContain('env.test lacks the binding ACCOUNT');
    }
  });
});

describe('the two test Workers (PAN-8156)', () => {
  const account = (configOf('account').env as { test: Json }).test;
  const connect = (configOf('connect').env as { test: Json }).test;

  it('point at each other and at the Creem test API', () => {
    expect((connect.services as Json[])[0]!.service).toBe(account.name);
    expect(((account.durable_objects as Json).bindings as Json[])[0]!.script_name).toBe(connect.name);
    expect((account.vars as Json).CREEM_API_BASE).toBe('https://test-api.creem.io');
    expect((account.vars as Json).SIGNUP_MODE).toBe('open');
  });
});
