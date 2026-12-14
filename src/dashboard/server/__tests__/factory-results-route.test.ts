/** PAN-6515: the acceptance results routes the Work UI reads (D-1, D-7, D-9 and the response table). */
import { describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';

import type { AcceptanceViewDeps } from '../../../lib/cloister/factory-results.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';
import { requiredScopeFor } from '../route-scopes.js';
import { handleAcceptanceRead } from '../routes/factory-results.js';

const PROJECT_PATH = '/projects/proj';

function plan(): XBriefDocument {
  return {
    plan: {
      items: [
        {
          id: 'intake',
          title: 'intake',
          status: 'pending',
          items: [{ id: 'intake.ac1', title: 'ac1', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: 'alpha' } }],
        },
      ],
    },
  } as unknown as XBriefDocument;
}

function deps(enabled = true, overrides: Partial<AcceptanceViewDeps> = {}): AcceptanceViewDeps {
  const config = { name: 'proj', path: PROJECT_PATH, verification: { acceptance: { enabled } } } as ProjectConfig;
  return {
    project: vi.fn((key: string) => (key === 'proj' ? { path: PROJECT_PATH, config } : null)),
    projectOfIssue: vi.fn(() => 'proj'),
    readPlan: vi.fn(async () => plan()),
    git: vi.fn(async () => null),
    exists: vi.fn(async () => false),
    listReceipts: vi.fn(async () => []),
    ...overrides,
  };
}

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: Record<string, unknown> }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown> };
}

describe('GET /api/projects/:projectKey/acceptance (PAN-6515)', () => {
  it('answers 404 unknown-project for an unregistered project (ac1)', async () => {
    expect(await read(await handleAcceptanceRead('nope', 'PAN-1', deps()))).toEqual({ status: 404, json: { error: 'unknown-project' } });
  });

  it('answers 400 invalid-issues for too many IDs or a bad ID, and builds nothing (ac2)', async () => {
    const tooMany = deps();
    const ids = Array.from({ length: 26 }, (_, i) => `PAN-${i + 1}`).join(',');
    expect(await read(await handleAcceptanceRead('proj', ids, tooMany))).toEqual({ status: 400, json: { error: 'invalid-issues' } });
    const badId = deps();
    expect(await read(await handleAcceptanceRead('proj', 'pan-1/..', badId))).toEqual({ status: 400, json: { error: 'invalid-issues' } });
    for (const d of [tooMany, badId]) {
      expect(d.project).not.toHaveBeenCalled();
      expect(d.readPlan).not.toHaveBeenCalled();
      expect(d.listReceipts).not.toHaveBeenCalled();
    }
  });

  it('answers a disabled project with enabled false and no issues (ac3)', async () => {
    const d = deps(false);
    expect(await read(await handleAcceptanceRead('proj', 'PAN-1', d))).toEqual({
      status: 200,
      json: { projectKey: 'proj', enabled: false, issues: {} },
    });
    expect(d.readPlan).not.toHaveBeenCalled();
  });

  it('collapses duplicate IDs and gives ready views a replays list (ac3)', async () => {
    const { status, json } = await read(await handleAcceptanceRead('proj', 'PAN-1, pan-1', deps()));
    expect(status).toBe(200);
    expect(json.enabled).toBe(true);
    const issues = json.issues as Record<string, Record<string, unknown>>;
    expect(Object.keys(issues)).toEqual(['PAN-1']);
    expect(issues['PAN-1']).toMatchObject({ issueId: 'PAN-1', status: 'ready', head: null, replays: [] });
  });

  it('answers an empty issues map when no issues are named', async () => {
    expect(await read(await handleAcceptanceRead('proj', null, deps()))).toEqual({
      status: 200,
      json: { projectKey: 'proj', enabled: true, issues: {} },
    });
  });

  it('keeps unavailable views without a replays list', async () => {
    const { json } = await read(await handleAcceptanceRead('proj', 'PAN-1', deps(true, { readPlan: vi.fn(async () => null) })));
    expect((json.issues as Record<string, unknown>)['PAN-1']).toEqual({ issueId: 'PAN-1', status: 'unavailable', reason: 'no-plan' });
  });

  it('requires read:state (ac4)', () => {
    expect(requiredScopeFor('GET', '/api/projects/p/acceptance')).toBe('read:state');
  });
});
