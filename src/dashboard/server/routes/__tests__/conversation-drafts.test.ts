/**
 * PAN-6034 (WI-1): Home's draft attachment routes against a real Effect server
 * with a temp OVERDECK_HOME — POST /api/conversation-drafts/:draftId/upload-image
 * and /delete-image.
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { conversationDraftsRouteLayer } from '../conversation-drafts.js';

// Smallest valid 1x1 transparent PNG.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const DRAFT_ID = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';
const ORIGIN = 'http://localhost:3011';

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let scope: Scope.Closeable;
let port: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6034-drafts-'));
  process.env.OVERDECK_HOME = home;
  _resetTrustedOriginsForTests();
  scope = await Effect.runPromise(Scope.make());
  const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '127.0.0.1', port: 0 });
  const app = HttpRouter.serve(conversationDraftsRouteLayer, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer));
  const context = await Effect.runPromise(Layer.build(app).pipe(Effect.provideService(Scope.Scope, scope)));
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
  port = address.port;
});

afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  _resetTrustedOriginsForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const draftDir = (id: string) => join(home, 'conversation-attachments', `draft-${id}`);

function upload(draftId: string, file: { name: string; type: string; bytes: Buffer }) {
  const form = new FormData();
  form.append('filename', file.name);
  form.append('mimeType', file.type);
  form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
  return fetch(`http://127.0.0.1:${port}/api/conversation-drafts/${draftId}/upload-image`, {
    method: 'POST',
    headers: { origin: ORIGIN },
    body: form,
  });
}

function remove(draftId: string, path: string) {
  return fetch(`http://127.0.0.1:${port}/api/conversation-drafts/${draftId}/delete-image`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
}

describe('POST /api/conversation-drafts/:draftId/upload-image', () => {
  it('stores the file in the draft folder and returns its path', async () => {
    const response = await upload(DRAFT_ID, { name: 'shot.png', type: 'image/png', bytes: PNG_BYTES });
    expect(response.status).toBe(200);
    const { path } = (await response.json()) as { path: string };
    expect(path.startsWith(`${draftDir(DRAFT_ID)}/`)).toBe(true);
    expect(path).toMatch(/\.png$/);
    expect(readFileSync(path)).toEqual(PNG_BYTES);
  });

  it('stores a .json file, which the form parser would take for a text field (PAN-7493)', async () => {
    const bytes = Buffer.from(`{"notes":"${'x'.repeat(2_000)}"}`);
    const response = await upload(DRAFT_ID, { name: 'data.json', type: 'application/json', bytes });
    expect(response.status).toBe(200);
    const { path } = (await response.json()) as { path: string };
    expect(path).toMatch(/\.json$/);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('refuses a draftId that is not a UUID', async () => {
    const response = await upload('not-a-uuid', { name: 'shot.png', type: 'image/png', bytes: PNG_BYTES });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid draftId' });
    expect(existsSync(join(home, 'conversation-attachments', 'draft-not-a-uuid'))).toBe(false);
  });

  it('returns the conversation route errors for a wrong-type or mismatched file', async () => {
    const tiff = await upload(DRAFT_ID, { name: 'scan.tiff', type: 'image/tiff', bytes: Buffer.from([0x49, 0x49, 0x2a, 0]) });
    expect(tiff.status).toBe(400);
    expect(await tiff.json()).toEqual({ error: 'Unsupported mimeType: image/tiff' });

    const mismatch = await upload(DRAFT_ID, { name: 'fake.png', type: 'image/png', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ error: 'File content does not match declared MIME type' });
  });

  it('refuses a request from an untrusted origin', async () => {
    const form = new FormData();
    form.append('filename', 'shot.png');
    form.append('mimeType', 'image/png');
    form.append('file', new Blob([new Uint8Array(PNG_BYTES)], { type: 'image/png' }), 'shot.png');
    const response = await fetch(`http://127.0.0.1:${port}/api/conversation-drafts/${DRAFT_ID}/upload-image`, {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
      body: form,
    });
    expect(response.status).toBe(403);
    expect(existsSync(draftDir(DRAFT_ID))).toBe(false);
  });
});

describe('POST /api/conversation-drafts/:draftId/delete-image', () => {
  it('removes an uploaded file, and answers 404 for a path outside the draft', async () => {
    const uploaded = await upload(DRAFT_ID, { name: 'shot.png', type: 'image/png', bytes: PNG_BYTES });
    const { path } = (await uploaded.json()) as { path: string };

    const removed = await remove(DRAFT_ID, path);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect(existsSync(path)).toBe(false);

    const unknown = await remove(DRAFT_ID, join(home, 'elsewhere.png'));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Attachment not found for draft' });
  });

  it("does not remove another draft's file", async () => {
    const otherDraft = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
    const uploaded = await upload(otherDraft, { name: 'shot.png', type: 'image/png', bytes: PNG_BYTES });
    const { path } = (await uploaded.json()) as { path: string };

    const response = await remove(DRAFT_ID, path);
    expect(response.status).toBe(404);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses a draftId that is not a UUID', async () => {
    const response = await remove('not-a-uuid', '/anything.png');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid draftId' });
  });
});
