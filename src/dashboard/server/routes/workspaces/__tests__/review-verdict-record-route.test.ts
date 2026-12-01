/**
 * PAN-5786: `POST /api/review/:issueId/verdict-record` records a polyrepo
 * review verdict. Only a root credential may reach it: a request with no
 * credential is refused before the record is touched, and no agent token's
 * scopes satisfy the `admin` the route needs. The body names only the run and
 * the verdict.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { scopeSatisfies } from '../../../../../lib/access-tokens.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../../lib/internal-token.js';
import { AGENT_TOKEN_SCOPES } from '../../../../../lib/mcp/agent-token.js';
import { getOverdeckHome } from '../../../../../lib/paths.js';
import { ROUTE_SCOPES, requiredScopeFor } from '../../../route-scopes.js';

const mocks = vi.hoisted(() => ({ recordReviewVerdict: vi.fn() }));
vi.mock('../../../../../lib/cloister/reviewed-heads-record.js', () => ({ recordReviewVerdict: mocks.recordReviewVerdict }));

import { postReviewVerdictRecordRoute } from '../review-verdict-record.js';

const PATH = '/api/review/MIN-1/verdict-record';
const RUN = 'agent-min-1-review-0123abcd';

async function post(init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${PATH}`, { method: 'POST', ...init }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(postReviewVerdictRecordRoute), (app) => app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    )),
  ));
  const raw = response.body as { body?: Uint8Array } | null;
  const text = raw?.body ? new TextDecoder().decode(raw.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

const asInternal = (body: unknown): RequestInit => ({
  headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-internal-token' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

describe('POST /api/review/:issueId/verdict-record (PAN-5786)', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-internal-token';
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    _resetInternalTokenCacheForTests();
    mocks.recordReviewVerdict.mockReset();
    mocks.recordReviewVerdict.mockResolvedValue({ recorded: true, verdict: 'APPROVED', anchor: 'fe@x' });
  });

  it('refuses a request with no credential before the record is touched', async () => {
    const result = await post({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: RUN, verdict: 'APPROVED' }) });

    expect(result.status).toBe(401);
    expect(mocks.recordReviewVerdict).not.toHaveBeenCalled();
  });

  it('refuses a wrong internal token', async () => {
    const result = await post({ headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'forged' }, body: JSON.stringify({ runId: RUN, verdict: 'APPROVED' }) });

    expect(result.status).toBeGreaterThanOrEqual(401);
    expect(mocks.recordReviewVerdict).not.toHaveBeenCalled();
  });

  it('passes only the run id and the verdict from the internal token holder to the record', async () => {
    const result = await post(asInternal({ runId: RUN, verdict: 'APPROVED', anchor: 'fe@forged', heads: { fe: 'forged' } }));

    expect(result).toEqual({ status: 200, body: { recorded: true, verdict: 'APPROVED', anchor: 'fe@x' } });
    expect(mocks.recordReviewVerdict).toHaveBeenCalledWith({ issueId: 'MIN-1', runId: RUN, verdict: 'APPROVED' });
  });

  it('answers 409 when the record refuses', async () => {
    mocks.recordReviewVerdict.mockResolvedValue({ recorded: false, reason: 'not the newest run' });
    await expect(post(asInternal({ runId: RUN, verdict: 'CHANGES_REQUESTED' }))).resolves.toEqual({ status: 409, body: { recorded: false, reason: 'not the newest run' } });
  });

  it.each([['null', 'null'], ['an array', '[]'], ['not JSON', '{'], ['no run id', { verdict: 'APPROVED' }], ['an unknown verdict', { runId: RUN, verdict: 'MERGE' }]])(
    'rejects a body that is %s with 400',
    async (_label, body) => {
      const result = await post(asInternal(body));
      expect(result.status).toBe(400);
      expect(mocks.recordReviewVerdict).not.toHaveBeenCalled();
    },
  );

  it('needs admin, which no agent token holds', () => {
    expect(ROUTE_SCOPES.some((row) => row.path === '/api/review/:issueId/verdict-record')).toBe(false);
    expect(requiredScopeFor('POST', PATH)).toBe('admin');
    for (const [role, scopes] of Object.entries(AGENT_TOKEN_SCOPES)) {
      expect(scopeSatisfies(scopes, requiredScopeFor('POST', PATH)), role).toBe(false);
    }
  });
});
