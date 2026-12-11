import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { roots, projects } = vi.hoisted(() => ({ roots: { absPath: '' }, projects: { path: '' } }));

vi.mock('../../services/explorer/roots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/explorer/roots.js')>()),
  resolveExplorerRoot: async (rootId: string) => {
    if (rootId !== 'issue:PAN-1') throw new Error('Explorer root not found');
    return { kind: 'issue', id: 'issue:PAN-1', absPath: roots.absPath, writable: true, projectKey: 'demo' };
  },
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsAsync: async () => [{ key: 'demo', config: { path: projects.path } }],
}));

import { ArtifactIndexRepository } from '../../../../lib/artifacts/index-store.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { revokeAllDocumentGrants } from '../../../../lib/browser/documents/document-grants.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserRouteLayer } from '../browser.js';
import { makeBrowserDocumentsRouteLayer } from '../browser-documents.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6052 (P16) WI-B4: opening local documents through the tab routes, and Share as artifact (D-12, D-14).

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };
const originalHome = process.env.OVERDECK_HOME;

let home: string;
let project: string;
let harness: HostHarness;
let repository: ArtifactIndexRepository;

beforeEach(() => {
  revokeAllDocumentGrants();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6052-doc-routes-')));
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  closeOverdeckDatabase();
  project = join(home, 'project');
  mkdirSync(join(project, 'docs'), { recursive: true });
  writeFileSync(join(project, 'docs', 'a.html'), '<!doctype html><title>A</title><p>self-contained</p>');
  writeFileSync(join(project, 'docs', 'styled.html'), '<!doctype html><title>S</title><link rel="stylesheet" href="style.css"><p>x</p>');
  writeFileSync(join(home, 'outside.html'), '<p>out</p>');
  roots.absPath = project;
  projects.path = project;
  repository = new ArtifactIndexRepository({ dbPath: join(home, 'artifacts.sqlite') });
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  harness = hostHarness();
});

afterEach(async () => {
  await stopServerBrowser();
  revokeAllDocumentGrants();
  closeOverdeckDatabase();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

async function callRoute(method: string, path: string, body: unknown = {}) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, headers: { 'Content-Type': 'application/json', ...AUTHED }, body: JSON.stringify(body) }),
  );
  const host = await harness.host();
  const layer = path.endsWith('/share-artifact') ? makeBrowserDocumentsRouteLayer({ repository: () => repository }) : browserRouteLayer;
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, host)),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

/** Opens a tab on `document` and lets the fake page commit the URL it was sent to. */
async function openDocumentTab(document: { root: string; path: string }) {
  const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'issue', issueId: 'PAN-1' }, document });
  const page = harness.context.pagesOpened.at(-1)!;
  const url = JSON.stringify(opened.body).match(/https:\/\/[0-9a-f]{32}\.doc\.overdeck\.invalid\/[^"]+/)?.[0] ?? '';
  page.load(url, 'Doc');
  await settle();
  return { opened, url, tabId: String(opened.body.tabId) };
}

describe('opening documents', () => {
  it('opens { root, path } through the explorer root as a document URL', async () => {
    const { opened, url } = await openDocumentTab({ root: 'issue:PAN-1', path: 'docs/a.html' });
    expect(opened.status).toBe(201);
    expect(url).toMatch(/\.doc\.overdeck\.invalid\/a\.html$/);
  });

  it('opens a file:// URL, and navigates a tab to one', async () => {
    const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'issue', issueId: 'PAN-1' }, url: pathToFileURL(join(project, 'docs', 'a.html')).href });
    expect(opened.status).toBe(201);
    expect(harness.context.pagesOpened.at(-1)!.gotos.at(-1)).toMatch(/\.doc\.overdeck\.invalid\/a\.html$/);
    const tabId = String(opened.body.tabId);
    harness.context.pagesOpened.at(-1)!.load('https://a.test/', 'A');
    await settle();
    const navigated = await callRoute('POST', `/api/browser/tabs/${tabId}/navigate`, { document: { root: 'issue:PAN-1', path: 'docs/styled.html' } });
    expect(navigated.status).toBe(200);
  });

  it("gives a tab opened on another tab's document URL its own grant (Duplicate tab)", async () => {
    const { url } = await openDocumentTab({ root: 'issue:PAN-1', path: 'docs/a.html' })
    const duplicate = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'issue', issueId: 'PAN-1' }, url })
    expect(duplicate.status).toBe(201)
    const second = harness.context.pagesOpened.at(-1)!.gotos.at(-1) ?? ''
    expect(second).toMatch(/\.doc\.overdeck\.invalid\/a\.html$/)
    expect(second).not.toBe(url)
  })

  it('reopens a closed document tab from its revoked grant URL (Reopen closed tab)', async () => {
    const { url, tabId } = await openDocumentTab({ root: 'issue:PAN-1', path: 'docs/a.html' })
    expect((await callRoute('DELETE', `/api/browser/tabs/${tabId}`)).status).toBe(204)
    const reopened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'issue', issueId: 'PAN-1' }, url })
    expect(reopened.status).toBe(201)
    const loaded = harness.context.pagesOpened.at(-1)!.gotos.at(-1) ?? ''
    expect(loaded).toMatch(/\.doc\.overdeck\.invalid\/a\.html$/)
    expect(loaded).not.toBe(url)
  })

  it('refuses url and document together, other types, outside files and unknown roots', async () => {
    const owner = { kind: 'issue', issueId: 'PAN-1' };
    expect(await callRoute('POST', '/api/browser/tabs', { owner, url: 'https://a.test/', document: { root: 'issue:PAN-1', path: 'docs/a.html' } })).toMatchObject({
      status: 400,
      body: { error: 'bad_request' },
    });
    writeFileSync(join(project, 'docs', 'notes.txt'), 'x');
    expect(await callRoute('POST', '/api/browser/tabs', { owner, document: { root: 'issue:PAN-1', path: 'docs/notes.txt' } })).toMatchObject({
      status: 400,
      body: { error: 'invalid_document', message: 'Overdeck opens .html, .htm, .pdf and .svg files.' },
    });
    expect(await callRoute('POST', '/api/browser/tabs', { owner, url: pathToFileURL(join(home, 'outside.html')).href })).toMatchObject({
      status: 403,
      body: { error: 'document_outside_projects', message: 'Overdeck opens files inside your registered projects only.' },
    });
    expect(await callRoute('POST', '/api/browser/tabs', { owner, document: { root: 'issue:PAN-9', path: 'docs/a.html' } })).toMatchObject({
      status: 404,
      body: { error: 'document_not_found' },
    });
  });
});

describe('share as artifact', () => {
  it('answers not_a_document on a web page', async () => {
    const opened = await callRoute('POST', '/api/browser/tabs', { owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' });
    harness.context.pagesOpened.at(-1)!.load('https://a.test/', 'A');
    await settle();
    expect(await callRoute('POST', `/api/browser/tabs/${String(opened.body.tabId)}/share-artifact`)).toMatchObject({
      status: 409,
      body: { error: 'not_a_document', message: 'Share as artifact works on local HTML files opened in the browser.' },
    });
  });

  it("lists the validator's findings for a file with a relative asset", async () => {
    const { tabId } = await openDocumentTab({ root: 'issue:PAN-1', path: 'docs/styled.html' });
    const shared = await callRoute('POST', `/api/browser/tabs/${tabId}/share-artifact`);
    expect(shared.status).toBe(422);
    expect(shared.body).toMatchObject({ error: 'artifact_invalid', findings: expect.arrayContaining([expect.objectContaining({ code: 'forbidden_asset_url' })]) });
  });

  it('creates the artifact, then publishes it again with the same slug', async () => {
    const { tabId } = await openDocumentTab({ root: 'issue:PAN-1', path: 'docs/a.html' });
    const first = await callRoute('POST', `/api/browser/tabs/${tabId}/share-artifact`);
    expect(first).toMatchObject({ status: 200, body: { created: true } });
    expect(String(first.body.url)).toMatch(/\/s\/[A-Za-z0-9_-]+$/);
    const second = await callRoute('POST', `/api/browser/tabs/${tabId}/share-artifact`);
    expect(second).toMatchObject({ status: 200, body: { created: false, slug: first.body.slug } });
    expect(repository.getByFilePath(join(project, 'docs', 'a.html'))?.artifact).toMatchObject({ agentRole: 'user', agentHarness: 'user', issueId: 'PAN-1' });
  });

  it('needs the admin scope', () => {
    expect(requiredScopeFor('POST', '/api/browser/tabs/tab-1/share-artifact')).toBe('admin');
  });
});
