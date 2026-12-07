/**
 * Local documents in browser tabs (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-12, D-14).
 *
 * `resolveDocumentInput` lets `POST /api/browser/tabs` and `POST /api/browser/tabs/:tabId/navigate`
 * open a local `.html`, `.htm`, `.pdf` or `.svg` file: `{ document: { root, path } }` names it
 * through an explorer root, `url: 'file://…'` by its address. Either becomes a fresh grant URL
 * (`documentUrlForAddress`): the file must exist and lie inside a registered project.
 *
 *   POST /api/browser/tabs/:tabId/share-artifact   → 200 { slug, url, created }
 *
 * shares the tab's HTML document as a PAN-1205 artifact: published again when an artifact already
 * exists for the file, else created (agent role and harness `user`, the issue of an issue-owned
 * tab). 409 `not_a_document` on any other page; 422 `artifact_invalid` with the validator's
 * findings. The link is the local wrapper URL.
 */
import { pathToFileURL } from 'node:url';

import { BrowserDocumentRef, browserCaptureFailureMessage } from '@overdeck/contracts';
import { Effect, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { ArtifactValidationError, createArtifact, publishArtifact } from '../../../lib/artifacts/lifecycle.js';
import { ArtifactIndexRepository } from '../../../lib/artifacts/index-store.js';
import { BrowserCaptureError } from '../../../lib/browser/captures/capture-store.js';
import { documentPathOfAddress, documentUrlForAddress } from '../../../lib/browser/documents/document-address.js';
import { documentAddressOf } from '../../../lib/browser/documents/document-grants.js';
import { BrowserTabNotFoundError, ServerBrowser } from '../../../lib/browser/server-browser.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveInsideRoot } from '../services/explorer/paths.js';
import { resolveExplorerRoot } from '../services/explorer/roots.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const decodeDocumentRef = Schema.decodeUnknownOption(BrowserDocumentRef);

const DOCUMENT_STATUS: Record<string, number> = {
  invalid_document: 400,
  document_outside_projects: 403,
  document_not_found: 404,
};

/** A document refusal as its HTTP answer. */
export function documentErrorResponse(error: BrowserCaptureError) {
  return jsonResponse({ error: error.code, message: error.message }, { status: DOCUMENT_STATUS[error.code] ?? 400 });
}

/**
 * The URL a tab route should load: unchanged for a web URL, a fresh grant URL for a document.
 * Answers a ready HTTP response for a refusal.
 */
export async function resolveDocumentInput(
  body: Readonly<Record<string, unknown>>,
): Promise<{ readonly url?: string } | { readonly response: ReturnType<typeof jsonResponse> }> {
  const hasDocument = body.document !== undefined;
  const url = typeof body.url === 'string' ? body.url : undefined;
  if (hasDocument && body.url !== undefined) {
    return { response: jsonResponse({ error: 'bad_request', message: 'Send url or document, not both.' }, { status: 400 }) };
  }
  try {
    if (hasDocument) {
      const ref = decodeDocumentRef(body.document);
      if (Option.isNone(ref)) {
        return { response: jsonResponse({ error: 'bad_request', message: 'document must be { root, path }.' }, { status: 400 }) };
      }
      let path: string;
      let rootPath: string;
      try {
        const root = await resolveExplorerRoot(ref.value.root);
        rootPath = root.absPath;
        path = await resolveInsideRoot(root, ref.value.path, { forWrite: false });
      } catch {
        throw BrowserCaptureError.of('document_not_found');
      }
      // The explorer root is a registered project, issue workspace or scratch workspace: it is the authority.
      return { url: await documentUrlForAddress(pathToFileURL(path).href, { projectDirs: async () => [rootPath] }) };
    }
    if (url !== undefined && /^file:/i.test(url.trim())) return { url: await documentUrlForAddress(url.trim()) };
    // A grant serves only its own tab: another tab (Duplicate tab, Reopen closed tab) gets a fresh grant.
    const address = url === undefined ? null : documentAddressOf(url, { revoked: true });
    if (address !== null) return { url: await documentUrlForAddress(address) };
    return url === undefined ? {} : { url };
  } catch (error) {
    if (error instanceof BrowserCaptureError) return { response: documentErrorResponse(error) };
    throw error;
  }
}

export interface ShareArtifactDeps {
  /** Injectable for tests; default the dashboard's artifact index. */
  readonly repository?: () => ArtifactIndexRepository;
}

/** Shares the tab's HTML document as an artifact. */
async function shareDocument(url: string, issueId: string | null, deps: ShareArtifactDeps) {
  const address = documentAddressOf(url);
  const path = address === null ? null : documentPathOfAddress(address);
  if (path === null || !/\.html?$/i.test(path)) {
    return jsonResponse({ error: 'not_a_document', message: browserCaptureFailureMessage('not_a_document') }, { status: 409 });
  }
  const repository = (deps.repository ?? (() => new ArtifactIndexRepository()))();
  try {
    if (repository.getByFilePath(path)) {
      const published = await publishArtifact(path, { repository });
      return jsonResponse({ slug: published.artifact.slug, url: published.urls.wrapperUrl, created: false });
    }
    const created = await createArtifact(path, { repository, agentRole: 'user', agentHarness: 'user', issueId });
    return jsonResponse({ slug: created.artifact.slug, url: created.urls.wrapperUrl, created: true });
  } catch (error) {
    if (error instanceof BrowserCaptureError) return documentErrorResponse(error);
    if (error instanceof ArtifactValidationError) {
      return jsonResponse(
        {
          error: 'artifact_invalid',
          message: browserCaptureFailureMessage('artifact_invalid'),
          findings: error.validation.errors.map((finding) => ({ code: finding.code, message: finding.message })),
        },
        { status: 422 },
      );
    }
    throw error;
  } finally {
    // The CLI and the index jobs close the index too; an injected repository belongs to its caller.
    if (!deps.repository) repository.close();
  }
}

/** The document route layer over `deps`. */
export function makeBrowserDocumentsRouteLayer(deps: ShareArtifactDeps = {}) {
  return HttpRouter.add(
    'POST',
    '/api/browser/tabs/:tabId/share-artifact',
    httpHandler(Effect.gen(function* () {
      // Imports nothing from routes/browser.ts, which imports `resolveDocumentInput` from here.
      const rejection = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
      if (rejection) return rejection;
      const tabId = (yield* HttpRouter.params)['tabId'] ?? '';
      const browser = yield* ServerBrowser;
      return yield* browser.getTab(tabId).pipe(
        Effect.flatMap((snapshot) =>
          Effect.promise(() =>
            shareDocument(
              snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.url,
              snapshot.owner.kind === 'issue' ? snapshot.owner.issueId : null,
              deps,
            ).catch((error: unknown) =>
              jsonResponse({ error: 'share_failed', message: error instanceof Error ? error.message : String(error) }, { status: 500 }),
            ),
          ),
        ),
        Effect.catch((error: BrowserTabNotFoundError) =>
          Effect.succeed(jsonResponse({ error: 'tab_not_found', message: browserCaptureFailureMessage('tab_not_found'), tabId: error.tabId }, { status: 404 })),
        ),
      );
    })),
  );
}

export const browserDocumentsRouteLayer = makeBrowserDocumentsRouteLayer();
