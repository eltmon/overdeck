import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Exit, Scope } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { BrowserNote } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertNote } from '../../../../lib/browser/design/note-store.js';

import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserDesignRouteLayer } from '../browser-design.js';
import { _resetDashboardSessionTokenForTests, DASHBOARD_SESSION_COOKIE } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6040 (WI-16, PRD §5.5): Design Mode's routes.

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 3, 0, 0, 0, 0]);

async function callRoute(harness: HostHarness, method: string, path: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body instanceof FormData) init.body = body;
  else {
    // The dashboard sends JSON mutation headers even without a body (dashboardMutationJsonHeaders).
    if (method !== 'GET') (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    if (body !== undefined) init.body = JSON.stringify(body);
  }
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const service = await harness.host();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(browserDesignRouteLayer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const contentType = response.headers['content-type'] ?? '';
  const json = contentType.includes('json') && raw && raw.length > 0 ? (JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>) : {};
  return { status: response.status, contentType, json, bytes: raw };
}

async function openTab(harness: HostHarness) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return snapshot.tabId;
}

/** Turns Design Mode on for the tab through an attached (fake) viewer. */
async function startDesign(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  await Effect.runPromise(viewer.input({ type: 'designStart', tool: 'select', theme: { ring: '#000', ringForeground: '#fff', labelFont: 'mono' } }));
  await settle();
}

const scopes: Scope.Closeable[] = [];

const noteForm = (note: Record<string, unknown>, markup?: Uint8Array) => {
  const form = new FormData();
  form.append('note', JSON.stringify(note));
  if (markup) form.append('markup', new Blob([markup], { type: 'image/png' }), 'markup.png');
  return form;
};

const NOTE = { comment: 'Move this', intent: 'change', priority: 'suggestion', selection: [], regionIds: [], imageIds: [] };

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  closeOverdeckDatabase();
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  await stopServerBrowser();
  closeOverdeckDatabase();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
});

describe('Design Mode routes (PAN-6040)', () => {
  it('need the admin scope', () => {
    for (const [method, path] of [
      ['POST', '/api/browser/tabs/t1/design/capture'],
      ['GET', '/api/browser/tabs/t1/notes'],
      ['POST', '/api/browser/tabs/t1/notes'],
      ['DELETE', '/api/browser/tabs/t1/notes'],
      ['DELETE', '/api/browser/tabs/t1/notes/n1'],
      ['GET', '/api/browser/tabs/t1/notes/n1/screenshot'],
      ['POST', '/api/browser/tabs/t1/note-images'],
      ['POST', '/api/browser/tabs/t1/notes/prepare'],
    ] as const) {
      expect(requiredScopeFor(method, path)).toBe('admin');
    }
  });

  it('answers 404 for an unknown tab and an empty list for a tab without notes', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    expect((await callRoute(harness, 'GET', '/api/browser/tabs/nope/notes')).status).toBe(404);
    expect(await callRoute(harness, 'GET', `/api/browser/tabs/${tabId}/notes`)).toMatchObject({ status: 200, json: { notes: [] } });
  });

  it('refuses a capture without Design Mode, or with a client rect', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    expect(await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/design/capture`, { target: 'viewport' })).toMatchObject({
      status: 409,
      json: { error: 'design_inactive' },
    });
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/design/capture`, { target: 'rect', x: 0, y: 0, width: 10, height: 10 })).status).toBe(400);
  });

  it('captures the clean viewport while Design Mode is on', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    await startDesign(harness, tabId);
    const page = harness.context.pagesOpened.at(-1)!;
    harness.context.cdps.get(page)!.screenshot = Buffer.from(PNG).toString('base64');
    const captured = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/design/capture`, { target: 'viewport' });
    expect(captured).toMatchObject({ status: 200, contentType: 'image/png' });
    expect(Array.from(captured.bytes!)).toEqual(Array.from(PNG));
  });

  it('creates a markup note, serves its screenshot and deletes it', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm(NOTE, PNG))).json).toMatchObject({ error: 'design_inactive' });
    await startDesign(harness, tabId);
    const created = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm(NOTE, PNG));
    expect(created).toMatchObject({ status: 201, json: { kind: 'markup', comment: 'Move this', screenshot: { width: 4, height: 3 } } });
    const noteId = created.json.id as string;
    expect(((await callRoute(harness, 'GET', `/api/browser/tabs/${tabId}/notes`)).json.notes as unknown[]).length).toBe(1);
    const shot = await callRoute(harness, 'GET', `/api/browser/tabs/${tabId}/notes/${noteId}/screenshot`);
    expect(shot).toMatchObject({ status: 200, contentType: 'image/png' });
    expect((await callRoute(harness, 'DELETE', `/api/browser/tabs/${tabId}/notes/${noteId}`)).status).toBe(204);
    expect(await callRoute(harness, 'DELETE', `/api/browser/tabs/${tabId}/notes/${noteId}`)).toMatchObject({ status: 404, json: { error: 'note_not_found' } });
    expect((await callRoute(harness, 'DELETE', `/api/browser/tabs/${tabId}/notes`)).status).toBe(204);
  });

  it('answers selection_gone for an element that left the page, and notes_full at 20 notes', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    await startDesign(harness, tabId);
    expect(await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm({ ...NOTE, selection: ['el_gone'] }, PNG))).toMatchObject({
      status: 409,
      json: { error: 'selection_gone' },
    });
    for (let index = 0; index < 20; index += 1) {
      expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm({ ...NOTE, comment: `n${index}` }, PNG))).status).toBe(201);
    }
    expect(await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm(NOTE, PNG))).toMatchObject({
      status: 409,
      json: { error: 'notes_full' },
    });
  });

  it('refuses a malformed note field', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    await startDesign(harness, tabId);
    const refused = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes`, noteForm({ ...NOTE, comment: 'x'.repeat(2001) }));
    expect(refused.status).toBe(400);
  });

  it('stores a pasted image and refuses other types and oversize files', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const image = (bytes: Uint8Array, type: string, name: string) => {
      const form = new FormData();
      form.append('image', new Blob([bytes], { type }), name);
      return form;
    };
    const stored = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/note-images`, image(PNG, 'image/png', 'paste.png'));
    expect(stored).toMatchObject({ status: 201, json: { name: 'paste.png', mimeType: 'image/png' } });
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/note-images`, image(PNG, 'image/svg+xml', 'x.svg'))).status).toBe(400);
    const oversize = new Uint8Array(10 * 1024 * 1024 + 1);
    expect((await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/note-images`, image(oversize, 'image/png', 'big.png'))).status).toBe(413);
  });

  it('rejects an unauthenticated mutation', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const refused = await callRoute(harness, 'DELETE', `/api/browser/tabs/${tabId}/notes`, undefined, {});
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
  });
});

describe('notes prepare route (PAN-6041)', () => {
  // The notes table outlives a test, so each test stores its note under the tab's own id.
  const storedNote = (tabId: string): BrowserNote => ({
    id: `note-${tabId}`,
    tabId,
    kind: 'region',
    page: {
      sanitizedUrl: 'https://a.test/',
      title: 'A',
      viewportWidth: 1280,
      viewportHeight: 800,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      capturedAt: '2026-12-06T12:00:00.000Z',
    },
    comment: 'Move this',
    intent: 'change',
    priority: 'suggestion',
    elements: [],
    regions: [{ x: 0, y: 0, width: 10, height: 10 }],
    styleChanges: [],
    screenshot: null,
    screenshotFailed: false,
    images: [],
    createdAt: '2026-12-06T12:00:00.000Z',
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetDashboardSessionTokenForTests();
  });

  it('refuses a dashboard session without the CSRF header', async () => {
    vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'prepare-test-session');
    _resetDashboardSessionTokenForTests();
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const refused = await callRoute(
      harness,
      'POST',
      `/api/browser/tabs/${tabId}/notes/prepare`,
      { noteIds: ['note-1'], target: { kind: 'agent', agentId: 'agent-pan-1' } },
      { cookie: `${DASHBOARD_SESSION_COOKIE}=prepare-test-session` },
    );
    expect(refused).toMatchObject({ status: 403, json: { error: 'Invalid CSRF token' } });
  });

  it('answers 400 for a bad body, 404 for an unknown tab or conversation, 409 when the notes are gone', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    const path = `/api/browser/tabs/${tabId}/notes/prepare`;
    expect((await callRoute(harness, 'POST', path, { noteIds: [], target: { kind: 'agent', agentId: 'a' } })).status).toBe(400);
    expect((await callRoute(harness, 'POST', path, { noteIds: ['note-1'], target: { kind: 'mail' } })).status).toBe(400);
    expect(
      await callRoute(harness, 'POST', '/api/browser/tabs/nope/notes/prepare', { noteIds: ['note-1'], target: { kind: 'conversation', name: 'c' } }),
    ).toMatchObject({ status: 404, json: { error: 'tab_not_found' } });
    expect(await callRoute(harness, 'POST', path, { noteIds: ['note-1'], target: { kind: 'conversation', name: 'nope' } })).toMatchObject({
      status: 409,
      json: { error: 'notes_gone' },
    });
    await insertNote(storedNote(tabId));
    expect(await callRoute(harness, 'POST', path, { noteIds: [`note-${tabId}`], target: { kind: 'conversation', name: 'nope' } })).toMatchObject({
      status: 404,
      json: { error: 'conversation_not_found' },
    });
    expect(await callRoute(harness, 'POST', path, { noteIds: [`note-${tabId}`], target: { kind: 'draft', draftId: 'not-a-uuid' } })).toMatchObject({
      status: 400,
      json: { error: 'bad_request' },
    });
  });

  it('prepares a note for a new conversation draft', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness);
    await insertNote(storedNote(tabId));
    const prepared = await callRoute(harness, 'POST', `/api/browser/tabs/${tabId}/notes/prepare`, {
      noteIds: [`note-${tabId}`, 'gone'],
      target: { kind: 'draft', draftId: '0f8fad5b-d9cb-469f-a165-70867728950e' },
    });
    expect(prepared).toMatchObject({ status: 200, json: { missingNoteIds: ['gone'], attachmentPaths: [], warnings: [] } });
    expect((prepared.json.notes as BrowserNote[]).map((entry) => entry.id)).toEqual([`note-${tabId}`]);
  });
});
