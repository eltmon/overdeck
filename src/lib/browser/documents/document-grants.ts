// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/document-preview/doc-preview-grant-registry.ts @ e11a9dfb860
//
// PAN-6052 (browser epic PAN-6035, pillar P16, PRD D-11, D-12, D-13): the document grant registry.
// A grant lets one tab read one local directory: the document's own folder (real path). Its
// origin is `https://<32 hex id>.doc.overdeck.invalid`; the context route (document-route.ts)
// answers that origin from disk. Ported: the id scheme (16 random bytes as hex), the id map,
// revocation, the unsafe-segment test and the root containment helpers.
// Adaptations: local files only (Orca's runtime owners, request base, terminal artifacts and the
// "authorize parent directory" step are dropped: the root is the document's folder, PRD D-12);
// grants bind to the first tab that requests them (`bindGrant`); at most 1,000 grants, evicting
// the oldest unbound one; documents are named by `file:///` addresses outside the registry
// (`documentAddressOf`), so restored tabs mint fresh grants (D-13). Grants are memory-only.
import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BROWSER_DOCUMENT_HOST_SUFFIX } from '@overdeck/contracts';

export interface DocumentGrant {
  /** 32 lowercase hex characters. */
  readonly id: string;
  /** The document's directory, a real path. Reads stay at or below it. */
  readonly root: string;
  /** The document's path relative to `root`, `/`-separated. */
  readonly entry: string;
  /** PAN-8319: a page a person's AI made; no click lets it leave its folder (document-exit.ts). */
  readonly stays: boolean;
  /** The tab the grant serves; set by the first request (`bindGrant`). */
  tabId: string | null;
}

/** Most grants kept; minting past it evicts the oldest unbound grant. */
export const DOCUMENT_GRANT_LIMIT = 1_000;
/** The grant id of `EXPIRED_DOCUMENT_URL`; it is never minted. */
export const EXPIRED_DOCUMENT_GRANT_ID = '0'.repeat(32);
/** The URL a restored document tab gets when its file cannot be opened again (D-13). */
export const EXPIRED_DOCUMENT_URL = `https://${EXPIRED_DOCUMENT_GRANT_ID}${BROWSER_DOCUMENT_HOST_SUFFIX}/`;

const GRANT_ID = /^[0-9a-f]{32}$/;

/** Insertion order is age order. */
const grantsById = new Map<string, DocumentGrant>();

function evictOldestUnbound(): void {
  for (const [id, grant] of grantsById) {
    if (grant.tabId === null) {
      grantsById.delete(id);
      return;
    }
  }
}

/**
 * Mints a grant for the document at `absolutePath` (resolved to its real path). Only
 * `documentUrlForAddress` calls it, because that is where `stays` is decided.
 */
export async function mintDocumentGrant(absolutePath: string, options: { readonly stays?: boolean } = {}): Promise<DocumentGrant> {
  const real = await realpath(absolutePath);
  if (grantsById.size >= DOCUMENT_GRANT_LIMIT) evictOldestUnbound();
  let id = randomBytes(16).toString('hex');
  while (id === EXPIRED_DOCUMENT_GRANT_ID || grantsById.has(id)) id = randomBytes(16).toString('hex');
  const grant: DocumentGrant = { id, root: dirname(real), entry: basename(real), stays: options.stays === true, tabId: null };
  grantsById.set(id, grant);
  return grant;
}

export function grantFor(id: string): DocumentGrant | null {
  return grantsById.get(id) ?? null;
}

/** Binds an unbound grant to `tabId`; true when the grant serves that tab. */
export function bindGrant(grant: DocumentGrant, tabId: string): boolean {
  if (grant.tabId === null) grant.tabId = tabId;
  return grant.tabId === tabId;
}

/** Most revoked grants whose file is remembered for Reopen closed tab. */
const REVOKED_KEPT = 200;
/** Revoked grants (newest last): their URLs no longer read anything, but name the file to open again. */
const revokedById = new Map<string, Pick<DocumentGrant, 'root' | 'entry'>>();

/** Deletes every grant bound to `tabId` (the tab closed). */
export function revokeTabGrants(tabId: string): void {
  for (const [id, grant] of grantsById) {
    if (grant.tabId !== tabId) continue;
    grantsById.delete(id);
    revokedById.set(id, { root: grant.root, entry: grant.entry });
    if (revokedById.size > REVOKED_KEPT) revokedById.delete(revokedById.keys().next().value!);
  }
}

/** Test seam: forget every grant. */
export function revokeAllDocumentGrants(): void {
  grantsById.clear();
  revokedById.clear();
}

/** The number of live grants. */
export function documentGrantCount(): number {
  return grantsById.size;
}

/** A path segment that may not be read (Orca `hasUnsafeSegment`, plus dot-prefixed names). */
export function isUnsafeDocumentSegment(segment: string): boolean {
  return (
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    segment.startsWith('.') ||
    segment.includes('\0') ||
    segment.includes('\\')
  );
}

/** Whether `candidate` is strictly inside `root` (Orca `isInsideRoot`). */
export function isInsideDocumentRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/** The grant id and the decoded, `/`-separated path of a document URL; null for other URLs. */
export function parseDocumentUrl(url: string): { readonly grantId: string; readonly relativePath: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith(BROWSER_DOCUMENT_HOST_SUFFIX)) return null;
  const grantId = parsed.hostname.slice(0, -BROWSER_DOCUMENT_HOST_SUFFIX.length);
  if (!GRANT_ID.test(grantId)) return null;
  let relativePath: string;
  try {
    relativePath = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    return null;
  }
  return { grantId, relativePath };
}

/**
 * Whether a page at `url` has a document origin. Uses the URL's origin, which unwraps
 * `blob:https://<grant>.doc.overdeck.invalid/…`, so a document that navigates itself to a
 * same-origin blob page still counts as a document page (PAN-6052 review).
 */
export function isDocumentOrigin(url: string): boolean {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  return origin !== 'null' && isDocumentUrl(`${origin}/`);
}

/** Whether `url` is on a document origin (a grant may or may not exist). */
export function isDocumentUrl(url: string): boolean {
  return parseDocumentUrl(url) !== null;
}

/** Whether the page at `url` may not leave its folder by a click. By origin, so a `blob:` page of the document stays too. */
export function documentStays(url: string): boolean {
  if (!isDocumentOrigin(url)) return false;
  const target = parseDocumentUrl(`${new URL(url).origin}/`);
  return target !== null && grantFor(target.grantId)?.stays === true;
}

/** The URL a tab loads to show the grant's document. */
export function documentUrlOf(grant: DocumentGrant): string {
  const path = grant.entry.split('/').map(encodeURIComponent).join('/');
  return `https://${grant.id}${BROWSER_DOCUMENT_HOST_SUFFIX}/${path}`;
}

/**
 * The `file:///` address of the file a document URL names; null for other URLs and unknown grants.
 * `revoked` also answers for a grant revoked when its tab closed (Reopen closed tab mints again).
 */
export function documentAddressOf(url: string, options: { readonly revoked?: boolean } = {}): string | null {
  const target = parseDocumentUrl(url);
  const grant = target ? (grantFor(target.grantId) ?? (options.revoked ? (revokedById.get(target.grantId) ?? null) : null)) : null;
  if (!target || !grant) return null;
  const relative = target.relativePath === '' ? grant.entry : target.relativePath;
  const segments = relative.split('/').filter((segment, index, all) => !(segment === '' && index === all.length - 1));
  if (segments.length === 0 || segments.some(isUnsafeDocumentSegment)) return null;
  return pathToFileURL(join(grant.root, ...segments)).href;
}
