/** PAN-6522: the customer feedback routes (D-18 and the response table). */
import { describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';

import { requiredScopeFor } from '../route-scopes.js';
import {
  handleFeedbackApprove,
  handleFeedbackDismiss,
  handleFeedbackEnabled,
  handleFeedbackImport,
  handleFeedbackManual,
  handleFeedbackPreview,
  handleFeedbackPurge,
  handleFeedbackRead,
  handleFeedbackSplit,
  type FactorySignalsRouteDeps,
  type FeedbackBody,
} from '../routes/factory-signals.js';

const PROPOSAL = '0b0c3c3e-4a5b-4c6d-8e7f-001122334455';
const ITEM = '1b0c3c3e-4a5b-4c6d-9e7f-001122334455';

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: Record<string, unknown> }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown> };
}

function json(value: unknown): FeedbackBody {
  return { kind: 'json', value };
}

function deps(overrides: Partial<FactorySignalsRouteDeps> = {}): Partial<FactorySignalsRouteDeps> & Record<string, ReturnType<typeof vi.fn>> {
  return {
    authorize: vi.fn(() => null),
    principal: vi.fn(() => ({ kind: 'operator' as const })),
    projectExists: vi.fn((key: string) => key === 'p'),
    enabledProjects: vi.fn(() => [{ projectKey: 'p', name: 'Project P' }]),
    readView: vi.fn(async () => ({ status: 'ok' as const, view: { projectKey: 'p', enabled: false as const } })),
    preview: vi.fn(async () => ({ status: 'ok' as const, entries: [], invalidLines: [], truncated: false })),
    importFeedback: vi.fn(async () => ({ status: 'ok' as const, imported: ['a'], duplicates: [], refused: [] })),
    submitManual: vi.fn(async () => ({ status: 'ok' as const, itemId: 'i', duplicate: false, proposalId: PROPOSAL })),
    purge: vi.fn(async () => ({ status: 'ok' as const, purged: 1, dismissedProposals: [] })),
    split: vi.fn(async () => ({ status: 'ok' as const, proposalId: PROPOSAL, newProposalId: ITEM })),
    dismiss: vi.fn(async () => ({ status: 'ok' as const })),
    propose: vi.fn(async () => ({ status: 'refused' as const, reason: 'empty' as const })),
    ...overrides,
  } as never;
}

describe('route scopes (D-18)', () => {
  it('requires read:state for the enabled list and approve for reads and writes', () => {
    expect(requiredScopeFor('GET', '/api/projects/feedback-enabled')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/projects/p/feedback')).toBe('approve');
    expect(requiredScopeFor('GET', '/api/projects/p/feedback/sources/s/preview')).toBe('approve');
    for (const path of [
      '/api/projects/p/feedback/import',
      '/api/projects/p/feedback/manual',
      '/api/projects/p/feedback/sources/s/purge',
      `/api/projects/p/feedback/proposals/${PROPOSAL}/split`,
      `/api/projects/p/feedback/proposals/${PROPOSAL}/dismiss`,
      `/api/projects/p/feedback/proposals/${PROPOSAL}/approve`,
    ]) {
      expect(requiredScopeFor('POST', path)).toBe('approve');
    }
  });
});

describe('per-route guard', () => {
  it('answers the guard response before any service call', async () => {
    const refused = HttpServerResponse.text('nope', { status: 401 });
    const d = deps({ authorize: () => refused });
    expect(await handleFeedbackApprove('p', PROPOSAL, json({}), d)).toBe(refused);
    expect(await handleFeedbackRead('p', d)).toBe(refused);
    expect(await handleFeedbackEnabled(d)).toBe(refused);
    expect(await handleFeedbackImport('p', json({ sourceId: 's', externalIds: ['a'] }), d)).toBe(refused);
    expect(d.propose).not.toHaveBeenCalled();
    expect(d.readView).not.toHaveBeenCalled();
    expect(d.importFeedback).not.toHaveBeenCalled();
    expect(d.enabledProjects).not.toHaveBeenCalled();
    expect(d.projectExists).not.toHaveBeenCalled();
  });
});

describe('validation decided by the route', () => {
  it('lists enabled projects', async () => {
    expect(await read(await handleFeedbackEnabled(deps()))).toEqual({ status: 200, json: { projects: [{ projectKey: 'p', name: 'Project P' }] } });
  });

  it('answers 404 unknown-project for an unregistered key', async () => {
    const d = deps();
    for (const response of [
      await handleFeedbackRead('nope', d),
      await handleFeedbackPreview('nope', 's', d),
      await handleFeedbackApprove('nope', PROPOSAL, json({}), d),
      await handleFeedbackPurge('nope', 's', d),
    ]) {
      expect(await read(response)).toEqual({ status: 404, json: { error: 'unknown-project' } });
    }
  });

  it('refuses bad source IDs', async () => {
    const d = deps();
    expect(await read(await handleFeedbackPreview('p', 'Bad_ID', d))).toEqual({ status: 400, json: { error: 'invalid-source-id' } });
    expect(await read(await handleFeedbackPreview('p', 'manual', d))).toEqual({ status: 400, json: { error: 'invalid-source-id' } });
    expect(await read(await handleFeedbackImport('p', json({ sourceId: 'manual', externalIds: ['a'] }), d))).toEqual({ status: 400, json: { error: 'invalid-source-id' } });
    expect(await read(await handleFeedbackPurge('p', '../x', d))).toEqual({ status: 400, json: { error: 'invalid-source-id' } });
    expect((await handleFeedbackPurge('p', 'manual', d)).status).toBe(200);
    expect(d.preview).not.toHaveBeenCalled();
  });

  it('refuses a proposal ID that is not a UUID v4', async () => {
    const d = deps();
    for (const response of [
      await handleFeedbackApprove('p', 'not-a-uuid', json({}), d),
      await handleFeedbackSplit('p', '0b0c3c3e-4a5b-1c6d-8e7f-001122334455', json({ itemIds: [ITEM] }), d),
      await handleFeedbackDismiss('p', 'x', { kind: 'empty' }, d),
    ]) {
      expect(await read(response)).toEqual({ status: 400, json: { error: 'invalid-proposal-id' } });
    }
    expect(d.propose).not.toHaveBeenCalled();
  });

  it('refuses import bodies outside 1-100 external IDs', async () => {
    const d = deps();
    const ids = Array.from({ length: 101 }, (_, i) => `e${i}`);
    for (const body of [json({ sourceId: 's', externalIds: ids }), json({ sourceId: 's', externalIds: [] }), json({ sourceId: 's' }), json([1]), { kind: 'invalid' } as FeedbackBody]) {
      expect(await read(await handleFeedbackImport('p', body, d))).toEqual({ status: 400, json: { error: 'invalid-body' } });
    }
    expect(d.importFeedback).not.toHaveBeenCalled();
    expect(await read(await handleFeedbackImport('p', json({ sourceId: 's', externalIds: ids.slice(0, 100) }), d))).toMatchObject({ status: 200 });
    expect(d.importFeedback).toHaveBeenCalledWith('p', 's', ids.slice(0, 100), { kind: 'operator' });
  });

  it('validates manual bodies in the order of the table', async () => {
    const d = deps();
    const cases: Array<[unknown, string]> = [
      [{ text: 'x' }, 'invalid-body'],
      [{ text: 'x', consent: false }, 'consent-required'],
      [{ text: 'x', consent: true, reference: 'javascript:alert(1)' }, 'invalid-reference'],
      [{ text: 'x', consent: true, reference: `https://x.test/${'a'.repeat(500)}` }, 'invalid-reference'],
      [{ text: 'x', consent: true, receivedAt: 'someday' }, 'invalid-body'],
      [{ text: '   ', consent: true }, 'empty-text'],
      [{ text: 'x'.repeat(20_001), consent: true }, 'too-long'],
    ];
    for (const [body, code] of cases) {
      expect(await read(await handleFeedbackManual('p', json(body), d))).toEqual({ status: 400, json: { error: code } });
    }
    expect(d.submitManual).not.toHaveBeenCalled();
    const ok = await read(await handleFeedbackManual('p', json({ text: 'Export fails', consent: true, reference: 'https://crm.test/1', receivedAt: '2026-12-01' }), d));
    expect(ok).toEqual({ status: 200, json: { status: 'ok', itemId: 'i', duplicate: false, proposalId: PROPOSAL } });
    expect(d.submitManual).toHaveBeenCalledWith('p', { text: 'Export fails', consent: true, reference: 'https://crm.test/1', receivedAt: '2026-12-01' }, { kind: 'operator' });
  });

  it('refuses bad split item IDs and an invalid title', async () => {
    const d = deps();
    expect(await read(await handleFeedbackSplit('p', PROPOSAL, json({ itemIds: [] }), d))).toEqual({ status: 400, json: { error: 'invalid-split' } });
    expect(await read(await handleFeedbackSplit('p', PROPOSAL, json({ itemIds: ['x'] }), d))).toEqual({ status: 400, json: { error: 'invalid-split' } });
    expect(await read(await handleFeedbackApprove('p', PROPOSAL, json({ title: '   ' }), d))).toEqual({ status: 400, json: { error: 'invalid-title' } });
    expect(await read(await handleFeedbackApprove('p', PROPOSAL, json({ title: 'x'.repeat(201) }), d))).toEqual({ status: 400, json: { error: 'invalid-title' } });
    expect(await read(await handleFeedbackApprove('p', PROPOSAL, json({ confirmRetry: 'yes' }), d))).toEqual({ status: 400, json: { error: 'invalid-body' } });
    expect(d.split).not.toHaveBeenCalled();
    expect(d.propose).not.toHaveBeenCalled();
    await handleFeedbackApprove('p', PROPOSAL, json({ title: '  Export  ', confirmRetry: true }), d);
    expect(d.propose).toHaveBeenCalledWith('p', PROPOSAL, { kind: 'operator' }, { title: 'Export', confirmRetry: true });
  });
});

describe('service result mapping', () => {
  const issue = { issueId: 'P-7', ref: '#7', url: 'https://github.com/acme/app/issues/7', title: 'Export', tracker: 'github' };

  it.each([
    [{ status: 'converted', created: true, issue }, 200, { status: 'converted', created: true, issue }],
    [{ status: 'converted', created: false, recovered: true, issue }, 200, { status: 'converted', created: false, recovered: true, issue }],
    [{ status: 'refused', reason: 'conversion-uncertain' }, 409, { status: 'refused', reason: 'conversion-uncertain' }],
    [{ status: 'error', reason: 'tracker-uncertain', detail: 'timeout' }, 502, { status: 'error', reason: 'tracker-uncertain', detail: 'timeout' }],
    [{ status: 'denied', reason: 'role-too-low', httpStatus: 403 }, 403, { error: 'forbidden', reason: 'role-too-low' }],
    [{ status: 'denied', reason: 'team-unavailable', httpStatus: 503 }, 503, { error: 'team-unavailable' }],
    [{ status: 'disabled' }, 409, { status: 'refused', reason: 'disabled' }],
    [{ status: 'not-found' }, 404, { status: 'not-found' }],
    [{ status: 'unavailable', reason: 'tracker-auth' }, 503, { status: 'unavailable', reason: 'tracker-auth' }],
    [{ status: 'unavailable', reason: 'store-unreadable' }, 503, { status: 'unavailable', reason: 'store-unreadable' }],
  ])('maps approve %j to %i', async (result, status, body) => {
    const d = deps({ propose: vi.fn(async () => result) as never });
    expect(await read(await handleFeedbackApprove('p', PROPOSAL, { kind: 'empty' }, d))).toEqual({ status, json: body });
  });

  it('answers 502 for an unavailable source read and 503 for the store', async () => {
    const source = deps({ preview: vi.fn(async () => ({ status: 'unavailable' as const, reason: 'source-missing' })) as never });
    expect(await read(await handleFeedbackPreview('p', 's', source))).toEqual({ status: 502, json: { status: 'unavailable', reason: 'source-missing' } });
    const store = deps({ importFeedback: vi.fn(async () => ({ status: 'unavailable' as const, reason: 'store-unreadable' })) as never });
    expect(await read(await handleFeedbackImport('p', json({ sourceId: 's', externalIds: ['a'] }), store))).toEqual({ status: 503, json: { status: 'unavailable', reason: 'store-unreadable' } });
  });

  it('answers refusals with 409 and the read view with 200', async () => {
    const d = deps({
      importFeedback: vi.fn(async () => ({ status: 'refused' as const, reason: 'store-full' as const })) as never,
      dismiss: vi.fn(async () => ({ status: 'refused' as const, reason: 'not-open' as const })) as never,
      split: vi.fn(async () => ({ status: 'refused' as const, reason: 'invalid-split' as const })) as never,
    });
    expect(await read(await handleFeedbackImport('p', json({ sourceId: 's', externalIds: ['a'] }), d))).toEqual({ status: 409, json: { status: 'refused', reason: 'store-full' } });
    expect(await read(await handleFeedbackDismiss('p', PROPOSAL, json({ reason: 'later' }), d))).toEqual({ status: 409, json: { status: 'refused', reason: 'not-open' } });
    expect(await read(await handleFeedbackSplit('p', PROPOSAL, json({ itemIds: [ITEM] }), d))).toEqual({ status: 400, json: { error: 'invalid-split' } });
    expect(await read(await handleFeedbackRead('p', deps()))).toEqual({ status: 200, json: { projectKey: 'p', enabled: false } });
  });

  it('answers 500 without the error text when the service throws', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const d = deps({ readView: vi.fn(async () => { throw new Error('secret customer text'); }) as never });
    expect(await read(await handleFeedbackRead('p', d))).toEqual({ status: 500, json: { error: 'feedback-failed' } });
    expect(errorLog.mock.calls.flat().join(' ')).not.toContain('secret customer text');
    errorLog.mockRestore();
  });
});
