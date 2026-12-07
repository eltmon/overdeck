import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DOCUMENT_GRANT_LIMIT,
  EXPIRED_DOCUMENT_URL,
  bindGrant,
  documentAddressOf,
  documentGrantCount,
  documentUrlOf,
  grantFor,
  mintDocumentGrant,
  parseDocumentUrl,
  revokeAllDocumentGrants,
  revokeTabGrants,
} from '../documents/document-grants.js';

// PAN-6052 (P16) WI-B1: the document grant registry (D-11, D-13).

let dir: string;
let file: string;

beforeEach(async () => {
  revokeAllDocumentGrants();
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-6052-grants-')));
  file = join(dir, 'my page.html');
  await writeFile(file, '<p>x</p>');
});

afterEach(async () => {
  revokeAllDocumentGrants();
  await rm(dir, { recursive: true, force: true });
});

describe('document grants', () => {
  it('mints a 32-hex grant rooted at the document folder and maps its URL back to the file address', async () => {
    const grant = await mintDocumentGrant(file);
    expect(grant.id).toMatch(/^[0-9a-f]{32}$/);
    expect(grant).toMatchObject({ root: dir, entry: 'my page.html', tabId: null });
    const url = documentUrlOf(grant);
    expect(url).toBe(`https://${grant.id}.doc.overdeck.invalid/my%20page.html`);
    expect(parseDocumentUrl(url)).toEqual({ grantId: grant.id, relativePath: 'my page.html' });
    expect(documentAddressOf(url)).toBe(pathToFileURL(file).href);
    expect(documentAddressOf(`https://${grant.id}.doc.overdeck.invalid/`)).toBe(pathToFileURL(file).href);
    expect(documentAddressOf(`https://${grant.id}.doc.overdeck.invalid/sub/b.html`)).toBe(pathToFileURL(join(dir, 'sub', 'b.html')).href);
    expect(documentAddressOf(`https://${grant.id}.doc.overdeck.invalid/..%2Fx`)).toBeNull();
    expect(documentAddressOf(EXPIRED_DOCUMENT_URL)).toBeNull();
    expect(documentAddressOf('https://example.com/')).toBeNull();
  });

  it('binds to the first tab that asks, and revokes with that tab', async () => {
    const grant = await mintDocumentGrant(file);
    expect(bindGrant(grant, 'tab-1')).toBe(true);
    expect(bindGrant(grant, 'tab-2')).toBe(false);
    expect(bindGrant(grant, 'tab-1')).toBe(true);
    expect(grant.tabId).toBe('tab-1');
    revokeTabGrants('tab-1');
    expect(grantFor(grant.id)).toBeNull();
    // A revoked grant still names its file for Reopen closed tab, and only when asked.
    expect(documentAddressOf(documentUrlOf(grant))).toBeNull();
    expect(documentAddressOf(documentUrlOf(grant), { revoked: true })).toBe(pathToFileURL(file).href);
  });

  it('evicts the oldest unbound grant at the limit and keeps bound ones', async () => {
    const bound = await mintDocumentGrant(file);
    bindGrant(bound, 'tab-1');
    const oldestUnbound = await mintDocumentGrant(file);
    for (let index = 2; index < DOCUMENT_GRANT_LIMIT; index += 1) await mintDocumentGrant(file);
    expect(documentGrantCount()).toBe(DOCUMENT_GRANT_LIMIT);
    const newest = await mintDocumentGrant(file);
    expect(documentGrantCount()).toBe(DOCUMENT_GRANT_LIMIT);
    expect(grantFor(oldestUnbound.id)).toBeNull();
    expect(grantFor(bound.id)).toBe(bound);
    expect(grantFor(newest.id)).toBe(newest);
  });

  it('refuses to mint for a missing file', async () => {
    await expect(mintDocumentGrant(join(dir, 'missing.html'))).rejects.toThrow();
  });
});
