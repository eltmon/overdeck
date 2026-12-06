/**
 * PAN-2351 W3: the route-scope table. Every row names a real surface (checked
 * against the no-loss matrix, never a grep of source files), and anything the
 * table does not list needs `admin`.
 */
import { describe, expect, it } from 'vitest';
import { TELEMETRY_PROPERTY_DOMAINS } from '@overdeck/contracts';

import { NO_LOSS_MATRIX } from '../../../../tests/unit/lib/overdeck/no-loss-matrix.js';
import { requiredScopeFor, ROUTE_SCOPES, WS_TERMINAL_SCOPE } from '../route-scopes.js';

describe('route-scope table (PAN-2351)', () => {
  it('lists only surfaces that exist in the no-loss matrix', () => {
    const surfaces = new Set(NO_LOSS_MATRIX.map((entry) => entry.surface));
    for (const row of ROUTE_SCOPES) {
      expect(surfaces.has(`${row.method} ${row.path}`), `${row.method} ${row.path}`).toBe(true);
    }
  });

  it('maps listed routes to their scope and everything else to admin', () => {
    expect(requiredScopeFor('GET', '/events/stream')).toBe('read:events');
    expect(requiredScopeFor('GET', '/api/issues')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/issues/PAN-1')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/issues/resource-allocated')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/issues/PAN-1/tasks')).toBe('admin');
    // PAN-5219: the phone issue sheet's cost and checks sections.
    expect(requiredScopeFor('GET', '/api/issues/MIN-1141/costs')).toBe('read:costs');
    expect(requiredScopeFor('GET', '/api/issues/PAN-1/check-runs')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/issues/PAN-1/costs')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/issues/PAN-1/pr')).toBe('admin');
    // PAN-6098: Pipeline Spend tile; agent tokens never read it (PAN-6093).
    expect(requiredScopeFor('GET', '/api/costs/rolling')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/registered-projects')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/github/identities')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/registered-projects')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/conversations/abc')).toBe('read:conversations');
    expect(requiredScopeFor('GET', '/api/conversations/abc/messages')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/agents/pan-1/tell')).toBe('tell');
    expect(requiredScopeFor('POST', '/api/conversations/abc/message')).toBe('tell');
    expect(WS_TERMINAL_SCOPE).toBe('operate');

    expect(requiredScopeFor('GET', '/api/settings')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/agents/pan-1/tell')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/conversations/a/b/messages')).toBe('admin');
    expect(requiredScopeFor('GET', '/api/issues/')).toBe('admin');
    // PAN-5687: the router matches case-insensitively, so the table does too: /API/issues is /api/issues.
    expect(requiredScopeFor('GET', '/API/issues')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/issues/RESOURCE-ALLOCATED')).toBe('admin');
    expect(requiredScopeFor('POST', '/api/agents//tell')).toBe('admin');
  });

  it('maps the eight approval routes to approve (PAN-4649 FR-2)', () => {
    for (const path of [
      '/api/conversations/conv-1/permission',
      '/api/conversations/conv-1/pane-choice',
      '/api/conversations/conv-1/pi-ask-answer',
      '/api/conversations/conv-1/codex-approval',
      '/api/conversations/conv-1/plan-action',
      '/api/agents/agent-pan-1/answer-question',
      '/api/agents/agent-pan-1/plan-action',
      '/api/agents/agent-pan-1/permissions/req-1/respond',
    ]) {
      expect(requiredScopeFor('POST', path), path).toBe('approve');
    }
  });

  it('maps conversation archive and unarchive to operate (PAN-5853 FR-4)', () => {
    expect(requiredScopeFor('POST', '/api/conversations/conv-1/archive')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/conversations/conv-1/unarchive')).toBe('operate');
  });

  it('maps the routes the MCP tools proxy to (PAN-4649 FR-3)', () => {
    expect(requiredScopeFor('GET', '/api/palette/search')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/conversations')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/workers')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/workers/register')).toBe('admin');
    expect(requiredScopeFor('PUT', '/api/settings')).toBe('admin');
  });

  it('maps the recurring-schedule routes (PAN-4927 W-SCHED1)', () => {
    expect(requiredScopeFor('GET', '/api/conversations/conv-a/schedules')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/conversations/conv-a/schedules')).toBe('tell');
    expect(requiredScopeFor('PATCH', '/api/conversations/conv-a/schedules/3')).toBe('tell');
    expect(requiredScopeFor('DELETE', '/api/conversations/conv-a/schedules/3')).toBe('tell');
    expect(requiredScopeFor('POST', '/api/conversations/@desk/conv-a/schedules')).toBe('tell');
    expect(requiredScopeFor('PUT', '/api/conversations/conv-a/schedules/3')).toBe('admin');
    expect(requiredScopeFor('DELETE', '/api/conversations/conv-a/schedules')).toBe('admin');
  });

  it('lists every scoped path as a telemetry client route (PAN-5100)', () => {
    const clientRoutes: readonly string[] = TELEMETRY_PROPERTY_DOMAINS.client_route;
    for (const row of ROUTE_SCOPES) {
      expect(clientRoutes, row.path).toContain(row.path);
    }
  });

  it('gives four conversation routes their own rows ahead of the patterns (PAN-5747)', () => {
    const idRow = ROUTE_SCOPES.findIndex((row) => row.method === 'GET' && row.path === '/api/conversations/:id');
    const turnRow = ROUTE_SCOPES.findIndex((row) => row.method === 'GET' && row.path === '/api/conversations/:name/diffs/:turnId');
    for (const path of ['/api/conversations/archived', '/api/conversations/auto-settle-on-merge', '/api/conversations/:name/diffs/full', '/api/conversations/:name/diffs/vs-main']) {
      const own = ROUTE_SCOPES.findIndex((row) => row.method === 'GET' && row.path === path);
      expect(own, path).toBeGreaterThanOrEqual(0);
      expect(own, path).toBeLessThan(Math.min(idRow, turnRow));
      expect(ROUTE_SCOPES[own]!.scope, path).toBe('read:conversations');
    }
  });

  it('maps the routes isolated agents call with their own token (PAN-5754 WI-15)', () => {
    for (const path of ['/api/agents/x/heartbeat', '/api/agents/x/work-complete', '/api/agents/x/stuck', '/api/agents/x/plan-checklist', '/api/agents/x/classify-completion']) {
      expect(requiredScopeFor('POST', path), path).toBe('tell');
    }
    for (const path of ['/api/hooks/turn-complete', '/api/hooks/user-prompt-submit', '/api/hooks/permission-event', '/api/memory/inject', '/api/memory/session/start', '/api/memory/turn', '/api/internal/agents/x/permissions/request', '/api/conversations/conv-a/control-ack', '/api/specialists/review-agent/auto-complete']) {
      expect(requiredScopeFor('POST', path), path).toBe('tell');
    }
    expect(requiredScopeFor('POST', '/api/issues/PAN-1/complete-planning')).toBe('operate');
    expect(requiredScopeFor('GET', '/api/agents/x/runtime')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/agents/x/conversation')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/self/cli')).toBe('read:state');
  });

  it('lets a read:state credential read the telemetry client config', () => {
    expect(requiredScopeFor('GET', '/api/telemetry/client-config')).toBe('read:state');
  });
});
