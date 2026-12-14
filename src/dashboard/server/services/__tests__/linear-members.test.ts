/**
 * PAN-6528 WI-3: `listLinearMembers` against a fake fetch answering recorded `users` pages and a
 * fake `withToken` that retries once on `ProviderUnauthorizedError`, like `IntegrationTokens`.
 * The live shape with an app-actor token is checked in PAN-6150. Timeouts run under fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type IntegrationAccessToken, ProviderUnauthorizedError } from '../integration-tokens.js';
import { LINEAR_MEMBERS_MAX_PAGES, LinearApiError, listLinearMembers } from '../linear-agent-api.js';

const TOKEN: IntegrationAccessToken = { accessToken: 'lin_oauth_members_token_0123456789', expiresAt: Number.MAX_SAFE_INTEGER, appUserId: 'app-user-1' };

interface Node {
  readonly id: string;
  readonly name: string | null;
  readonly displayName: string | null;
  readonly active: boolean;
}

/** A recorded `users` page, as Linear answers it. */
function page(nodes: readonly Node[], hasNextPage: boolean, endCursor: string | null): { status: number; body: unknown } {
  return { status: 200, body: { data: { users: { nodes, pageInfo: { hasNextPage, endCursor } } } } };
}

function node(id: string, name: string | null, overrides: Partial<Node> = {}): Node {
  return { id, name, displayName: name === null ? null : name.toLowerCase(), active: true, ...overrides };
}

function harness(answers: Array<{ status: number; body: unknown }>) {
  const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(String(init?.body)));
    const next = answers.shift();
    if (next === undefined) throw new Error('no answer queued');
    return new Response(JSON.stringify(next.body), { status: next.status });
  });
  let withTokenCalls = 0;
  const tokens = {
    async withToken<T>(provider: string, workspaceId: string, call: (token: IntegrationAccessToken) => Promise<T>): Promise<T> {
      expect(provider).toBe('linear');
      expect(workspaceId).toBe('ws-1');
      withTokenCalls += 1;
      try {
        return await call(TOKEN);
      } catch (error) {
        if (!(error instanceof ProviderUnauthorizedError)) throw error;
        return call(TOKEN);
      }
    },
  };
  return {
    bodies,
    fetchFn,
    withTokenCalls: () => withTokenCalls,
    list: () => listLinearMembers({ tokens, fetch: fetchFn as unknown as typeof fetch }, 'ws-1'),
  };
}

describe('listLinearMembers (PAN-6528 WI-3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('follows endCursor across pages, sorts by name and asks for enabled users only', async () => {
    const h = harness([page([node('u-zed', 'Zed'), node('u-ann', 'Ann')], true, 'cursor-1'), page([node('u-bob', 'Bob')], false, null)]);

    const result = await h.list();

    expect(result.truncated).toBe(false);
    expect(result.members.map((m) => m.id)).toEqual(['u-ann', 'u-bob', 'u-zed']);
    expect(result.members[0]).toEqual({ id: 'u-ann', name: 'Ann', displayName: 'ann' });
    expect(h.bodies.map((b) => b.variables['after'])).toEqual([null, 'cursor-1']);
    expect(h.bodies[0]?.query).toContain('includeDisabled: false');
    expect(h.bodies[0]?.query).toContain('users(first: 100');
    expect(h.withTokenCalls()).toBe(2);
  });

  it('skips inactive members, ids that cannot be allowlisted and members with no usable name', async () => {
    const h = harness([
      page(
        [
          node('u-ok', 'Kept'),
          node('u-gone', 'Inactive', { active: false }),
          node('bad id', 'Bad Id'),
          node('u-empty', '', { displayName: '' }),
          node('u-blank', '  \u0007 ', { displayName: null }),
          node('u-display', null, { displayName: 'Display Only' }),
        ],
        false,
        null,
      ),
    ]);

    const { members } = await h.list();

    expect(members).toEqual([
      { id: 'u-display', name: 'Display Only', displayName: 'Display Only' },
      { id: 'u-ok', name: 'Kept', displayName: 'kept' },
    ]);
  });

  it('cuts a 129-character name to 128 and removes control characters', async () => {
    const long = 'L'.repeat(129);
    const h = harness([page([node('u-long', long), node('u-bell', 'Be\u0007ll', { displayName: 'be\u0007ll' })], false, null)]);

    const { members } = await h.list();

    const byId = new Map(members.map((m) => [m.id, m]));
    expect(byId.get('u-long')?.name).toHaveLength(128);
    expect(byId.get('u-bell')).toEqual({ id: 'u-bell', name: 'Bell', displayName: 'bell' });
  });

  it('stops after the maximum number of pages and reports truncated', async () => {
    const answers = Array.from({ length: LINEAR_MEMBERS_MAX_PAGES + 2 }, (_, index) => page([node(`u-${index}`, `User ${index}`)], true, `cursor-${index}`));
    const h = harness(answers);

    const result = await h.list();

    expect(result.truncated).toBe(true);
    expect(h.fetchFn).toHaveBeenCalledTimes(LINEAR_MEMBERS_MAX_PAGES);
    expect(h.bodies.every((body) => body.query.includes('includeDisabled: false'))).toBe(true);
    expect(result.members).toHaveLength(LINEAR_MEMBERS_MAX_PAGES);
  });

  it('retries once through withToken after a 401', async () => {
    const h = harness([{ status: 401, body: {} }, page([node('u-ann', 'Ann')], false, null)]);

    const result = await h.list();

    expect(result.members.map((m) => m.id)).toEqual(['u-ann']);
    expect(h.fetchFn).toHaveBeenCalledTimes(2);
    expect(h.withTokenCalls()).toBe(1);
  });

  it('rejects a malformed member list without Linear text', async () => {
    const h = harness([{ status: 200, body: { data: { users: { nodes: 'nope' } } } }]);

    const error = await h.list().then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(LinearApiError);
    expect((error as LinearApiError).code).toBe('unavailable');
    expect((error as LinearApiError).message).toBe('Linear answered a malformed member list');
  });
});
