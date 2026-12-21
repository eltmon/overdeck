import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { serve } from '../../../packages/xbrief/server.mjs';

const source = '{"xBRIEFInfo":{"version":"0.8"},"plan":{"title":"Plan","status":"draft","items":[]}}\n';
async function start(t, editable) {
  const scratch = resolve(import.meta.dirname, '../../../.tmp');
  await mkdir(scratch, { recursive: true });
  const path = join(await mkdtemp(join(scratch, 'viewer-')), 'test plan.json');
  await writeFile(path, source);
  const { server, url } = await serve(path, editable);
  t.onTestFinished(() => { server.close(); });
  const { revision } = await (await fetch(url + 'document')).json();
  const origin = new URL(url).origin;
  const save = (body, headers = {}) =>
    fetch(url + 'document', {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json', 'if-match': revision, ...headers },
      body,
    });
  return { path, url, save };
}

test('view mode serves one file, refuses writes and does not serve arbitrary paths', async (t) => {
  const { path, url, save } = await start(t, false);
  assert.equal((await save(source)).status, 405);
  assert.equal((await fetch(url + 'package.json')).status, 404);
  assert.equal((await fetch(new URL('/document', url))).status, 404);
  assert.equal(await readFile(path, 'utf8'), source);
});

test('edit checks origin, revision and document before replacing the original', async (t) => {
  const { path, save } = await start(t, true);
  const updated = source.replace('Plan', 'Edited');
  assert.equal((await save(updated, { origin: 'https://example.org' })).status, 403);
  assert.equal((await save(updated, { 'if-match': 'old' })).status, 409);
  assert.equal((await save('{}')).status, 400);
  assert.equal((await save(source.trim())).status, 200);
  assert.equal(await readFile(path, 'utf8'), source);
  assert.equal((await save(updated)).status, 200);
  assert.equal((await save(source)).status, 409);
  assert.equal(await readFile(path, 'utf8'), updated);
});

test('a competing write survives an edit', async (t) => {
  const { path, save } = await start(t, true);
  const other = source.replace('Plan', 'Someone else');
  await writeFile(path, other);
  assert.equal((await save(source.replace('Plan', 'Edited'))).status, 409);
  assert.equal(await readFile(path, 'utf8'), other);
});
