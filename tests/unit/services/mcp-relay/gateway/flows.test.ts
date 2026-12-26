import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CodeEntry } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { CODE_TTL_MS, FLOW_TTL_MS, SWEEP_INTERVAL_MS, createFlowStore } from '../../../../../services/mcp-relay/src/gateway/flows.ts';
import type { Scheduler } from '../../../../../services/mcp-relay/src/tunnels.ts';
import { timedScheduler } from './harness.ts';

function fakeScheduler(): Scheduler & { advance(ms: number): void } {
  let now = Date.UTC(2026, 11, 7, 12, 0, 0);
  return {
    setTimeout: () => undefined,
    clearTimeout: () => {},
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

const randomHex = (bytes: number) => randomBytes(bytes).toString('hex');

const FIELDS = {
  clientId: 'odgc_x.y',
  clientName: 'ChatGPT',
  redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  clientState: 'client-state',
  codeChallenge: 'c'.repeat(43),
  levels: 'read',
  openid: true,
  nonce: 'n-1',
  accountVerifier: 'a'.repeat(64),
};

const CODE: CodeEntry = {
  clientId: 'odgc_x.y',
  redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  hostLabel: 'abcdefghijk2',
  identity: { userId: 'user-1', githubLogin: 'tester', email: 'tester@example.test' },
  machineClientId: 'odc_1',
  machineCode: 'machine-code',
  openid: true,
  nonce: null,
};

describe('gateway flows (PAN-6243 WI-7)', () => {
  it('finds a flow only with its cookie nonce', () => {
    const store = createFlowStore({ scheduler: fakeScheduler(), randomHex });
    const created = store.create(FIELDS);
    if (created === null) throw new Error('create failed');
    expect(created.flow.id).toMatch(/^[0-9a-f]{32}$/);
    expect(created.cookieNonce).toMatch(/^[0-9a-f]{32}$/);
    expect(store.get(created.flow.id, created.cookieNonce)).toBe(created.flow);
    expect(store.get(created.flow.id, randomHex(16))).toBeNull();
    expect(store.get(randomHex(16), created.cookieNonce)).toBeNull();
    store.delete(created.flow.id);
    expect(store.get(created.flow.id, created.cookieNonce)).toBeNull();
  });

  it('forgets a flow after 15 minutes', () => {
    const scheduler = fakeScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    const created = store.create(FIELDS)!;
    scheduler.advance(15 * 60_000 - 1);
    expect(store.get(created.flow.id, created.cookieNonce)).not.toBeNull();
    scheduler.advance(1);
    expect(store.get(created.flow.id, created.cookieNonce)).toBeNull();
  });

  it('refuses a flow at the cap and accepts one after expiry', () => {
    const scheduler = fakeScheduler();
    const store = createFlowStore({ scheduler, randomHex, maxFlows: 10_000 });
    for (let i = 0; i < 10_000; i++) expect(store.create(FIELDS)).not.toBeNull();
    expect(store.create(FIELDS)).toBeNull();
    scheduler.advance(15 * 60_000);
    expect(store.create(FIELDS)).not.toBeNull();
  });

  it('returns a code once and not after 60 s', () => {
    const scheduler = fakeScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    const code = store.putCode(CODE)!;
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(store.takeCode(code)).toEqual(CODE);
    expect(store.takeCode(code)).toBeNull();
    const late = store.putCode(CODE)!;
    scheduler.advance(60_000);
    expect(store.takeCode(late)).toBeNull();
  });

  it('refuses a code at the cap and accepts one after expiry', () => {
    const scheduler = fakeScheduler();
    const store = createFlowStore({ scheduler, randomHex, maxCodes: 2 });
    expect(store.putCode(CODE)).not.toBeNull();
    expect(store.putCode(CODE)).not.toBeNull();
    expect(store.putCode(CODE)).toBeNull();
    scheduler.advance(60_000);
    expect(store.putCode(CODE)).not.toBeNull();
  });
});

describe('gateway flow sweep (PAN-7122)', () => {
  it('drops an abandoned flow and its email soon after 15 minutes, with no further request', () => {
    const scheduler = timedScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    store.create(FIELDS)!.flow.identity = CODE.identity;
    scheduler.advance(FLOW_TTL_MS - 1);
    expect(store.size()).toEqual({ flows: 1, codes: 0 });
    scheduler.advance(1 + SWEEP_INTERVAL_MS);
    expect(store.size()).toEqual({ flows: 0, codes: 0 });
  });

  it('drops a code the app never redeems soon after 60 s, with no further request', () => {
    const scheduler = timedScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    store.putCode(CODE);
    scheduler.advance(CODE_TTL_MS - 1);
    expect(store.size()).toEqual({ flows: 0, codes: 1 });
    scheduler.advance(1 + SWEEP_INTERVAL_MS);
    expect(store.size()).toEqual({ flows: 0, codes: 0 });
  });

  it('keeps a live flow when it drops an expired one', () => {
    const scheduler = timedScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    store.create(FIELDS);
    scheduler.advance(FLOW_TTL_MS / 2);
    const live = store.create(FIELDS)!;
    scheduler.advance(FLOW_TTL_MS / 2 + SWEEP_INTERVAL_MS);
    expect(store.size()).toEqual({ flows: 1, codes: 0 });
    expect(store.get(live.flow.id, live.cookieNonce)).toBe(live.flow);
  });

  it('holds one timer while it has entries and none while it is empty', () => {
    const scheduler = timedScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    expect(scheduler.pending()).toBe(0);
    const first = store.create(FIELDS)!;
    store.putCode(CODE);
    expect(scheduler.pending()).toBe(1);
    store.delete(first.flow.id);
    scheduler.advance(CODE_TTL_MS + SWEEP_INTERVAL_MS);
    expect(scheduler.pending()).toBe(0);
    store.create(FIELDS);
    expect(scheduler.pending()).toBe(1);
  });

  it('close() stops the sweep and drops every flow and code', () => {
    const scheduler = timedScheduler();
    const store = createFlowStore({ scheduler, randomHex });
    store.create(FIELDS);
    store.putCode(CODE);
    store.close();
    expect(scheduler.pending()).toBe(0);
    expect(store.size()).toEqual({ flows: 0, codes: 0 });
  });
});
